/** Moves worlds here from a Prism instance, and copies them back out. docs/deck-api.md describes it from outside. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { rename, statfs } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createGunzip, createGzip } from "node:zlib";
import type { Config } from "./config.ts";
import type { Db, User, World } from "./db.ts";
import { UserError } from "./errors.ts";
import type { Friends } from "./friends.ts";
import type { Level } from "./level.ts";
import { type Mods, type SentMod, type ServerMods } from "./mods.ts";
import type { Loader, Needs } from "./modpacks.ts";
import type { Pelican } from "./pelican.ts";
import type { Player, Players } from "./players.ts";
import { cleanArchive, fromPaper } from "./world-archive.ts";
import type { Worlds } from "./worlds.ts";

const DAY_MS = 24 * 3600_000;
const SPARE_BYTES = 2 ** 30;
const DISK = 20480; // MB
const EXPORT_NAME = "doodcraft-export";

interface Plan extends ServerMods {
  plain: boolean;
  players: { invited: Player[]; notFound: string[] };
}
interface Row {
  id: string;
  user_id: number;
  name: string;
  plan: string;
  secret: string;
  world_id: number | null;
  worked: number;
  created_at: number;
}
interface Export {
  id: string;
  user: number;
  world: number;
  state: "packing" | "ready" | "failed";
  bytes: number | null;
  sha512: string | null;
  error: string | null;
  at: number;
}

const gone = () => new UserError("That's gone. Start again.", 404);

/** Passes everything on, and afterwards says what it was. */
function measure() {
  const hash = createHash("sha512");
  let bytes = 0;
  const stream = new Transform({
    transform(chunk, _, next) {
      hash.update(chunk);
      bytes += chunk.length;
      next(null, chunk);
    },
  });
  return { stream, result: () => ({ sha512: hash.digest("hex"), bytes }) };
}

export class Transfers {
  private db: Db;
  private pelican: Pelican;
  private worlds: Worlds;
  private friends: Friends;
  private players: Players;
  private mods: Mods;
  private config: Config;
  private now: () => number;
  private pollMs: number;
  private receiving = new Set<string>();
  private exports = new Map<string, Export>();

  constructor(db: Db, pelican: Pelican, worlds: Worlds, friends: Friends, players: Players, mods: Mods, config: Config, now = Date.now, pollMs = 3_000) {
    this.db = db;
    this.pelican = pelican;
    this.worlds = worlds;
    this.friends = friends;
    this.players = players;
    this.mods = mods;
    this.config = config;
    this.now = now;
    this.pollMs = pollMs;
    mkdirSync(config.transferFolder, { recursive: true, mode: 0o700 });
    // Halves of uploads, and exports nobody remembers any more.
    for (const file of readdirSync(config.transferFolder)) if (/^export-|\.part$/.test(file)) rmSync(join(config.transferFolder, file));
  }

  get canImport() {
    return this.config.ownUrl !== "";
  }

  get folder() {
    return this.config.transferFolder;
  }

  private file(name: string) {
    return join(this.config.transferFolder, name);
  }

  private async needRoom(bytes: number) {
    const { bavail, bsize } = await statfs(this.config.transferFolder);
    if (bavail * bsize < bytes + SPARE_BYTES) throw new UserError("The doodcraft computer's disk is too full for that. Ask a parent.", 409);
  }

  // ---- moving a world here ----

