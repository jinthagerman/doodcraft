import { randomBytes, randomUUID } from "node:crypto";
import type { Config, Host } from "./config.ts";
import type { Copy, Db, Move, User, World } from "./db.ts";
import { UserError } from "./errors.ts";
import { guestList, recordKnock } from "./friends.ts";
import type { Hosts } from "./hosts.ts";
import { fileName, LOADERS, type Needs } from "./modpacks.ts";
import { countPlayers } from "./ping.ts";
import { type Install, type Pelican, PelicanError, type Server, type Signal } from "./pelican.ts";
import { acceptVelocity, escapeProperty, findTemplate, isOurSize, mergeProperties, MODDED_MEMORY, PLAIN_MEMORY } from "./templates.ts";

export type Status = "building" | "asleep" | "waking" | "awake" | "stopping" | "failed" | "missing" | "unknown" | "restoring" | "broken" | "moving";

export interface WorldView {
  id: number;
  name: string;
  template: string;
  /** What players need for a modded world: a pack (title and version), or else these mods. */
  needs: { title: string | null; version: string | null; minecraft: string; loader: string; mods?: string[] } | null;
  owner: string;
  status: Status;
  address: string | null;
  actions: Signal[];
  canRemove: boolean;
  /** Whether this person may rename or delete it. */
  canChange: boolean;
  /** Something to tell the person about it. */
  note: string | null;
  /** Only shown to parents. */
  backup?: { at: number | null; failed: boolean };
  /** Only shown to parents, and only when there are several. */
  host?: string;
  /** Its host is off, and a parent may go on from the last backup on another one. */
  canRescue?: boolean;
}

/** What to make a world from. */
export interface Blueprint {
  template: string;
  disk: number;
  cpu: number;
  needs?: Needs;
  install?: Install;
}

interface Seen {
  status: Status;
  address: string | null;
  /** Where doodcraft and the proxy find it. */
  backend?: Backend;
}
/** full: no host has room. moving: it wakes on another host in a minute. */
type Started = "started" | "moving" | "full";

export interface Backend {
  host: string;
  port: number;
}

const FRESH_MS = 8_000;
// Pelican may repeat an old state for 20 seconds after a power action.
const SETTLE_MS = 30_000;
const GIVE_UP_MS = 120_000;
const GUESTS_ONLY = { "white-list": "true", "enforce-whitelist": "true" };
const PAPER_CONFIG = "config/paper-global.yml";
// Names that will be needed for other things under the same domain.
const RESERVED = new Set(["www", "mc", "play", "lobby", "panel", "admin", "api", "proxy"]);

const FROM_PELICAN: Record<string, Status> = {
  offline: "asleep",
  stopped: "asleep",
  starting: "waking",
  running: "awake",
  stopping: "stopping",
};
const ALLOWED: Record<Signal, Status[]> = {
  start: ["asleep"],
  stop: ["awake", "waking"],
  restart: ["awake"],
};
/** Which stale statuses to hide after a power action, and what to show instead. */
const SETTLING: Record<Signal, { hide: Status[]; show: Status }> = {
  start: { hide: ["asleep", "stopping"], show: "waking" },
  stop: { hide: ["awake", "waking"], show: "stopping" },
  restart: { hide: ["awake", "stopping", "asleep"], show: "waking" },
};

export const slugify = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f'’]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");

/** Made here from an instance that had no loader. Its Fabric is nobody else's concern. */
export const isPlain = (n: Needs) => n.title === null && n.plain === true;

const describeNeeds = (n: Needs) => ({
  title: n.title,
  version: n.version,
  minecraft: n.minecraft,
  loader: isPlain(n) ? "" : LOADERS[n.loader].title,
  ...(n.mods && { mods: isPlain(n) ? [] : forPlayers(n).map((m) => m.file) }),
});

export const forPlayers = (n: Needs) => (n.mods ?? []).filter((m) => m.file !== n.proxyFile);

const isLight = (n: Needs) => n.mods !== undefined && n.mods.every((m) => n.light?.includes(m.file));

export const needsOf = (world: World): Needs | null => (world.needs ? JSON.parse(world.needs) : null);

const externalId = (world: World) => `doodcraft-${world.slug}-${world.created_at}`;

export class Worlds {
  private db: Db;
  private pelican: Pelican;
  private hosts: Hosts;
  private config: Config;
  private now: () => number;
  private countPlayers: typeof countPlayers;
  private seen = new Map<number, Seen>();
  private settling = new Map<number, { signal: Signal; until: number }>();
  /** MB each world gets, or will once it has started. */
  private memory = new Map<number, number>();
  /** The host each world is on, by Pelican's number, and the same for its old copies by theirs. */
  private place = new Map<number, number>();
  private copyPlace = new Map<number, number>();
  /** Old copies that run although they shouldn't, until they have been stopped. */
  readonly strays = new Map<number, { host: number; memory: number }>();
  /** What went wrong with a world last, until it is started again. */
  readonly notes = new Map<number, string>();
  /** Called with a world that has to be moved. */
  onMove: (id: number) => void = () => {};
  private inFlight = new Set<number>();
  private versions = new Map<number, string>();
  private emptySince = new Map<number, number>();
  /** The guest list each world was last told. */
  private told = new Map<number, string>();
  /** Worlds being backed up, and whether they were awake or asleep. Taken out when that changes. */
  readonly copying = new Map<number, Status>();
  /** Worlds nobody may start for the moment. */
  readonly held = new Set<number>();
  private refreshedAt = 0;
  private refreshing?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  reachable = true;

