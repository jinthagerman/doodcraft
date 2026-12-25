import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Role = "kid" | "parent";
export interface User {
  id: number;
  name: string;
  role: Role;
}
/** creating: asking Pelican for it. installing: Pelican is setting it up. */
export type Phase = "creating" | "installing" | "ready" | "failed" | "missing";
export interface World {
  id: number;
  name: string;
  slug: string;
  template: string;
  owner_id: number;
  owner: string;
  phase: Phase;
  pelican_id: number | null;
  pelican_uuid: string | null;
  created_at: number;
  /** What players need to join, as JSON (see Needs), or null for a plain world. */
  needs: string | null;
  /** Since when it may differ from its newest backup, or null. */
  changed_at: number | null;
  saved_at: number | null;
  backup_failed: number;
  /** Saving is paused in the running world while it is copied. */
  saving_off: number;
  /** Going back to a backup: when that began, and the id of Pelican's last answer about an earlier time. */
  restoring: string | null;
  /** Going back went wrong, so its files may be incomplete. */
  broken: number;
}

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      role TEXT NOT NULL CHECK (role IN ('kid', 'parent')),
      pin_salt TEXT NOT NULL,
      pin_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    -- Steam Machines and such that act for someone. They only get to /api/deck/.
    CREATE TABLE IF NOT EXISTS devices (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      used_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS worlds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      template TEXT NOT NULL,
      owner_id INTEGER NOT NULL REFERENCES users(id),
      phase TEXT NOT NULL,
      pelican_id INTEGER,
      pelican_uuid TEXT,
      created_at INTEGER NOT NULL
    );
    -- Each family member's own Minecraft account, which may join every world.
    CREATE TABLE IF NOT EXISTS accounts (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      uuid TEXT NOT NULL,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS friends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      uuid TEXT NOT NULL,
      name TEXT NOT NULL,
      all_worlds INTEGER NOT NULL,
      UNIQUE (owner_id, uuid)
    );
    CREATE TABLE IF NOT EXISTS friend_worlds (
      friend_id INTEGER NOT NULL REFERENCES friends(id) ON DELETE CASCADE,
      world_id INTEGER NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
      PRIMARY KEY (friend_id, world_id)
    );
    -- People who were turned away. asked: the world's owner would like them let in.
    CREATE TABLE IF NOT EXISTS knocks (
      world_id INTEGER NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
      uuid TEXT NOT NULL,
      name TEXT NOT NULL,
      at INTEGER NOT NULL,
      asked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (world_id, uuid)
    );
    CREATE TABLE IF NOT EXISTS world_backups (
      world_id INTEGER PRIMARY KEY REFERENCES worlds(id) ON DELETE CASCADE,
      changed_at INTEGER,
      saved_at INTEGER,
      backup_failed INTEGER NOT NULL DEFAULT 0,
      saving_off INTEGER NOT NULL DEFAULT 0,
      restoring TEXT,
      broken INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS world_packs (
      world_id INTEGER PRIMARY KEY REFERENCES worlds(id) ON DELETE CASCADE,
      needs TEXT NOT NULL
    );
    -- Worlds being moved here from a Prism instance. See imports.ts.
    CREATE TABLE IF NOT EXISTS imports (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      plan TEXT NOT NULL,
      -- In the addresses the game host fetches the world from.
      secret TEXT NOT NULL UNIQUE,
      world_id INTEGER REFERENCES worlds(id) ON DELETE SET NULL,
      worked INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS world_backups_row AFTER INSERT ON worlds BEGIN
      INSERT INTO world_backups (world_id, changed_at) VALUES (new.id, new.created_at);
    END;
    INSERT OR IGNORE INTO world_backups (world_id, changed_at) SELECT id, created_at FROM worlds;
  `);
  return db;
}
