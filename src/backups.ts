import { setTimeout as sleep } from "node:timers/promises";
import type { Copy, Db, User, World } from "./db.ts";
import { UserError } from "./errors.ts";
import { type Backup, type Pelican, PelicanError } from "./pelican.ts";
import type { Worlds } from "./worlds.ts";

const EVERY_MS = 6 * 3600_000; // while a world stays awake
const RETRY_MS = 3600_000;
const LOST_MS = 120_000;
// Pelican gives up on a backup itself after 6 hours.
const STUCK_MS = 6 * 3600_000;
const LIMIT = 20; // thin() keeps at most 17
const AUTOMATIC = "Doodcraft: automatic";
const BEFORE = "Doodcraft: before going back";
const LEFT = "Doodcraft: left on the other computer";
// Paper makes these again from server.jar and cache/.
const IGNORED = ["/logs/", "/crash-reports/", "/.cache/", "/doodcraft-export*"];
/** Paper downloads these again. A modded server doesn't, and could not start without them. */
const IGNORED_PLAIN = [...IGNORED, "/libraries/", "/versions/"];

export interface BackupView {
  id: string;
  at: number;
  bytes: number;
  before: boolean;
  /** Played on a host after it had been given up on. */
  left: boolean;
}

/** Which of doodcraft's own backups can go: all but the last few, one a day for 7 days and one a week for 4 weeks. */
export function thin(backups: Backup[]): Backup[] {
  const mine = backups
    .filter((b) => b.completed_at && !b.is_locked && [AUTOMATIC, BEFORE, LEFT].includes(b.name))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const good = mine.filter((b) => b.is_successful);
  const keep = new Set([...good.slice(0, 3), ...[BEFORE, LEFT].flatMap((name) => good.filter((b) => b.name === name).slice(0, 3))]);
  // Counts days and weeks that have a backup, so a world nobody plays for a year keeps what it has.
  const newestPer = (count: number, period: (at: Date) => number) => {
    const periods = new Map<number, Backup>();
    for (const b of good) {
      const key = period(new Date(b.created_at));
      if (!periods.has(key)) periods.set(key, b);
    }
    for (const b of [...periods.values()].slice(0, count)) keep.add(b);
  };
  const day = (at: Date) => Math.floor(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / 86_400_000);
  newestPer(7, day);
  newestPer(4, (at) => Math.floor((day(at) + 3) / 7)); // weeks start on Monday
  return mine.filter((b) => !keep.has(b));
}

export class Backups {
  private db: Db;
  private pelican: Pelican;
  private worlds: Worlds;
  private now: () => number;
  private pollMs: number;
  private flushMs: number;
  private running = false;
  private retryAt = new Map<number, number>();
  private finishing = new Set<number>();

  constructor(db: Db, pelican: Pelican, worlds: Worlds, now = Date.now, pollMs = 3_000, flushMs = 10_000) {
    this.db = db;
    this.pelican = pelican;
    this.worlds = worlds;
    this.now = now;
    this.pollMs = pollMs;
    this.flushMs = flushMs;
  }