  async plan(user: User, body: Record<string, unknown>) {
    if (!this.canImport) throw new UserError("Moving worlds here isn't set up yet. Ask a parent to set DOODCRAFT_URL.", 409);
    const { name } = this.worlds.checkNew(user, String(body.name ?? ""));
    const { minecraft, loader = null, loaderVersion, worldBytes, mods = [], players = [] } = body;
    const version = (v: unknown): v is string => typeof v === "string" && /^[0-9][0-9A-Za-z.+-]{0,40}$/.test(v);
    if (!version(minecraft)) throw new UserError("Which Minecraft version is it?");
    if (loader !== null && loader !== "fabric" && loader !== "neoforge") throw new UserError("Only Fabric and NeoForge instances can be moved, and ones without mods.");
    if (loader !== null && !version(loaderVersion)) throw new UserError("Which version of the mod loader is it?");
    const isMod = (m: any): m is SentMod => typeof m?.file === "string" && m.file.length <= 300 && /^([0-9a-f]{40}|[0-9a-f]{128})$/.test(m.hash);
    if (!Array.isArray(mods) || mods.length > 500 || !mods.every(isMod) || (loader === null && mods.length)) throw new UserError("The list of mods can't be read.");
    if (!Array.isArray(players) || players.length > 30) throw new UserError("That's too many players at once. Add the others later.");
    if (typeof worldBytes !== "number" || !(worldBytes > 0)) throw new UserError("How big is the world?");
    if (worldBytes > this.config.maxImportBytes) throw new UserError("That world is too big to move.", 413);
    await this.needRoom(worldBytes);

    const found = await this.mods.plan(minecraft, loader as Loader | null, loader === null ? undefined : String(loaderVersion), mods, this.config.proxy !== undefined);
    const guests: Plan["players"] = { invited: [], notFound: [] };
    for (const name of new Set(players.map(String))) {
      try {
        const player = await this.players.find(name);
        if (!guests.invited.some((p) => p.uuid === player.uuid)) guests.invited.push(player);
      } catch (e) {
        if (!(e instanceof UserError) || e.status === 502) throw e;
        guests.notFound.push(name);
      }
    }
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO imports (id, user_id, name, plan, secret, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, user.id, name, JSON.stringify({ ...found, plain: loader === null, players: guests } satisfies Plan), randomBytes(32).toString("hex"), this.now());
    return this.show(user, id);
  }

  private row(user: User, id: string): Row {
    const row = this.db.prepare("SELECT * FROM imports WHERE id = ? AND user_id = ?").get(id, user.id) as Row | undefined;
    if (!row) throw gone();
    return row;
  }

  private state(row: Row): "upload" | "building" | "starting" | "asleep" | "done" | "failed" {
    if (row.world_id === null) return "upload";
    if (row.worked) return "done";
    const status = this.worlds.liveStatus(this.worlds.get(row.world_id));
    if (status === "awake") {
      this.db.prepare("UPDATE imports SET worked = 1 WHERE id = ?").run(row.id);
      return "done";
    }
    if (status === "building") return "building";
    if (status === "failed" || status === "missing") return "failed";
    return ["waking", "unknown", "moving"].includes(status) ? "starting" : "asleep";
  }

  private view(row: Row) {
    const { server, playersOnly, leftOut, players } = JSON.parse(row.plan) as Plan;
    return {
      id: row.id,
      state: this.state(row),
      name: row.name,
      expires: row.world_id === null ? row.created_at + DAY_MS : null,
      mods: { server, playersOnly, leftOut },
      players: { invited: players.invited.map((p) => p.name), notFound: players.notFound },
      world: row.world_id,
    };
  }

  async show(user: User, id: string) {
    await this.worlds.list(user); // brings what is known up to date
    return this.view(this.row(user, id));
  }

  async list(user: User) {
    await this.worlds.list(user);
    const rows = this.db.prepare("SELECT * FROM imports WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50").all(user.id) as unknown as Row[];
    return { imports: rows.map((r) => this.view(r)) };
  }

  cancel(user: User, id: string) {
    if (this.row(user, id).world_id !== null || this.receiving.has(id)) throw new UserError("It's too late to cancel that.", 409);
    this.db.prepare("DELETE FROM imports WHERE id = ?").run(id);
    rmSync(this.file(`${id}.tar.gz`), { force: true });
  }

