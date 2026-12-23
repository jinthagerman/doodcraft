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
  `);
  return db;
}