  constructor(db: Db, pelican: Pelican, hosts: Hosts, config: Config, now = Date.now, count = countPlayers) {
    this.db = db;
    this.pelican = pelican;
    this.hosts = hosts;
    this.config = config;
    this.now = now;
    this.countPlayers = count;
  }

  // ---- reading ----

  all(): World[] {
    return this.db
      .prepare(`SELECT w.*, b.*, p.needs, u.name AS owner FROM worlds w
         JOIN users u ON u.id = w.owner_id JOIN world_backups b ON b.world_id = w.id
         LEFT JOIN world_packs p ON p.world_id = w.id ORDER BY w.name COLLATE NOCASE`)
      .all() as unknown as World[];
  }

  /** The addresses it had under earlier names, which still work. */
  oldAddresses(world: World): string[] {
    const { proxy } = this.config;
    if (!proxy) return [];
    return this.db.prepare("SELECT slug FROM old_slugs WHERE world_id = ? ORDER BY slug").all(world.id).map((r) => `${r.slug}.${proxy.domain}`);
  }

  /** Also by a name it had before. */
  private bySlug(slug: string): World | undefined {
    const old = this.db.prepare("SELECT world_id FROM old_slugs WHERE slug = ?").get(slug)?.world_id;
    return this.all().find((w) => w.slug === slug || w.id === old);
  }

  get(id: number): World {
    const world = this.all().find((w) => w.id === id);
    if (!world) throw new UserError("That world doesn't exist any more.", 404);
    return world;
  }

  status(world: World): Status {
    if (world.phase === "ready" && (world.restoring !== null || this.held.has(world.id))) return "restoring";
    if (world.phase === "ready" && world.broken) return "broken";
    return this.liveStatus(world);
  }

  /** Undefined while that isn't known, and where Pelican looks after its only host. */
  hostOf(world: World): number | undefined {
    return this.hosts.all.length ? this.place.get(world.id) : undefined;
  }

  hostOfCopy(copy: Copy): number | undefined {
    return this.copyPlace.get(copy.pelican_id);
  }

  /** Its servers on hosts it has left. */
  copies(id: number): Copy[] {
    return this.db.prepare("SELECT * FROM world_copies WHERE world_id = ?").all(id) as unknown as Copy[];
  }

  isHere(world: World) {
    return this.hosts.isUp(this.hostOf(world));
  }

  /** Whether another host could take it, though its own is off. */
  private canLeave(world: World) {
    return world.changed_at === null && world.newest !== null;
  }

  /** Its host is off and holds something that is in no backup. */
  isStranded(world: World) {
    return world.phase === "ready" && !world.moving && !this.isHere(world) && !this.canLeave(world);
  }

  /** What its server is doing, whether or not players may use it. */
  liveStatus(world: World): Status {
    if (world.phase === "creating" || world.phase === "installing") return "building";
    if (world.phase !== "ready") return world.phase;
    if (world.moving) return (JSON.parse(world.moving) as Move).then === "stay" ? "restoring" : "moving";
    const status = this.seen.get(world.id)?.status ?? "unknown";
    const recent = this.settling.get(world.id);
    if (recent && recent.until > this.now()) {
      const { hide, show } = SETTLING[recent.signal];
      if (hide.includes(status)) return show;
    }
    return status;
  }

  view(world: World, user: User): WorldView {
    const status = this.status(world);
    const manages = user.role === "parent" || user.id === world.owner_id;
    // Anyone may wake a world so they can play in it. Only its owner or a parent may stop it for everyone.
    const actions = (Object.keys(ALLOWED) as Signal[]).filter(
      (s) => ALLOWED[s].includes(status) && (manages || s === "start"),
    );
    return {
      id: world.id,
      name: world.name,
      template: findTemplate(world.template)?.title ?? "Moved from Prism",
      needs: world.needs ? describeNeeds(needsOf(world)!) : null,
      owner: world.owner,
      status,
      address: this.seen.get(world.id)?.address ?? null,
      actions,
      canRemove: manages && this.isGone(world),
      canChange: user.role === "parent" && world.pelican_id !== null && !this.isGone(world),
      note: this.note(world, user),
      ...(user.role === "parent" && this.hosts.several && { host: this.hosts.find(this.hostOf(world))?.name, canRescue: this.isStranded(world) }),
      ...(user.role === "parent" && world.phase === "ready" && { backup: { at: world.saved_at, failed: world.backup_failed === 1 } }),
    };
  }

  /** Nothing is left in Pelican, so forgetting it cannot lose anyone's buildings. */
  private isGone(world: World) {
    return (world.phase === "missing" && !this.copies(world.id).length) || (world.phase === "failed" && world.pelican_id === null);
  }

