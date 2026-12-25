import type { Db, User } from "./db.ts";
import { UserError } from "./errors.ts";
import { isUuid, type Player, type Players } from "./players.ts";

const MAX_FRIENDS = 100;
const MAX_KNOCKS = 30; // per world

interface FriendRow extends Player {
  id: number;
  owner_id: number;
  owner: string;
  all_worlds: number;
}

/** Everyone who may join a world: the family, and those friends of its owner who were invited to it. */
export function guestList(db: Db, worldId: number): Player[] {
  return db
    .prepare(
      `SELECT uuid, name FROM accounts
       UNION
       SELECT f.uuid, f.name FROM friends f JOIN worlds w ON w.owner_id = f.owner_id
       WHERE w.id = ? AND (f.all_worlds = 1
         OR EXISTS (SELECT 1 FROM friend_worlds fw WHERE fw.friend_id = f.id AND fw.world_id = w.id))
       ORDER BY uuid`,
    )
    .all(worldId)
    .map((row) => ({ uuid: String(row.uuid), name: String(row.name) }));
}

/** Remember that someone was turned away, so they can be let in without spelling their name. */
export function recordKnock(db: Db, worldId: number, player: Player, now: number) {
  if (!isUuid(player.uuid) || !/^\w{1,16}$/.test(player.name)) return;
  db.prepare(
    `INSERT INTO knocks (world_id, uuid, name, at) VALUES (?, ?, ?, ?)
     ON CONFLICT DO UPDATE SET name = excluded.name, at = excluded.at`,
  ).run(worldId, player.uuid, player.name, now);
  // Those a kid has asked about are kept longest, so strangers cannot push them off the list.
  db.prepare(
    `DELETE FROM knocks WHERE world_id = ? AND uuid NOT IN
       (SELECT uuid FROM knocks WHERE world_id = ? ORDER BY asked DESC, at DESC LIMIT ?)`,
  ).run(worldId, worldId, MAX_KNOCKS);
}

export class Friends {
  private db: Db;
  private players: Players;
  private changed: () => void;

  /** `changed` is called whenever someone's access may have changed. */
  constructor(db: Db, players: Players, changed: () => void) {
    this.db = db;
    this.players = players;
    this.changed = changed;
  }

  // ---- reading ----

  account(user: User): Player | null {
    const row = this.db.prepare("SELECT uuid, name FROM accounts WHERE user_id = ?").get(user.id);
    return row ? { uuid: String(row.uuid), name: String(row.name) } : null;
  }

  /** The user's own friends. */
  of(user: User): Player[] {
    return this.rows().filter((f) => f.owner_id === user.id).map(({ uuid, name }) => ({ uuid, name }));
  }

  private rows(): FriendRow[] {
    return this.db
      .prepare("SELECT f.*, u.name AS owner FROM friends f JOIN users u ON u.id = f.owner_id ORDER BY f.name COLLATE NOCASE, f.id")
      .all() as unknown as FriendRow[];
  }

  private knocks(user: User) {
    const rows = this.db
      .prepare(
        `SELECT k.*, w.name AS world, w.owner_id, u.name AS owner FROM knocks k
         JOIN worlds w ON w.id = k.world_id JOIN users u ON u.id = w.owner_id ORDER BY k.asked DESC, k.at DESC`,
      )
      .all() as unknown as (Player & { world_id: number; world: string; owner_id: number; owner: string; at: number; asked: number })[];
    return rows
      .filter((k) => user.role === "parent" || k.owner_id === user.id)
      .map((k) => ({ worldId: k.world_id, world: k.world, owner: k.owner, uuid: k.uuid, name: k.name, at: k.at, asked: k.asked === 1 }));
  }

  /** How many people at the door this user could do something about. */
  waiting(user: User): number {
    return this.knocks(user).filter((k) => user.role === "parent" || !k.asked).length;
  }

  overview(user: User) {
    const parent = user.role === "parent";
    const worlds = this.db.prepare("SELECT id, name, owner_id FROM worlds ORDER BY name COLLATE NOCASE").all();
    const invited = this.db.prepare("SELECT friend_id, world_id FROM friend_worlds").all();
    return {
      account: this.account(user),
      friends: this.rows()
        .filter((f) => parent || f.owner_id === user.id)
        .map((f) => ({
          id: f.id, uuid: f.uuid, name: f.name, owner: f.owner,
          worlds: f.all_worlds ? ("all" as const) : invited.filter((i) => i.friend_id === f.id).map((i) => Number(i.world_id)),
          // What its owner could invite this friend to.
          choices: worlds.filter((w) => w.owner_id === f.owner_id).map(({ id, name }) => ({ id, name })),
        })),
      choices: worlds.filter((w) => w.owner_id === user.id).map(({ id, name }) => ({ id, name })),
      knocks: this.knocks(user),
      family: parent
        ? this.db.prepare("SELECT u.id, u.name AS person, a.uuid, a.name FROM accounts a JOIN users u ON u.id = a.user_id ORDER BY u.name").all()
        : [],
    };
  }

  // ---- changing ----

  find(name: string): Promise<Player> {
    return this.players.find(name);
  }

  /** Look the name up again rather than trust the page, and check it is still the player who was shown. */
  private async confirmed(name: string, uuid: string): Promise<Player> {
    const player = await this.players.find(name);
    if (player.uuid !== uuid) throw new UserError("That name belongs to someone else now. Look it up again.", 409);
    return player;
  }

