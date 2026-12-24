/** Copies doodcraft's and Pelican's databases every night, and once at the start. Runs in its own container. */
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const KEEP = 14;

/** Copy everything to copies/<date>, replacing an earlier copy from the same day only once the new one is complete. */
export function copyDatabases(live: string, copies: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const name = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const unfinished = join(copies, "unfinished");
  rmSync(unfinished, { recursive: true, force: true });
  // Laid out like data/, so putting a copy back means copying these folders over it.
  for (const file of ["doodcraft/doodcraft.db", "pelican/database/database.sqlite"]) {
    if (!existsSync(join(live, file))) throw new Error(`${file} is not there`);
    const to = join(unfinished, file);
    mkdirSync(join(to, ".."), { recursive: true });
    const db = new DatabaseSync(join(live, file));
    try {
      db.exec("PRAGMA busy_timeout = 10000");
      db.prepare("VACUUM INTO ?").run(to);
    } finally {
      db.close();
    }
    const copy = new DatabaseSync(to, { readOnly: true });
    const { integrity_check: verdict } = copy.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    copy.close();
    if (verdict !== "ok") throw new Error(`the copy of ${file} is damaged: ${verdict}`);
  }
  // Pelican's database can't be read without the key in here.
  copyFileSync(join(live, "pelican/.env"), join(unfinished, "pelican/.env"));
  mkdirSync(join(unfinished, "config"));
  for (const file of ["doodcraft.env", "pelican-login.txt"]) {
    if (existsSync(join(live, "config", file))) copyFileSync(join(live, "config", file), join(unfinished, "config", file));
  }
  rmSync(join(copies, name), { recursive: true, force: true });
  renameSync(unfinished, join(copies, name));
  const old = readdirSync(copies).filter((d) => /^\d{4}-\d\d-\d\d$/.test(d)).sort().slice(0, -KEEP);
  for (const d of old) rmSync(join(copies, d), { recursive: true });
  return name;
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  await sleep(30_000); // let the panel and doodcraft make theirs first
  for (;;) {
    let wait: number;
    try {
      console.log(`copied to ${copyDatabases("/live", "/copies")}`);
      const next = new Date();
      next.setHours(24 + 4, 0, 0, 0);
      wait = next.getTime() - Date.now();
    } catch (e) {
      console.error("could not copy the databases:", (e as Error).message);
      wait = 3600_000;
    }
    await sleep(wait);
  }
}
