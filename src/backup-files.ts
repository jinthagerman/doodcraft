/**
 * Gives doodcraft the backups in the folder all game hosts share, so a world can move even if the host that made its backup
 * is off. Runs in its own container, because only root may read them. It can't be reached from outside the project.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const FILE = new RegExp(`^/(${UUID}/${UUID}\\.tar\\.gz)$`);

export const makeBackupFiles = (folder: string) =>
  createServer(async (req, res) => {
    const file = FILE.exec(req.url ?? "")?.[1];
    const path = file && req.method === "GET" ? join(folder, file) : undefined;
    const info = path ? await stat(path).catch(() => undefined) : undefined;
    if (!path || !info?.isFile()) return void res.writeHead(404).end();
    res.writeHead(200, { "Content-Length": info.size });
    await pipeline(createReadStream(path), res).catch((e) => console.error(`sending ${file}:`, e.message));
  });

if (import.meta.main ?? process.argv[1]?.endsWith("backup-files.ts")) {
  makeBackupFiles(process.env.BACKUPS || "/backups/worlds").listen(8070);
  console.log("Giving out backups on port 8070");
}
