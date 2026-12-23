import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Db, Role, User } from "./db.ts";
import { UserError } from "./errors.ts";

export const SESSION_SECONDS = 30 * 24 * 3600;
const FREE_TRIES = 5;
const MAX_WAIT = 15 * 60_000;

const hashPin = (pin: string, salt: string) => scryptSync(pin, Buffer.from(salt, "hex"), 32);
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export class Auth {
  private db: Db;
  private now: () => number;
  private failures = new Map<number, { count: number; until: number }>();

  constructor(db: Db, now = Date.now) {
    this.db = db;
    this.now = now;
  }

  users(): User[] {
    return this.db.prepare("SELECT id, name, role FROM users ORDER BY role, name").all() as unknown as User[];
  }

  /** Add someone, or give an existing person a new PIN and role. */
  saveUser(name: string, role: Role, pin: string) {
    name = name.trim();
    if (!name || name.length > 30) throw new UserError("Names need 1 to 30 characters.");
    if (!/^\d{4,8}$/.test(pin)) throw new UserError("Use 4 to 8 digits for the PIN.");
    const salt = randomBytes(16).toString("hex");
    this.db
      .prepare(
        `INSERT INTO users (name, role, pin_salt, pin_hash) VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET role = excluded.role, pin_salt = excluded.pin_salt, pin_hash = excluded.pin_hash`,
      )
      .run(name, role, salt, hashPin(pin, salt).toString("hex"));
    this.db.prepare("DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE name = ?)").run(name);
  }

  login(userId: number, pin: string): string {
    const failed = this.failures.get(userId);
    if (failed && failed.until > this.now()) {
      const minutes = Math.ceil((failed.until - this.now()) / 60_000);
      throw new UserError(`Too many wrong PINs. Try again in ${minutes} minute${minutes > 1 ? "s" : ""}.`, 429);
    }
    const row = this.db.prepare("SELECT pin_salt, pin_hash FROM users WHERE id = ?").get(userId) as
      | { pin_salt: string; pin_hash: string }
      | undefined;
    if (!row || !timingSafeEqual(hashPin(pin, row.pin_salt), Buffer.from(row.pin_hash, "hex"))) {
      if (row) {
        // PINs are short, so each further miss doubles the wait.
        const count = (failed?.count ?? 0) + 1;
        const wait = count < FREE_TRIES ? 0 : Math.min(60_000 * 2 ** (count - FREE_TRIES), MAX_WAIT);
        this.failures.set(userId, { count, until: this.now() + wait });
      }
      throw new UserError("That PIN isn't right.", 401);
    }
    this.failures.delete(userId);
    const token = randomBytes(32).toString("base64url");
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(this.now());
    this.db
      .prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .run(hashToken(token), userId, this.now() + SESSION_SECONDS * 1000);
    return token;
  }

  session(token: string | undefined): User | undefined {
    if (!token) return undefined;
    return this.db
      .prepare(
        `SELECT u.id, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`,
      )
      .get(hashToken(token), this.now()) as User | undefined;
  }

  logout(token: string | undefined) {
    if (token) this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
  }
}