  async setAccount(user: User, name: string, uuid: string) {
    const player = await this.confirmed(name, uuid);
    this.db
      .prepare(
        `INSERT INTO accounts (user_id, uuid, name) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET uuid = excluded.uuid, name = excluded.name`,
      )
      .run(user.id, player.uuid, player.name);
    this.changed();
  }

  removeAccount(user: User, userId: number) {
    if (user.role !== "parent" && user.id !== userId) throw new UserError("Only a parent can do that.", 403);
    this.db.prepare("DELETE FROM accounts WHERE user_id = ?").run(userId);
    this.changed();
  }

  async add(user: User, name: string, uuid: string, worlds: unknown) {
    const player = await this.confirmed(name, uuid);
    const access = this.access(user.id, worlds);
    const mine = this.rows().filter((f) => f.owner_id === user.id);
    if (mine.some((f) => f.uuid === player.uuid)) throw new UserError(`${player.name} is already your friend. Change their worlds instead.`, 409);
    if (mine.length >= MAX_FRIENDS) throw new UserError(`You already have ${MAX_FRIENDS} friends here, which is the most you can have.`, 409);
    this.save(user.id, player, access);
  }

  change(user: User, id: number, worlds: unknown) {
    const friend = this.mine(user, id);
    this.save(friend.owner_id, friend, this.access(friend.owner_id, worlds));
  }

  remove(user: User, id: number) {
    this.db.prepare("DELETE FROM friends WHERE id = ?").run(this.mine(user, id).id);
    this.changed();
  }

  /** A kid would like someone who tried to join to be let in. */
  ask(user: User, worldId: number, uuid: string) {
    this.knock(user, worldId, uuid);
    this.db.prepare("UPDATE knocks SET asked = 1 WHERE world_id = ? AND uuid = ?").run(worldId, uuid);
  }

  /** Let someone who tried to join into that one world. They become a friend of its owner. */
  allow(user: User, worldId: number, uuid: string) {
    const knock = this.knock(user, worldId, uuid);
    if (user.role !== "parent") throw new UserError("Ask a parent to let them in.", 403);
    this.invite(worldId, knock);
  }

  /** Let someone into one world, beside those they can already join. They become a friend of its owner. */
  invite(worldId: number, player: Player) {
    const { owner_id } = this.db.prepare("SELECT owner_id FROM worlds WHERE id = ?").get(worldId) as { owner_id: number };
    const known = this.rows().find((f) => f.owner_id === owner_id && f.uuid === player.uuid);
    const before = known ? this.db.prepare("SELECT world_id FROM friend_worlds WHERE friend_id = ?").all(known.id) : [];
    this.save(owner_id, player, known?.all_worlds ? "all" : [...new Set([...before.map((b) => Number(b.world_id)), worldId])]);
  }

  dismiss(user: User, worldId: number, uuid: string) {
    this.knock(user, worldId, uuid);
    this.db.prepare("DELETE FROM knocks WHERE world_id = ? AND uuid = ?").run(worldId, uuid);
  }

  private mine(user: User, id: number): FriendRow {
    const friend = this.rows().find((f) => f.id === id && (user.role === "parent" || f.owner_id === user.id));
    if (!friend) throw new UserError("That friend isn't on the list any more.", 404);
    return friend;
  }

  private knock(user: User, worldId: number, uuid: string) {
    const knock = this.knocks(user).find((k) => k.worldId === worldId && k.uuid === uuid);
    if (!knock) throw new UserError("They're not on the list any more.", 404);
    return knock;
  }

  private access(ownerId: number, worlds: unknown): "all" | number[] {
    if (worlds === "all") return "all";
    if (!Array.isArray(worlds) || !worlds.length) throw new UserError("Pick at least one world.");
    const own = new Set(this.db.prepare("SELECT id FROM worlds WHERE owner_id = ?").all(ownerId).map((w) => w.id));
    if (!worlds.every((id) => own.has(id))) throw new UserError("You can only invite friends to your own worlds.", 403);
    return [...new Set(worlds as number[])];
  }

  private save(ownerId: number, player: Player, access: "all" | number[]) {
    this.db.exec("BEGIN");
    try {
      const { id } = this.db
        .prepare(
          `INSERT INTO friends (owner_id, uuid, name, all_worlds) VALUES (?, ?, ?, ?)
           ON CONFLICT(owner_id, uuid) DO UPDATE SET name = excluded.name, all_worlds = excluded.all_worlds RETURNING id`,
        )
        .get(ownerId, player.uuid, player.name, access === "all" ? 1 : 0) as { id: number };
      this.db.prepare("DELETE FROM friend_worlds WHERE friend_id = ?").run(id);
      const invite = this.db.prepare("INSERT INTO friend_worlds (friend_id, world_id) VALUES (?, ?)");
      if (access !== "all") for (const world of access) invite.run(id, world);
      // They no longer have to wait outside the worlds they can now join.
      this.db
        .prepare(
          `DELETE FROM knocks WHERE uuid = ? AND world_id IN (SELECT id FROM worlds WHERE owner_id = ?)
           AND (? OR world_id IN (SELECT world_id FROM friend_worlds WHERE friend_id = ?))`,
        )
        .run(player.uuid, ownerId, access === "all" ? 1 : 0, id);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.changed();
  }
}