  /** Back up worlds that were played in, one at a time. Called every minute. Never throws. */
  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.worlds.refresh();
      if (!this.worlds.reachable) return;
      for (const { id } of this.worlds.all()) {
        const world = this.worlds.all().find((w) => w.id === id);
        if (world?.phase !== "ready") continue;
        // Left over from before doodcraft was restarted.
        if (world.restoring !== null) void this.finishRestore(world);
        else if (world.saving_off && !this.worlds.copying.has(id)) await this.savingOn(world);
        if (!this.isDue(world)) continue;
        try {
          await this.copy(world, AUTOMATIC);
        } catch (e) {
          console.error(`backing up ${world.slug}:`, (e as Error).message);
          // Pelican only allows two in ten minutes. That is no reason to worry anyone.
          if (e instanceof PelicanError && e.status === 429) continue;
          this.retryAt.set(id, this.now() + RETRY_MS);
          this.worlds.set(id, "backup_failed", 1);
        }
      }
    } catch (e) {
      console.error("backups:", (e as Error).message);
    } finally {
      this.running = false;
    }
  }

  private isDue(world: World): boolean {
    if (world.changed_at === null || (this.retryAt.get(world.id) ?? 0) > this.now()) return false;
    const status = this.worlds.status(world);
    if (status === "asleep") return true;
    return status === "awake" && this.now() - Math.max(world.saved_at ?? 0, world.changed_at) > EVERY_MS;
  }

  /** Back up a sleeping world right now. */
  save(world: World): Promise<boolean> {
    return this.copy(world, AUTOMATIC);
  }

  /** Back up what a world left behind on another host. */
  async saveCopy({ pelican_id, pelican_uuid }: Copy, world: World) {
    await this.pelican.allowBackups(pelican_id, LIMIT);
    const made = await this.finished(pelican_uuid, await this.pelican.startBackup(pelican_uuid, LEFT, this.ignored(world)));
    if (!made.is_successful) throw new Error("Pelican couldn't back it up");
  }

  /** The last one that worked, like World.newest. */
  async newest(world: World): Promise<string | null> {
    const [last] = (await this.good(world)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return last ? `${last.server}/${last.uuid}` : null;
  }

  private ignored(world: World) {
    return (world.needs ? IGNORED : IGNORED_PLAIN).join("\n");
  }

  private async finished(uuid: string, made: Backup): Promise<Backup> {
    for (let failures = 0; !made.completed_at; ) {
      if (this.now() - Date.parse(made.created_at) > STUCK_MS) throw new Error("it never finished");
      await sleep(this.pollMs);
      try {
        made = await this.pelican.backup(uuid, made.uuid);
        failures = 0;
      } catch (e) {
        if (++failures > 20) throw e;
      }
    }
    return made;
  }

  /** Every backup of a world, also those its servers on other hosts made. */
  private async everywhere(world: World): Promise<(Backup & { server: string })[]> {
    const of = async (server: string) => (await this.pelican.backups(server)).map((b) => ({ ...b, server }));
    const others = this.worlds.copies(world.id).map((c) =>
      of(c.pelican_uuid).catch((e) => {
        // For example while it is being filled anew.
        console.error(`backups of an old copy of ${world.slug}:`, (e as Error).message);
        return [];
      }));
    return (await Promise.all([of(world.pelican_uuid!), ...others])).flat();
  }

  /** Make a backup. False if it had to be given up because the world was started or stopped meanwhile. */
  private async copy(world: World, name: string, protect?: string): Promise<boolean> {
    const { id } = world;
    const uuid = world.pelican_uuid!;
    if (this.worlds.copying.has(id)) return false;
    const status = this.worlds.liveStatus(world);
    if (!["asleep", "awake", "moving"].includes(status) || !this.worlds.isHere(world)) return false;
    // Worlds takes it out again when anything starts or stops the world, as the copy may then be torn.
    this.worlds.copying.set(id, status);
    try {
      const old = await this.everywhere(world);
      if (old.some((b) => b.server === uuid && !b.completed_at && this.now() - Date.parse(b.created_at) < STUCK_MS)) return false;
      for (const b of thin(old) as typeof old) {
        if (b.uuid === protect || `${b.server}/${b.uuid}` === world.newest) continue;
        const gone = this.pelican.deleteBackup(b.server, b.uuid);
        // Another host may be off. There is always a next time.
        await (b.server === uuid ? gone : gone.catch((e) => console.error(`thinning out ${world.slug}:`, (e as Error).message)));
      }
      await this.pelican.allowBackups(world.pelican_id!, LIMIT);

      let made: Backup;
      try {
        if (status === "awake") {
          // Remembered first, so saving is turned back on even if doodcraft stops here.
          this.worlds.set(id, "saving_off", 1);
          await this.pelican.command(uuid, "save-off");
          await this.pelican.command(uuid, "save-all flush");
          await sleep(this.flushMs);
        }
        made = await this.pelican.startBackup(uuid, name, this.ignored(world));
        made = await this.finished(uuid, made);
      } finally {
        if (status === "awake") await this.savingOn(world);
      }
      if (!made.is_successful) throw new Error("Pelican couldn't make it");
      await this.worlds.refresh();
      if (!this.worlds.copying.has(id)) {
        await this.pelican.deleteBackup(uuid, made.uuid);
        return false;
      }
      this.worlds.set(id, "saved_at", this.now());
      this.worlds.set(id, "backup_failed", 0);
      this.worlds.set(id, "newest", `${uuid}/${made.uuid}`);
      if (status !== "awake") this.worlds.set(id, "changed_at", null);
      this.retryAt.delete(id);
      return true;
    } finally {
      this.worlds.copying.delete(id);
    }
  }

  /** Tried again by run() if it doesn't work. A world that is started again saves by itself. */
  private async savingOn(world: World) {
    try {
      if (this.worlds.liveStatus(world) === "awake") await this.pelican.command(world.pelican_uuid!, "save-on");
      this.worlds.set(world.id, "saving_off", 0);
    } catch (e) {
      console.error(`turning saving back on in ${world.slug}:`, (e as Error).message);
    }
  }

  // ---- going back ----

  private find(user: User, id: number): World {
    if (user.role !== "parent") throw new UserError("Only a parent can do that.", 403);
    const world = this.worlds.get(id);
    if (world.phase !== "ready") throw new UserError("That world has no backups.", 409);
    return world;
  }

  private async good(world: World) {
    try {
      return (await this.everywhere(world)).filter((b) => b.is_successful && b.completed_at);
    } catch (e) {
      console.error(`backups of ${world.slug}:`, (e as Error).message);
      throw new UserError("Can't reach the server computer right now.", 502);
    }
  }

  async list(user: User, id: number): Promise<BackupView[]> {
    return (await this.good(this.find(user, id)))
      .map((b) => ({ id: b.uuid, at: Date.parse(b.created_at), bytes: b.bytes, before: b.name === BEFORE, left: b.name === LEFT }))
      .sort((a, b) => b.at - a.at);
  }

  /** Put a world back to how it was. Answers once that has started; the world is "restoring" until it is done. */
  async restore(user: User, id: number, backup: string): Promise<void> {
    this.find(user, id);
    await this.worlds.exclusive(async () => {
      await this.worlds.refresh();
      const world = this.find(user, id);
      if (!["asleep", "broken"].includes(this.worlds.status(world))) throw new UserError("Put the world to sleep first.", 409);
      if (this.worlds.copying.has(id)) throw new UserError("It's being backed up right now. Try again in a minute.", 409);
      this.worlds.held.add(id); // from here on nobody can start it
    });
    try {
      const world = this.find(user, id);
      const chosen = (await this.good(world)).find((b) => b.uuid === backup);
      if (!chosen) throw new UserError("That backup is gone. Pick another one.", 404);
      // Whatever is there now can be brought back too. A broken world is not worth keeping.
      if (world.changed_at !== null && !world.broken) {
        const saved = await this.copy(world, BEFORE, backup).catch((e) => {
          console.error(`backing up ${world.slug} before going back:`, (e as Error).message);
          return false;
        });
        if (!saved) throw new UserError("Couldn't back up how it is now, so nothing was changed. Try again in ten minutes.", 502);
      }
      if (chosen.server !== world.pelican_uuid || !this.worlds.isHere(world)) {
        // Pelican only puts back what the same server has made.
        return this.worlds.moveOrSay(world, { from: `${chosen.server}/${backup}`, then: "stay" });
      }
      await this.startRestore(world, backup);
      void this.finishRestore(this.worlds.get(id));
    } finally {
      this.worlds.held.delete(id);
    }
  }

  private async startRestore(world: World, backup: string) {
    try {
      const last = (await this.pelican.lastRestore(world.pelican_uuid!))?.id ?? "none";
      this.worlds.set(world.id, "restoring", `${this.now()} ${last} ${backup}`);
      await this.pelican.restore(world.pelican_uuid!, backup);
    } catch (e) {
      console.error(`going back in ${world.slug}:`, (e as Error).message);
      // Without a clear no, it may have started after all. finishRestore() finds out.
      if (this.worlds.get(world.id).restoring !== null && !(e instanceof PelicanError && e.status >= 400 && e.status < 500)) return;
      this.worlds.set(world.id, "restoring", null);
      const busy = e instanceof PelicanError && e.status === 429;
      throw new UserError(`${busy ? "That's a lot of going back." : "That didn't work."} Nothing was changed. Try again in 15 minutes.`, 502);
    }
  }

  /** Wait until Pelican is done, and only let the world start again if it says that went well. Never throws. */
  private async finishRestore(world: World) {
    if (this.finishing.has(world.id)) return;
    this.finishing.add(world.id);
    try {
      const [started, before, backup] = world.restoring!.split(" ") as [string, string, string?];
      for (;;) {
        const server = (await this.pelican.list()).find((s) => s.id === world.pelican_id);
        if (!server) return;
        if (server.status === null) {
          const last = await this.pelican.lastRestore(world.pelican_uuid!);
          const answered = last !== undefined && last.id !== before;
          if (answered || this.now() - Number(started) > LOST_MS) {
            const worked = answered && last.worked;
            console.log(`${world.slug} ${worked ? "is back to an older backup" : "could not be put back"}`);
            this.db
              .prepare("UPDATE world_backups SET restoring = NULL, broken = ?, changed_at = CASE WHEN ? THEN NULL ELSE changed_at END, newest = ? WHERE world_id = ?")
              .run(worked ? 0 : 1, worked ? 1 : 0, worked && backup ? `${world.pelican_uuid}/${backup}` : world.newest, world.id);
            return await this.worlds.refresh();
          }
        }
        await sleep(this.pollMs);
      }
    } catch (e) {
      // run() starts this again within a minute.
      console.error(`going back in ${world.slug}:`, (e as Error).message);
    } finally {
      this.finishing.delete(world.id);
    }
  }
}
