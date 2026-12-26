/**
 * Moves sleeping worlds between hosts: a backup is put into a server on the other host, and only once that has worked
 * does the world belong to it. The old server stays as it is, out of date and never started again, until a later move
 * back fills it anew. Each step is remembered, so doodcraft can be restarted at any time.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Backups } from "./backups.ts";
import type { Config } from "./config.ts";
import type { Copy, Db, Move, User, World } from "./db.ts";
import { UserError } from "./errors.ts";
import type { Hosts } from "./hosts.ts";
import { MOVED, type Pelican, PelicanError, type Server } from "./pelican.ts";
import type { Worlds } from "./worlds.ts";

const TRIES = 2;
const LONGEST_MS = 60 * 60_000;
const RETRY_MS = 3600_000;
const RUNNING = ["starting", "running", "stopping"];

export class Moves {
  private db: Db;
  private pelican: Pelican;
  private worlds: Worlds;
  private backups: Backups;
  private hosts: Hosts;
  private config: Config;
  private now: () => number;
  private pollMs: number;
  private busy = new Set<number>();
  private retryAt = new Map<number, number>();
  private tending = false;
  /** A host that restarts is not off. */
  surelyOffMs = 2 * 60_000;

  constructor(db: Db, pelican: Pelican, worlds: Worlds, backups: Backups, hosts: Hosts, config: Config, now = Date.now, pollMs = 3_000) {
    this.db = db;
    this.pelican = pelican;
    this.worlds = worlds;
    this.backups = backups;
    this.hosts = hosts;
    this.config = config;
    this.now = now;
    this.pollMs = pollMs;
    worlds.onMove = (id) => void this.carryOut(id);
  }

  /** Called every minute, and once at the start. Never throws. */
  async tick(): Promise<void> {
    for (const world of this.worlds.all()) if (world.moving) void this.carryOut(world.id);
    if (this.tending) return;
    this.tending = true;
    try {
      await this.tend();
    } catch (e) {
      console.error("old copies:", (e as Error).message);
    } finally {
      this.tending = false;
    }
  }

  /** A parent gives up on what was built since the last backup, because the host is off. */
  rescue(user: User, id: number) {
    return this.worlds.exclusive(async () => {
      if (user.role !== "parent") throw new UserError("Only a parent can do that.", 403);
      await this.worlds.refresh();
      const world = this.worlds.get(id);
      if (!this.worlds.isStranded(world)) throw new UserError("That isn't needed. Just wake the world.", 409);
      if (this.hosts.downFor(this.worlds.hostOf(world)) < this.surelyOffMs) {
        throw new UserError("Its computer only just stopped answering. It may be restarting, so wait two minutes.", 409);
      }
      const from = world.newest ?? (await this.backups.newest(world));
      if (!from) throw new UserError("It has never been backed up. Turn its computer back on.", 409);
      this.worlds.moveOrSay(world, { from, then: "start" });
      return this.worlds.view(this.worlds.get(id), user);
    });
  }

  /** For the game host, which has nothing but the secret. */
  async fetch(secret: string): Promise<{ stream: ReadableStream<Uint8Array> }> {
    const move = this.worlds.all().map((w) => w.moving && (JSON.parse(w.moving) as Move)).find((m) => m && m.secret === secret && m.checksum);
    if (!move) throw new UserError("That's gone.", 404);
    const [server, backup] = move.from!.split("/") as [string, string];
    if (this.config.backupFilesUrl) {
      const reply = await fetch(`${this.config.backupFilesUrl}/${server}/${backup}.tar.gz`).catch((e) => console.error("backup files:", (e as Error).message));
      if (reply?.ok && reply.body) return { stream: reply.body };
      await reply?.body?.cancel();
      console.error(`${server}/${backup} isn't in the backup folder, asking its host`);
    }
    try {
      return { stream: await this.pelican.downloadBackup(server, backup) };
    } catch (e) {
      // Handled here, so that the address with the secret doesn't end up in the log.
      console.error("fetching a backup from its host:", (e as Error).message);
      throw new UserError("Its host doesn't answer.", 502);
    }
  }

  // ---- one move ----

  /** Never throws. */
  private async carryOut(id: number) {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    try {
      await this.worlds.refresh();
      // Pelican may still be starting, like after a power cut. tick() tries again.
      if (!this.worlds.reachable || this.worlds.hostOf(this.worlds.get(id)) === undefined) return;
      await this.run(id);
    } catch (e) {
      const world = this.worlds.all().find((w) => w.id === id);
      if (!world?.moving) return;
      console.error(`moving ${world.slug}:`, (e as Error).message);
      const move = JSON.parse(world.moving) as Move;
      await this.worlds.exclusive(async () => {
        const inPlace = move.to?.id === world.pelican_id;
        // Its own files may be half replaced. Any backup puts that right.
        this.db.prepare("UPDATE world_backups SET moving = NULL, broken = CASE WHEN ? THEN 1 ELSE broken END WHERE world_id = ?").run(inPlace && move.tries ? 1 : 0, id);
        const why = e instanceof UserError ? e.message : "Ask a parent to check it.";
        this.worlds.notes.set(id, `${move.then === "start" ? "It couldn't move to another computer." : "Going back didn't work."} ${why}`);
        await this.worlds.refreshAnew();
      });
    } finally {
      this.busy.delete(id);
    }
  }

  private async run(id: number) {
    const move = JSON.parse(this.worlds.get(id).moving!) as Move;
    const save = () => this.worlds.set(id, "moving", JSON.stringify(move));

    if (!move.from) {
      await this.backUp(id);
      move.from = this.worlds.get(id).newest!;
      save();
    }
    const world = this.worlds.get(id);
    if (!move.checksum) {
      const [server, backup] = move.from.split("/") as [string, string];
      const { is_successful, checksum } = await this.pelican.backup(server, backup);
      if (!is_successful || !checksum) throw new Error(`${move.from} can't be used`);
      move.checksum = checksum;
      save();
    }
    const like = await this.pelican.one(world.pelican_id!);
    const filling = { url: `${this.config.ownUrl}/api/transfers/${move.secret}/backup`, checksum: move.checksum!, id: move.id };

    if (!move.to) {
      const copy = this.worlds.copies(id).find((c) => this.worlds.hostOfCopy(c) === move.host);
      if (this.worlds.hostOf(world) === move.host) move.to = { id: world.pelican_id!, uuid: world.pelican_uuid! };
      else if (copy) move.to = { id: copy.pelican_id, uuid: copy.pelican_uuid };
      else {
        const external = `doodcraft-${world.slug}-${world.created_at}-${move.host}`;
        // It is there already if doodcraft was stopped right after asking for it.
        let made: Server | undefined = await this.pelican.findExternal(external);
        if (!made) {
          made = await this.pelican.createLike(like, external, move.host, move.memory, filling);
          move.tries = 1;
        }
        move.to = { id: made.id, uuid: made.uuid };
        this.db.prepare("INSERT OR IGNORE INTO world_copies (pelican_id, pelican_uuid, world_id) VALUES (?, ?, ?)").run(made.id, made.uuid, id);
      }
      save();
    }

    const { to } = move;
    const until = this.now() + LONGEST_MS;
    for (let failures = 0; ; await sleep(this.pollMs)) {
      if (this.now() > until) throw new Error("it never finished");
      let server: Server;
      try {
        server = await this.pelican.one(to.id);
        failures = 0;
      } catch (e) {
        if ((e instanceof PelicanError && e.status === 404) || ++failures > 20) throw e;
        continue;
      }
      if (server.status === null && (await this.pelican.readFile(to.uuid, MOVED)).trim() === move.id) break;
      if (server.status !== null && !server.status.endsWith("_failed")) continue;
      if (move.tries >= TRIES) throw new Error("the world didn't arrive. The server's install log in Pelican says why");
      // Whatever is in there is about to be replaced.
      const copy = this.worlds.copies(id).find((c) => c.pelican_id === to.id);
      if (copy && server.status === null) {
        if (RUNNING.includes(await this.pelican.state(to.uuid))) throw new UserError("Its old copy there is still running. Try again in a minute.");
        if (copy.unsaved) await this.saveCopy(copy, world);
      }
      move.tries++;
      save();
      await this.pelican.refill(to.id, like, move.memory, filling);
    }
    await this.worlds.arrive(id, move);
  }

  /** Make sure the newest backup is how the world is now. */
  private async backUp(id: number) {
    const until = this.now() + LONGEST_MS;
    while (this.worlds.copying.has(id)) {
      if (this.now() > until) throw new Error("another backup never finished");
      await sleep(this.pollMs);
    }
    const world = this.worlds.get(id);
    // It was backed up when it fell asleep, and nothing can have changed since.
    if (!this.hosts.isUp(this.worlds.hostOf(world))) {
      if (world.changed_at === null && world.newest) return;
      throw new UserError("Its computer is off.");
    }
    if (world.changed_at === null && world.newest) {
      const [server, backup] = world.newest.split("/") as [string, string];
      // Someone may have put in a plugin while it slept.
      const [made, edited] = await Promise.all([this.pelican.backup(server, backup).catch(() => undefined), this.pelican.lastEdit(world.pelican_uuid!)]);
      if (made?.is_successful && Date.parse(made.created_at) >= edited) return;
    }
    const saved = await this.backups.save(world).catch((e) => console.error(`backing up ${world.slug} before moving it:`, (e as Error).message));
    if (!saved) throw new UserError("It couldn't be backed up first. Try again in ten minutes.");
  }

  // ---- old copies ----

  /** Wings starts everything again that ran before a power cut, also what has moved away since. */
  private async tend() {
    const copies = this.worlds.all().flatMap((world) => this.worlds.copies(world.id).map((copy) => ({ copy, world })));
    if (!copies.length) return void this.worlds.strays.clear();
    await this.worlds.refresh();
    const servers = new Map((await this.pelican.list()).map((s) => [s.id, s]));
    for (const { copy, world } of copies) {
      const id = copy.pelican_id;
      const server = servers.get(id);
      try {
        const now = this.worlds.all().find((w) => w.id === world.id);
        if (!now || now.pelican_id === id || (now.moving && (JSON.parse(now.moving) as Move).to?.id === id)) continue;
        if (!server) {
          this.db.prepare("DELETE FROM world_copies WHERE pelican_id = ?").run(id);
          this.worlds.strays.delete(id);
          continue;
        }
        if (!this.hosts.isUp(server.node) || server.status !== null) continue;
        const state = await this.pelican.state(copy.pelican_uuid);
        if (RUNNING.includes(state)) {
          this.worlds.strays.set(id, { host: server.node, memory: server.limits.memory });
          this.db.prepare("UPDATE world_copies SET unsaved = 1 WHERE pelican_id = ?").run(id);
          console.log(`${world.slug} has moved away, stopping its old copy`);
          if (state !== "stopping") await this.pelican.power(copy.pelican_uuid, "stop");
        } else if (state === "offline") {
          this.worlds.strays.delete(id);
          if (copy.unsaved && (this.retryAt.get(id) ?? 0) <= this.now()) await this.saveCopy(copy, world);
        }
      } catch (e) {
        this.retryAt.set(id, this.now() + RETRY_MS);
        console.error(`old copy of ${world.slug}:`, (e as Error).message);
      }
    }
  }

  private async saveCopy(copy: Copy, world: World) {
    await this.backups.saveCopy(copy, world);
    this.db.prepare("UPDATE world_copies SET unsaved = 0 WHERE pelican_id = ?").run(copy.pelican_id);
  }
}
