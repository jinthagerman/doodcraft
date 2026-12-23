import type { Config } from "./config.ts";
import type { Db, User, World } from "./db.ts";
import { UserError } from "./errors.ts";
import { type Pelican, PelicanError, type Server, type Signal } from "./pelican.ts";
import { escapeProperty, findTemplate, mergeProperties } from "./templates.ts";

export type Status = "building" | "asleep" | "waking" | "awake" | "stopping" | "failed" | "missing" | "unknown";

export interface WorldView {
  id: number;
  name: string;
  template: string;
  owner: string;
  status: Status;
  address: string | null;
  actions: Signal[];
  canRemove: boolean;
}

interface Seen {
  status: Status;
  address: string | null;
}

const FRESH_MS = 8_000;
// Pelican may repeat an old state for 20 seconds after a power action.
const SETTLE_MS = 30_000;
const GIVE_UP_MS = 120_000;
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

const externalId = (world: World) => `doodcraft-${world.slug}-${world.created_at}`;

export class Worlds {
  private db: Db;
  private pelican: Pelican;
  private config: Config;
  private now: () => number;
  private seen = new Map<number, Seen>();
  private settling = new Map<number, { signal: Signal; until: number }>();
  private inFlight = new Set<number>();
  private refreshedAt = 0;
  private refreshing?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  reachable = true;

  constructor(db: Db, pelican: Pelican, config: Config, now = Date.now) {
    this.db = db;
    this.pelican = pelican;
    this.config = config;
    this.now = now;
  }

  // ---- reading ----

  private all(): World[] {
    return this.db
      .prepare("SELECT w.*, u.name AS owner FROM worlds w JOIN users u ON u.id = w.owner_id ORDER BY w.name COLLATE NOCASE")
      .all() as unknown as World[];
  }

  private get(id: number): World {
    const world = this.all().find((w) => w.id === id);
    if (!world) throw new UserError("That world doesn't exist any more.", 404);
    return world;
  }

  private status(world: World): Status {
    if (world.phase === "creating" || world.phase === "installing") return "building";
    if (world.phase !== "ready") return world.phase;
    const status = this.seen.get(world.id)?.status ?? "unknown";
    const recent = this.settling.get(world.id);
    if (recent && recent.until > this.now()) {
      const { hide, show } = SETTLING[recent.signal];
      if (hide.includes(status)) return show;
    }
    return status;
  }

  private view(world: World, user: User): WorldView {
    const status = this.status(world);
    const manages = user.role === "parent" || user.id === world.owner_id;
    // Anyone may wake a world so they can play in it. Only its owner or a parent may stop it for everyone.
    const actions = (Object.keys(ALLOWED) as Signal[]).filter(
      (s) => ALLOWED[s].includes(status) && (manages || s === "start"),
    );
    return {
      id: world.id,
      name: world.name,
      template: findTemplate(world.template)?.title ?? world.template,
      owner: world.owner,
      status,
      address: this.seen.get(world.id)?.address ?? null,
      actions,
      canRemove: manages && this.isGone(world),
    };
  }

  /** Nothing is left in Pelican, so forgetting it cannot lose anyone's buildings. */
  private isGone(world: World) {
    return world.phase === "missing" || (world.phase === "failed" && world.pelican_id === null);
  }

  async list(user: User): Promise<WorldView[]> {
    if (this.now() - this.refreshedAt > FRESH_MS) await this.refresh();
    return this.all().map((w) => this.view(w, user));
  }

  // ---- changing ----