  async receive(user: User, id: string, body: Readable) {
    const row = this.row(user, id);
    if (row.world_id !== null) throw new UserError("That world is already here.", 409);
    if (this.receiving.has(id)) throw new UserError("That world is already being sent.", 409);
    this.receiving.add(id);
    const [part, whole] = [this.file(`${id}.part`), this.file(`${id}.tar.gz`)];
    try {
      this.worlds.checkNew(user, row.name);
      let level: Level | undefined;
      const { stream, result } = measure();
      try {
        const max = this.config.maxImportBytes;
        await pipeline(body, createGunzip(), (from) => cleanArchive(from, max, (l) => (level = l)), createGzip({ level: 1 }), stream, createWriteStream(part, { mode: 0o600 }));
      } catch (e) {
        if (e instanceof UserError) throw e;
        console.error("receiving a world:", (e as Error).message);
        if ((e as NodeJS.ErrnoException).code === "ENOSPC") throw new UserError("The doodcraft computer's disk is full. Ask a parent.", 409);
        throw new UserError("The world didn't arrive in one piece. Try again.");
      }
      await rename(part, whole);
      await this.worlds.exclusive(() => this.build(user, id, level!, result().sha512));
      return await this.show(user, id);
    } catch (e) {
      if (this.db.prepare("SELECT 1 FROM imports WHERE id = ? AND world_id IS NULL").get(id)) rmSync(whole, { force: true });
      throw e;
    } finally {
      this.receiving.delete(id);
      rmSync(part, { force: true });
    }
  }

  private async build(user: User, id: string, level: Level, sha512: string) {
    const row = this.row(user, id);
    const plan = JSON.parse(row.plan) as Plan;
    const { minecraft, loader, loaderVersion, java, files, proxyFile, light, plain } = plan;
    const needs: Needs = {
      title: null, version: null, minecraft, loader, loaderVersion, mods: files, proxyFile, light, plain,
      properties: {
        gamemode: level.gamemode, difficulty: level.difficulty, hardcore: String(level.hardcore),
        // Without it, players whose mods let them fly get thrown out.
        ...(files.some((f) => !light.includes(f.file)) && { "allow-flight": "true" }),
      },
    };
    const index = this.index(plan, row.name);
    const url = `${this.config.ownUrl}/api/transfers/${row.secret}`;
    await this.worlds.make(
      user,
      row.name,
      {
        template: "moved", disk: DISK, cpu: 400, needs,
        install: { java, url: `${url}/pack`, sha512: createHash("sha512").update(index).digest("hex"), world: { url: `${url}/world`, sha512 } },
      },
      (world) => this.db.prepare("UPDATE imports SET world_id = ? WHERE id = ?").run(world, id),
    );
    if (this.row(user, id).world_id === null) return;
    for (const player of plan.players.invited) this.friends.invite(this.row(user, id).world_id!, player);
  }

  /** The same thing a Modrinth pack has inside, so the same installer can use it. */
  private index({ files, minecraft, loader, loaderVersion }: Plan, name: string): string {
    return JSON.stringify({
      formatVersion: 1, game: "minecraft", versionId: "1", name,
      files: files.map((f) => ({ path: `mods/${f.file}`, hashes: { sha512: f.sha512 }, downloads: [f.url] })),
      dependencies: { minecraft, [loader === "fabric" ? "fabric-loader" : loader]: loaderVersion },
    });
  }

  /** For the game host, which has nothing but the secret. */
  fetch(secret: string, what: string): string | { file: string } {
    const row = this.db.prepare("SELECT * FROM imports WHERE secret = ? AND world_id IS NOT NULL").get(secret) as Row | undefined;
    if (!row) throw gone();
    if (what === "pack") return this.index(JSON.parse(row.plan), row.name);
    const file = this.file(`${row.id}.tar.gz`);
    if (!statSync(file, { throwIfNoEntry: false })) throw gone();
    return { file };
  }

  // ---- copying one back out ----

  /** Whether this person could now. */
  canExport(user: User, world: World) {
    return (user.role === "parent" || user.id === world.owner_id) && world.phase === "ready" && this.worlds.status(world) === "asleep" && this.worlds.isHere(world);
  }

  async startExport(user: User, id: number) {
    await this.worlds.refresh();
    const world = this.worlds.get(id);
    if (user.role !== "parent" && user.id !== world.owner_id) throw new UserError(`Only ${world.owner} or a parent can do that.`, 403);
    if (!this.canExport(user, world)) throw new UserError("Put the world to sleep first.", 409);
    const busy = [...this.exports.values()].find((e) => e.world === id && e.state === "packing");
    if (busy) {
      if (busy.user === user.id) return this.showExport(user, busy.id);
      throw new UserError("Someone else is copying it right now. Try again in a minute.", 409);
    }
    const job: Export = { id: randomUUID(), user: user.id, world: id, state: "packing", bytes: null, sha512: null, error: null, at: this.now() };
    this.exports.set(job.id, job);
    void this.pack(job, world);
    return this.showExport(user, job.id);
  }