  private note(world: World, user: User): string | null {
    if (world.phase === "missing" && this.copies(world.id).length) return "There is still an old copy of it in Pelican.";
    if (!this.isStranded(world)) return this.notes.get(world.id) ?? null;
    if (user.role !== "parent") return "The computer it lives on is off. Ask a parent.";
    const last = world.newest ? "What was built after the last backup is only on that computer." : "It hasn't been backed up yet.";
    return `The computer it lives on is off. ${last}`;
  }

  async list(user: User): Promise<WorldView[]> {
    if (this.now() - this.refreshedAt > FRESH_MS) await this.refresh();
    return this.all().map((w) => this.view(w, user));
  }

  /** Its Minecraft version, or null while that isn't known. */
  async minecraft(world: World): Promise<string | null> {
    if (world.needs) return needsOf(world)!.minecraft;
    if (!this.versions.has(world.id) && world.phase === "ready" && this.reachable) {
      // Paper keeps each version it has run in here.
      const names = await this.pelican.names(world.pelican_uuid!, "/versions/").catch(() => []);
      const newest = names.filter((n) => /^\d+(\.\d+)+$/.test(n)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
      if (newest) this.versions.set(world.id, newest);
    }
    return this.versions.get(world.id) ?? null;
  }

  // ---- changing ----

  /** One change at a time, so limits cannot be passed by clicking quickly. */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  create(user: User, name: string, templateId: string): Promise<WorldView> {
    return this.exclusive(async () => {
      const template = findTemplate(templateId);
      if (!template) throw new UserError("Pick what kind of world you want.");
      const { id, disk, cpu, pack } = template;
      if (!pack) return this.make(user, name, { template: id, disk, cpu });
      const { title, version, minecraft, loader, java, url, sha512 } = pack;
      const needs = { title, version, minecraft, loader, url, sha512 };
      return this.make(user, name, { template: id, disk, cpu, needs, install: { java, url, sha512, extraMods: [LOADERS[loader].proxyMod!] } });
    });
  }

  /** The name as it will be used, or a UserError if this person can't make a world with it now. */
  checkNew(user: User, name: string): { name: string; slug: string } {
    const wanted = this.checkName(name);
    const mine = this.countOf(user);
    if (user.role === "kid" && mine >= this.config.maxWorldsPerKid) {
      throw new UserError(`You already have ${mine} worlds, which is the most you can have. Ask a parent for help.`, 409);
    }
    return wanted;
  }

  /** `id` is the world that is to have it, if there is one already. */
  private checkName(name: string, id?: number): { name: string; slug: string } {
    name = name.replace(/\s+/g, " ").trim();
    if (!name) throw new UserError("Give your world a name first.");
    if ([...name].length > 24) throw new UserError("That name is too long. Use up to 24 letters.");
    if (/\p{C}/u.test(name)) throw new UserError("That name has letters that can't be used.");
    const slug = slugify(name);
    if (!slug) throw new UserError("Use some letters from A to Z or numbers in the name.");
    const has = this.bySlug(slug);
    if (RESERVED.has(slug) || (has && has.id !== id)) throw new UserError("That name is already used. Try another one.", 409);
    return { name, slug };
  }

  countOf(user: User) {
    return this.all().filter((w) => w.owner_id === user.id && !this.isGone(w)).length;
  }

  /** Only inside exclusive(). `saved` is called with its id before Pelican hears of it. */
  async make(user: User, wanted: string, { template, disk, cpu, needs, install }: Blueprint, saved?: (id: number) => void): Promise<WorldView> {
    const { name, slug } = this.checkNew(user, wanted);
    const memory = needs && !isLight(needs) ? MODDED_MEMORY : PLAIN_MEMORY;
    let host: Host | undefined;
    if (this.hosts.all.length) {
      await this.refresh();
      // Even a full one will do. The world is built there, and can move when it is woken.
      host = this.pickHost(memory) ?? this.pickHost(-Infinity);
      if (!host) throw new UserError("The server computers are off. Ask a parent.", 502);
    }
    // Saved first, so a crash cannot leave a server in Pelican that nobody knows about.
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO worlds (name, slug, template, owner_id, phase, created_at) VALUES (?, ?, ?, ?, 'creating', ?)")
      .run(name, slug, template, user.id, this.now());
    if (needs) this.db.prepare("INSERT INTO world_packs (world_id, needs) VALUES (?, ?)").run(lastInsertRowid, JSON.stringify(needs));
    const world = this.get(Number(lastInsertRowid));
    saved?.(world.id);
    this.inFlight.add(world.id);
    try {
      this.adopt(world, await this.pelican.create({ externalId: externalId(world), name, memory, disk, cpu, install, host: host?.id }));
    } catch (e) {
      console.error(`creating ${slug}:`, (e as Error).message);
      if (e instanceof PelicanError && e.status >= 400 && e.status < 500) {
        this.db.prepare("DELETE FROM worlds WHERE id = ?").run(world.id);
        throw new UserError("The server computer couldn't make that world. Ask a parent to check it.", 502);
      }
      // It may have been created anyway. refresh() finds out.
    } finally {
      this.inFlight.delete(world.id);
    }
    return this.view(this.get(world.id), user);
  }

  power(user: User, id: number, signal: Signal): Promise<WorldView> {
    return this.exclusive(async () => {
      await this.refresh();
      const world = this.get(id);
      if (signal !== "start" && user.role !== "parent" && user.id !== world.owner_id) {
        throw new UserError(`Only ${world.owner} or a parent can do that.`, 403);
      }
      if (!ALLOWED[signal].includes(this.status(world))) {
        if (!this.reachable) throw new UserError("Can't reach the server computer right now.", 502);
        throw new UserError("That world is busy or has already done that.", 409);
      }
      let started: Started = "started";
      try {
        if (signal === "stop") await this.signal(world, signal);
        else started = await this.start(world, signal);
      } catch (e) {
        if (e instanceof UserError) throw e;
        console.error(`${signal} ${world.slug}:`, (e as Error).message);
        throw new UserError("The server computer didn't answer. Try again in a moment.", 502);
      }
      if (started === "full") throw new UserError("Too many worlds are awake. Put another one to sleep first.", 409);
      return this.view(this.get(id), user);
    });
  }

  /**
   * A player whose Microsoft sign-in the proxy has checked wants to join `host`. Wakes the world and says where it is,
   * or throws a UserError to show the player. Nothing may be woken before the guest list has been checked.
   */
  async join(host: string, uuid: string, player: string): Promise<Backend & { name: string; title: string }> {
    // The same answer for a wrong name and a missing invitation, so strangers cannot find out which worlds exist.
    const refused = new UserError("You're not on the list for this world, or its name is wrong. Ask whoever invited you.", 403);
    const suffix = `.${this.config.proxy!.domain}`;
    host = host.toLowerCase().replace(/\.$/, "");
    if (!host.endsWith(suffix)) throw refused;
    const slug = host.slice(0, -suffix.length);
    const world = this.bySlug(slug);
    if (world?.phase !== "ready") throw refused;
    uuid = uuid.toLowerCase();
    if (!guestList(this.db, world.id).some((g) => g.uuid === uuid)) {
      recordKnock(this.db, world.id, { uuid, name: player }, this.now());
      throw refused;
    }

    return this.exclusive(async () => {
      await this.refresh();
      const now = this.get(world.id);
      const status = this.status(now);
      const backend = this.seen.get(world.id)?.backend;
      const moving = new UserError(`${world.name} is moving to another computer. Try again in a minute.`, 409);
      if (status === "moving") throw moving;
      if (this.isStranded(now)) throw new UserError(`The computer ${world.name} lives on is off. Ask a parent.`, 502);
      if (status === "stopping") throw new UserError(`${world.name} is just going to sleep. Try again in a few seconds.`, 409);
      if (status === "restoring") throw new UserError(`${world.name} is being put back to an older backup. Try again in a minute.`, 409);
      if (!backend || !["asleep", "waking", "awake"].includes(status)) {
        throw new UserError(`${world.name} isn't working right now. Ask a parent to check it.`, 502);
      }
      if (status === "asleep") {
        let started: Started;
        try {
          started = await this.start(now);
        } catch (e) {
          if (e instanceof UserError) throw e;
          console.error(`waking ${slug}:`, (e as Error).message);
          throw new UserError(`${world.name} didn't wake up. Try again in a moment.`, 502);
        }
        if (started === "full") throw new UserError("Too many worlds are awake. Put another one to sleep first.", 409);
        if (started === "moving") throw moving;
      }
      // The world checks its own list too. If it can't be told, it may still know this player.
      if (status === "awake") {
        await this.pushGuests(world).catch((e) => console.error(`guests of ${slug}:`, (e as Error).message));
      }
      // They count as playing from now on, though the world does not know them yet.
      this.emptySince.delete(world.id);
      return { ...backend, name: world.slug, title: world.name };
    });
  }

  /** Put worlds to sleep that have been empty for a while. Called every minute. Never throws. */
  async sleepIdle(): Promise<void> {
    await this.refresh();
    if (!this.config.idleMinutes) return;
    await Promise.all(
      this.all().map(async (world) => {
        if (!(await this.isEmpty(world))) return void this.emptySince.delete(world.id);
        const since = this.emptySince.get(world.id);
        if (since === undefined) return void this.emptySince.set(world.id, this.now());
        if (this.now() - since < this.config.idleMinutes * 60_000) return;
        await this.exclusive(async () => {
          // Someone may have joined or pressed a button while this waited its turn.
          if (!(await this.isEmpty(world)) || this.emptySince.get(world.id) !== since) return;
          this.emptySince.delete(world.id);
          console.log(`${world.slug} is empty, putting it to sleep`);
          await this.signal(world, "stop");
        }).catch((e) => console.error(`putting ${world.slug} to sleep:`, (e as Error).message));
      }),
    );
  }

  /** Only true when the world itself says so. */
  private async isEmpty(world: World): Promise<boolean> {
    const backend = this.seen.get(world.id)?.backend;
    if (!backend || this.status(world) !== "awake") return false;
    return this.countPlayers(backend.host, backend.port).then((n) => n === 0, () => false);
  }

  /** Tell awake worlds about changed guest lists. Sleeping ones are told when they start. Never throws. */
  async updateGuests(): Promise<void> {
    await this.refresh();
    await Promise.all(
      this.all()
        .filter((w) => w.phase === "ready" && this.status(w) === "awake")
        .map((world) => this.exclusive(() => this.pushGuests(world)).catch((e) => console.error(`guests of ${world.slug}:`, (e as Error).message))),
    );
  }

  private async pushGuests(world: World) {
    const text = this.guests(world);
    if (this.told.get(world.id) === text) return;
    await this.pelican.writeFile(world.pelican_uuid!, "whitelist.json", text);
    // Also sends away anyone who is no longer on it.
    await this.pelican.command(world.pelican_uuid!, "whitelist reload");
    this.told.set(world.id, text);
  }

  private guests(world: World) {
    return JSON.stringify(guestList(this.db, world.id), null, 2);
  }

  /** Take a world whose server is already gone off the list. */
  async remove(user: User, id: number) {
    const world = this.get(id);
    if (user.role !== "parent" && user.id !== world.owner_id) throw new UserError(`Only ${world.owner} or a parent can do that.`, 403);
    if (!this.isGone(world)) throw new UserError("This world still exists. A parent can delete it.", 409);
    this.forget(id);
  }

  /** A new name, also in the address. The old address keeps working. */
  rename(user: User, id: number, wanted: string): Promise<WorldView> {
    return this.exclusive(async () => {
      if (user.role !== "parent") throw new UserError("Only a parent can do that.", 403);
      const world = this.get(id);
      const { name, slug } = this.checkName(wanted, id);
      // Until then it is looked for in Pelican by its first name.
      if (world.pelican_id === null || world.moving) throw new UserError("That world is busy. Try again in a minute.", 409);
      this.db.exec("BEGIN");
      try {
        if (slug !== world.slug) {
          this.db.prepare("INSERT INTO old_slugs (slug, world_id) VALUES (?, ?)").run(world.slug, id);
          this.db.prepare("DELETE FROM old_slugs WHERE slug = ?").run(slug);
        }
        this.db.prepare("UPDATE worlds SET name = ?, slug = ? WHERE id = ?").run(name, slug, id);
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
      console.log(`${world.slug} is now ${slug}`);
      // Only so that it can be recognised there.
      const names = [[world.pelican_id, name], ...this.copies(id).map((c) => [c.pelican_id, `${name} (old copy)`])] as [number, string][];
      for (const [server, title] of names) {
        await this.pelican.rename(server, title).catch((e) => console.error(`renaming ${slug} in Pelican:`, (e as Error).message));
      }
      await this.refreshAnew();
      return this.view(this.get(id), user);
    });
  }

  /** Delete a world for good, with its old copies and every backup. `name` has to be its name, so it can't happen by accident. */
  delete(user: User, id: number, name: string): Promise<void> {
    return this.exclusive(async () => {
      if (user.role !== "parent") throw new UserError("Only a parent can do that.", 403);
      await this.refreshAnew();
      const world = this.get(id);
      if (name.replace(/\s+/g, " ").trim().toLowerCase() !== world.name.toLowerCase()) throw new UserError("That isn't the world's name.");
      if (!this.reachable) throw new UserError("Can't reach the server computer right now.", 502);
      if (this.isStranded(world)) throw new UserError("The computer it lives on is off. Turn it on first, or its files would stay there.", 409);
      if (world.pelican_id === null || !["asleep", "failed", "broken", "missing"].includes(this.status(world))) {
        throw new UserError("Put the world to sleep first.", 409);
      }
      if (this.copying.has(id)) throw new UserError("It's being backed up right now. Try again in a minute.", 409);
      const copies = this.copies(id);
      const hosts = [...(world.phase === "missing" ? [] : [this.hostOf(world)]), ...copies.map((c) => this.hostOfCopy(c)).filter((h) => h !== undefined)];
      if (!hosts.every((h) => this.hosts.isUp(h))) {
        throw new UserError("A computer that has files of this world is off. Turn it on first, or they would stay there.", 409);
      }
      this.held.add(id); // so that no backup begins
      try {
        // The world itself goes last. Until then it still works, whatever goes wrong.
        for (const copy of copies) {
          await this.pelican.remove(copy.pelican_id);
          this.db.prepare("DELETE FROM world_copies WHERE pelican_id = ?").run(copy.pelican_id);
          this.strays.delete(copy.pelican_id);
          if (world.newest?.startsWith(`${copy.pelican_uuid}/`)) {
            this.set(id, "newest", null);
            this.markChanged(world);
          }
        }
        await this.pelican.remove(world.pelican_id);
      } catch (e) {
        console.error(`deleting ${world.slug}:`, (e as Error).message);
        throw new UserError("The server computer couldn't delete all of it. Try again in a moment.", 502);
      } finally {
        this.held.delete(id);
      }
      this.forget(id);
      console.log(`${world.slug} was deleted by ${user.name}`);
    });
  }

  private forget(id: number) {
    // Or its import would wait for the world to be sent again.
    this.db.prepare("DELETE FROM imports WHERE world_id = ?").run(id);
    this.db.prepare("DELETE FROM worlds WHERE id = ?").run(id);
  }

  // ---- hosts ----

  /** MB that worlds use on a host, or soon will. */
  private used(host: number | undefined, except?: number): number {
    let sum = 0;
    for (const w of this.all()) {
      if (w.id === except || w.phase !== "ready") continue;
      const move = w.moving ? (JSON.parse(w.moving) as Move) : undefined;
      if (move) sum += move.then === "start" && move.host === host ? move.memory : 0;
      else if (this.hostOf(w) === host && !["asleep", "restoring", "broken"].includes(this.status(w))) sum += this.memory.get(w.id) ?? MODDED_MEMORY;
    }
    for (const stray of this.strays.values()) if (stray.host === host) sum += stray.memory;
    return sum;
  }

  /** The one with the most room, if any has enough. */
  private pickHost(memory: number, except?: number): Host | undefined {
    const free = (h: Host) => h.memory - this.used(h.id);
    return this.hosts.all
      .filter((h) => h.id !== except && this.hosts.isUp(h.id) && free(h) >= memory)
      .sort((a, b) => free(b) - free(a))[0];
  }

  /** Send it to a host with room, or say why not. Only inside exclusive(), or while it is held. Answers before it has moved. */
  moveOrSay(world: World, { from, then }: Pick<Move, "from" | "then">) {
    const here = this.hostOf(world);
    const memory = this.memory.get(world.id) ?? MODDED_MEMORY;
    // To go back to a backup it can stay where it is, however full that is.
    const stays = then === "stay" && this.isHere(world);
    const host = stays ? this.place.get(world.id) : (this.pickHost(memory, here) ?? (then === "stay" ? this.pickHost(-Infinity, here) : undefined))?.id;
    if (host === undefined) throw new UserError("No other computer has room for it right now. Put another world to sleep first.", 409);
    if (!this.config.ownUrl) throw new UserError("That needs DOODCRAFT_URL to be set. Ask a parent.", 409);
    this.beginMove(world, host, memory, { from, then });
  }

  private beginMove(world: World, host: number, memory: number, { from, then }: Pick<Move, "from" | "then">) {
    const move: Move = { id: randomUUID(), secret: randomBytes(32).toString("hex"), host, memory, from, then, tries: 0 };
    this.notes.delete(world.id);
    this.set(world.id, "moving", JSON.stringify(move));
    console.log(`${world.slug} is ${then === "start" ? "moving to" : "being put back on"} ${this.hosts.find(host)?.name ?? "its host"}`);
    this.onMove(world.id);
  }

  /** The other server has the world now. Everything changes over at once, or not at all. */
  arrive(id: number, move: Move): Promise<void> {
    return this.exclusive(async () => {
      const world = this.get(id);
      const to = move.to!;
      const left = world.pelican_id !== to.id;
      this.db.exec("BEGIN");
      try {
        if (left) {
          this.db.prepare("DELETE FROM world_copies WHERE pelican_id = ?").run(to.id);
          this.db
            .prepare("INSERT OR REPLACE INTO world_copies (pelican_id, pelican_uuid, world_id, unsaved) VALUES (?, ?, ?, ?)")
            .run(world.pelican_id, world.pelican_uuid, id, world.changed_at === null ? 0 : 1);
          this.db.prepare("UPDATE worlds SET pelican_id = ?, pelican_uuid = ? WHERE id = ?").run(to.id, to.uuid, id);
        }
        this.db
          .prepare("UPDATE world_backups SET moving = NULL, newest = ?, changed_at = NULL, broken = 0, saving_off = 0, backup_failed = 0 WHERE world_id = ?")
          .run(move.from!, id);
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
      this.strays.delete(to.id);
      for (const known of [this.versions, this.told, this.settling, this.emptySince, this.seen]) known.delete(id);
      console.log(`${world.slug} has arrived`);
      // Waking from the first moment, so that nobody takes it for a world that didn't start.
      if (move.then === "start") this.settling.set(id, { signal: "start", until: this.now() + SETTLE_MS });
      await this.refreshAnew();
      if (left) {
        // So that nobody deletes the wrong one of the two in Pelican.
        for (const [server, name] of [[world.pelican_id!, `${world.name} (old copy)`], [to.id, world.name]] as const) {
          await this.pelican.rename(server, name).catch((e) => console.error(`renaming ${world.slug}:`, (e as Error).message));
        }
      }
      if (move.then !== "start") return;
      const started = await this.start(this.get(id), "start", false).catch((e) => console.error(`waking ${world.slug}:`, (e as Error).message));
      if (started === "started") return;
      this.settling.delete(id);
      this.notes.set(id, "It has moved, but didn't wake up. Try again.");
    });
  }

  /** Start or restart it with the memory it needs now, on another host if its own is full or off. */
  private async start(world: World, signal: "start" | "restart" = "start", mayMove = true): Promise<Started> {
    const here = this.isHere(world);
    const had = this.memory.get(world.id) ?? MODDED_MEMORY;
    let memory = had;
    if (here && isOurSize(had)) memory = (await this.pelican.hasMods(world.pelican_uuid!, needsOf(world)?.light)) ? MODDED_MEMORY : PLAIN_MEMORY;
    // Pelican applies a change at once, and taking memory from a running world could crash it.
    if (signal === "restart") memory = Math.max(memory, had);
    if ((signal === "start" || memory > had) && !(here && this.fits(world, memory))) {
      if (signal === "restart" || !mayMove || !this.hosts.several) return "full";
      if (!here && !this.canLeave(world)) throw new UserError("The computer it lives on is off. Ask a parent.", 502);
      const host = this.pickHost(memory, this.hostOf(world));
      if (!host) return "full";
      this.beginMove(world, host.id, memory, { then: "start" });
      return "moving";
    }
    this.notes.delete(world.id);
    // Counted from the moment it was found to fit, so two worlds cannot both take the last free memory.
    this.settling.set(world.id, { signal, until: this.now() + SETTLE_MS });
    this.memory.set(world.id, memory);
    try {
      if (memory !== had) await this.pelican.setMemory(world.pelican_id!, memory);
      if (signal === "restart") {
        await this.signal(world, signal);
        return "started";
      }
      const guests = this.guests(world);
      await this.pelican.writeFile(world.pelican_uuid!, "whitelist.json", guests);
      this.told.set(world.id, guests);
      if (this.config.proxy) await this.joinProxy(world, this.config.proxy.secret);
      await this.signal(world, "start");
      return "started";
    } catch (e) {
      this.settling.delete(world.id);
      throw e;
    }
  }

  /** Done before every start, so worlds made before there was a proxy, or with an older secret, keep working. */
  private async joinProxy(world: World, secret: string) {
    const change = async (file: string, edit: (text: string) => string) => {
      const old = await this.pelican.readFile(world.pelican_uuid!, file);
      const text = edit(old);
      if (text !== old) await this.pelican.writeFile(world.pelican_uuid!, file, text);
    };
    // In this order: without its own sign-in check, the world must already refuse everyone but the proxy.
    if (world.needs) {
      const needs = needsOf(world)!;
      const { proxyMod, proxyConfig, acceptProxy } = LOADERS[needs.loader];
      const mod = needs.mods ? needs.proxyFile : fileName(proxyMod!.url);
      if (!mod || !(await this.pelican.hasMod(world.pelican_uuid!, mod))) throw new Error("the mod that trusts the proxy is missing");
      await change(proxyConfig, (text) => acceptProxy(text, secret));
    } else await change(PAPER_CONFIG, (text) => acceptVelocity(text, secret));
    await change("server.properties", (text) =>
      mergeProperties(text, { "online-mode": "false", ...GUESTS_ONLY }),
    );
  }

  private async signal(world: World, signal: Signal) {
    this.settling.set(world.id, { signal, until: this.now() + SETTLE_MS });
    this.copying.delete(world.id);
    if (signal === "start") this.markChanged(world);
    try {
      await this.pelican.power(world.pelican_uuid!, signal);
    } catch (e) {
      this.settling.delete(world.id);
      throw e;
    }
  }

  set(id: number, column: "changed_at" | "saved_at" | "backup_failed" | "saving_off" | "restoring" | "newest" | "moving", value: number | string | null) {
    this.db.prepare(`UPDATE world_backups SET ${column} = ? WHERE world_id = ?`).run(value, id);
  }

  private markChanged(world: World) {
    this.db.prepare("UPDATE world_backups SET changed_at = ? WHERE world_id = ? AND changed_at IS NULL").run(this.now(), world.id);
  }

  private fits(world: World, memory: number) {
    const host = this.hostOf(world);
    return this.used(host, world.id) + memory <= this.hosts.room(host);
  }

  // ---- keeping up with Pelican ----

  private setPhase(world: World, phase: World["phase"]) {
    this.db.prepare("UPDATE worlds SET phase = ? WHERE id = ?").run(phase, world.id);
    world.phase = phase;
  }

  private adopt(world: World, server: Server) {
    this.db
      .prepare("UPDATE worlds SET phase = 'installing', pelican_id = ?, pelican_uuid = ? WHERE id = ?")
      .run(server.id, server.uuid, world.id);
  }

  hasPending() {
    return this.all().some((w) => w.phase === "creating" || w.phase === "installing");
  }

  /** Read every world's state from Pelican and move new worlds along. Never throws. */
  refresh(): Promise<void> {
    this.refreshing ??= this.sync()
      .then(
        () => void (this.reachable = true),
        (e) => {
          if (this.reachable) console.error("Pelican:", (e as Error).message);
          this.reachable = false;
          this.seen.clear();
        },
      )
      .finally(() => {
        this.refreshedAt = this.now();
        this.refreshing = undefined;
      });
    return this.refreshing;
  }

  /** Like refresh(), but certainly knows of what was changed before it was called. */
  async refreshAnew(): Promise<void> {
    await this.refreshing;
    await this.refresh();
  }

  private async sync() {
    await this.hosts.check();
    const worlds = this.all(); // read before asking, so a world made meanwhile is not taken for missing
    if (!worlds.length) return;
    const servers = new Map((await this.pelican.list()).map((s) => [s.id, s]));
    for (const world of worlds) {
      const server = servers.get(world.pelican_id ?? -1);
      if (server) this.place.set(world.id, server.node);
      for (const { pelican_id } of this.copies(world.id)) {
        const copy = servers.get(pelican_id);
        if (copy) this.copyPlace.set(pelican_id, copy.node);
      }
    }
    await Promise.all(
      worlds.map(async (world) => {
        try {
          await this.syncOne(world, servers);
        } catch (e) {
          console.error(`checking ${world.slug}:`, (e as Error).message);
          this.seen.set(world.id, { status: "unknown", address: this.seen.get(world.id)?.address ?? null });
        }
      }),
    );
  }

  private async syncOne(world: World, servers: Map<number, Server>) {
    if (world.pelican_id === null) {
      if (world.phase !== "creating" || this.inFlight.has(world.id)) return;
      const found = await this.pelican.findExternal(externalId(world));
      if (found) this.adopt(world, found);
      else if (this.now() - world.created_at > GIVE_UP_MS) this.setPhase(world, "failed");
      return;
    }
    const server = servers.get(world.pelican_id);
    if (!server) return this.setPhase(world, "missing");
    const { address, backend } = this.address(world, server);
    // This answer may be older than a change that was just made.
    if ((this.settling.get(world.id)?.until ?? 0) <= this.now()) this.memory.set(world.id, server.limits.memory);

    if (!this.isHere(world)) {
      const elsewhere = this.canLeave(world) && this.hosts.all.some((h) => this.hosts.isUp(h.id));
      this.settling.delete(world.id);
      return void this.seen.set(world.id, { status: elsewhere ? "asleep" : "unknown", address, backend });
    }
    if (server.status !== null) {
      if (world.phase === "installing" && server.status === "install_failed") this.setPhase(world, "failed");
      this.seen.set(world.id, { status: "unknown", address });
      return;
    }
    // A failed one can be installed again in Pelican, and then needs the same setting up.
    if (world.phase === "installing" || world.phase === "failed") {
      // Pelican calls it installed however the script ended. This file is the last thing it makes.
      if (world.needs && !(await this.pelican.readFile(world.pelican_uuid!, "launch_args.txt"))) return this.setPhase(world, "failed");
      await this.configure(world);
      // Waking from the first moment, so that nobody takes it for a world that didn't start.
      this.settling.set(world.id, { signal: "start", until: this.now() + SETTLE_MS });
      this.setPhase(world, "ready");
      this.seen.set(world.id, { status: "asleep", address, backend });
      // If this fails the world is simply asleep, and can be started by hand.
      let started: Started | undefined;
      try {
        started = await this.start(world, "start", false);
      } finally {
        if (started !== "started") this.settling.delete(world.id);
      }
      return;
    }
    // A server that was restored in Pelican is usable again.
    if (world.phase !== "ready") this.setPhase(world, "ready");
    const state = await this.pelican.state(world.pelican_uuid!);
    this.seen.set(world.id, { status: FROM_PELICAN[state] ?? "unknown", address, backend });
    // It may also have been started or stopped in Pelican.
    const status = this.liveStatus(world);
    if (["waking", "awake", "stopping"].includes(status)) this.markChanged(world);
    // Started by hand in Pelican while its files are being copied.
    if (world.moving && ["waking", "awake"].includes(this.seen.get(world.id)!.status)) {
      this.markChanged(world);
      this.copying.delete(world.id);
    }
    if (status !== this.copying.get(world.id)) this.copying.delete(world.id);
  }

  private async configure(world: World) {
    const uuid = world.pelican_uuid!;
    const old = await this.pelican.readFile(uuid, "server.properties");
    const settings = { ...findTemplate(world.template)?.properties, ...needsOf(world)?.properties, motd: escapeProperty(world.name), ...GUESTS_ONLY };
    await this.pelican.writeFile(uuid, "server.properties", mergeProperties(old, settings));
    await this.pelican.writeFile(uuid, "eula.txt", "eula=true\n");
    const loader = needsOf(world)?.loader;
    if (loader === "neoforge" && !this.config.proxy) {
      const { proxyConfig, acceptProxy } = LOADERS[loader];
      await this.pelican.writeFile(uuid, proxyConfig, acceptProxy(""));
    }
  }

  private address(world: World, server: Server): Omit<Seen, "status"> {
    const mine = server.relationships?.allocations?.data.find((a) => a.attributes.id === server.allocation)?.attributes;
    if (!mine) return { address: null };
    const { proxy, joinHost, worldHost } = this.config;
    const everywhere = ["0.0.0.0", "::"].includes(mine.ip);
    const backend = { host: everywhere ? worldHost : mine.ip, port: mine.port };
    if (proxy) return { address: `${world.slug}.${proxy.domain}`, backend };
    const host = mine.alias || (everywhere ? joinHost : mine.ip);
    return { address: host ? `${host}:${mine.port}` : null, backend };
  }
}