  /** One change at a time, so limits cannot be passed by clicking quickly. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  create(user: User, name: string, templateId: string): Promise<WorldView> {
    return this.exclusive(async () => {
      name = name.replace(/\s+/g, " ").trim();
      const template = findTemplate(templateId);
      if (!template) throw new UserError("Pick what kind of world you want.");
      if (!name) throw new UserError("Give your world a name first.");
      if ([...name].length > 24) throw new UserError("That name is too long. Use up to 24 letters.");
      if (/\p{C}/u.test(name)) throw new UserError("That name has letters that can't be used.");
      const slug = slugify(name);
      if (!slug) throw new UserError("Use some letters from A to Z or numbers in the name.");
      const worlds = this.all();
      if (RESERVED.has(slug) || worlds.some((w) => w.slug === slug)) {
        throw new UserError("That name is already used. Try another one.", 409);
      }
      const mine = worlds.filter((w) => w.owner_id === user.id && !this.isGone(w)).length;
      if (user.role === "kid" && mine >= this.config.maxWorldsPerKid) {
        throw new UserError(`You already have ${mine} worlds, which is the most you can have. Ask a parent for help.`, 409);
      }

      // Saved first, so a crash cannot leave a server in Pelican that nobody knows about.
      const { lastInsertRowid } = this.db
        .prepare("INSERT INTO worlds (name, slug, template, owner_id, phase, created_at) VALUES (?, ?, ?, ?, 'creating', ?)")
        .run(name, slug, template.id, user.id, this.now());
      const world = this.get(Number(lastInsertRowid));
      this.inFlight.add(world.id);
      try {
        const { memory, disk, cpu } = template;
        this.adopt(world, await this.pelican.create({ externalId: externalId(world), name, memory, disk, cpu }));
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
    });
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
      if (signal === "start" && !this.fits(world)) {
        throw new UserError("Too many worlds are awake. Put another one to sleep first.", 409);
      }
      try {
        await this.signal(world, signal);
      } catch (e) {
        console.error(`${signal} ${world.slug}:`, (e as Error).message);
        throw new UserError("The server computer didn't answer. Try again in a moment.", 502);
      }
      return this.view(world, user);
    });
  }

  /** Take a world whose server is already gone off the list. */
  async remove(user: User, id: number) {
    const world = this.get(id);
    if (user.role !== "parent" && user.id !== world.owner_id) throw new UserError(`Only ${world.owner} or a parent can do that.`, 403);
    if (!this.isGone(world)) throw new UserError("Delete this world's server in Pelican first.", 409);
    this.db.prepare("DELETE FROM worlds WHERE id = ?").run(id);
  }

  private async signal(world: World, signal: Signal) {
    // Counted from before the call, so two new worlds cannot both take the last free memory.
    this.settling.set(world.id, { signal, until: this.now() + SETTLE_MS });
    try {
      await this.pelican.power(world.pelican_uuid!, signal);
    } catch (e) {
      this.settling.delete(world.id);
      throw e;
    }
  }

  private fits(world: World) {
    const memory = (w: World) => findTemplate(w.template)?.memory ?? 0;
    const used = this.all()
      .filter((w) => w.id !== world.id && w.phase === "ready" && this.status(w) !== "asleep")
      .reduce((sum, w) => sum + memory(w), 0);
    return used + memory(world) <= this.config.maxAwakeMemory;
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

  private async sync() {
    const worlds = this.all(); // read before asking, so a world made meanwhile is not taken for missing
    if (!worlds.length) return;
    const servers = new Map((await this.pelican.list()).map((s) => [s.id, s]));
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
    const address = this.address(server);

    if (server.status !== null) {
      if (world.phase === "installing" && server.status === "install_failed") this.setPhase(world, "failed");
      this.seen.set(world.id, { status: "unknown", address });
      return;
    }
    if (world.phase === "installing") {
      await this.configure(world);
      this.setPhase(world, "ready");
      this.seen.set(world.id, { status: "asleep", address });
      // If this fails the world is simply asleep, and can be started by hand.
      if (this.fits(world)) await this.signal(world, "start");
      return;
    }
    // A server that was reinstalled or restored in Pelican is usable again.
    if (world.phase !== "ready") this.setPhase(world, "ready");
    const state = await this.pelican.state(world.pelican_uuid!);
    this.seen.set(world.id, { status: FROM_PELICAN[state] ?? "unknown", address });
  }

  private async configure(world: World) {
    const uuid = world.pelican_uuid!;
    const old = await this.pelican.readFile(uuid, "server.properties");
    const settings = { ...findTemplate(world.template)?.properties, motd: escapeProperty(world.name) };
    await this.pelican.writeFile(uuid, "server.properties", mergeProperties(old, settings));
    await this.pelican.writeFile(uuid, "eula.txt", "eula=true\n");
  }

  private address(server: Server): string | null {
    const mine = server.relationships?.allocations?.data.find((a) => a.attributes.id === server.allocation)?.attributes;
    if (!mine) return null;
    const host = mine.alias || (["0.0.0.0", "::"].includes(mine.ip) ? this.config.joinHost : mine.ip);
    return host ? `${host}:${mine.port}` : null;
  }
}