  showExport(user: User, id: string) {
    const job = this.exports.get(id);
    if (!job || job.user !== user.id) throw gone();
    const { state, bytes, sha512, error } = job;
    return { id, state, bytes, sha512, error };
  }

  exported(user: User, id: string): { file: string; bytes: number } {
    const { state, bytes } = this.showExport(user, id);
    if (state !== "ready") throw new UserError("It isn't ready yet.", 409);
    return { file: this.file(`export-${id}`), bytes: bytes! };
  }

  /** Never throws. */
  private async pack(job: Export, world: World) {
    const { copying } = this.worlds;
    const uuid = world.pelican_uuid!;
    const file = this.file(`export-${job.id}`);
    let mine = false;
    try {
      while (copying.has(world.id)) {
        if (this.now() - job.at > 3600_000) throw new UserError("It's still being backed up. Try again later.");
        await sleep(this.pollMs);
      }
      // As with backups: taken out again when anything wakes the world, as the copy may then be torn.
      if (this.worlds.status(this.worlds.get(world.id)) !== "asleep") throw new UserError("Someone woke the world. Try again when it's asleep.");
      copying.set(world.id, "asleep");
      mine = true;
      const names = await this.pelican.names(uuid, "/");
      if (names.some((n) => /^world_(nether|the_end)$/.test(n))) throw new UserError("This world is kept in an older way that can't be copied to single player yet.");
      if (!names.includes("world")) throw new UserError("This world has never been played, so there is nothing to copy.");
      const left = names.filter((n) => n.startsWith(EXPORT_NAME));
      if (left.length) await this.pelican.deleteFiles(uuid, left);

      const archive = await this.pelican.compress(uuid, ["world"], EXPORT_NAME);
      const { stream, result } = measure();
      try {
        const from = Readable.from(await this.pelican.download(uuid, archive));
        const to = createWriteStream(file, { mode: 0o600 });
        if (world.needs) await pipeline(from, stream, to);
        else await pipeline(from, createGunzip(), fromPaper, createGzip(), stream, to);
      } finally {
        await this.pelican.deleteFiles(uuid, [archive]).catch((e) => console.error(`cleaning up ${world.slug}:`, (e as Error).message));
      }
      await this.worlds.refresh();
      if (!copying.has(world.id)) throw new UserError("Someone woke the world while it was copied. Try again when it's asleep.");
      Object.assign(job, { state: "ready", ...result() });
    } catch (e) {
      if (!(e instanceof UserError)) console.error(`copying ${world.slug}:`, (e as Error).message);
      rmSync(file, { force: true });
      Object.assign(job, { state: "failed", error: e instanceof UserError ? e.message : "The world couldn't be copied. Try again in a moment." });
    } finally {
      if (mine) copying.delete(world.id);
    }
  }

  /** Called every minute. Never throws. */
  tidy() {
    try {
      for (const row of this.db.prepare("SELECT * FROM imports").all() as unknown as Row[]) {
        const state = this.state(row);
        const old = this.now() - row.created_at > DAY_MS;
        if (state === "upload" && old && !this.receiving.has(row.id)) this.db.prepare("DELETE FROM imports WHERE id = ?").run(row.id);
        // Kept until then, so that a failed one can be installed again in Pelican.
        if (state === "done" || (old && state !== "building" && !this.receiving.has(row.id))) rmSync(this.file(`${row.id}.tar.gz`), { force: true });
      }
      const known = new Set(this.db.prepare("SELECT id FROM imports").all().map((r) => `${r.id}.tar.gz`));
      for (const file of readdirSync(this.config.transferFolder)) {
        if (file.endsWith(".tar.gz") && !known.has(file)) rmSync(this.file(file), { force: true });
      }
      for (const job of this.exports.values()) {
        if (job.state === "packing" || this.now() - job.at < DAY_MS) continue;
        this.exports.delete(job.id);
        rmSync(this.file(`export-${job.id}`), { force: true });
      }
    } catch (e) {
      console.error("tidying transfers:", (e as Error).message);
    }
  }
}
