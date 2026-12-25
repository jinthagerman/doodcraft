/** npm run demo: the whole app against a pretend Pelican. Nothing is saved, and no Minecraft runs. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { startFakePelican } from "./fake-pelican.ts";

const fake = await startFakePelican({ appKey: "app", clientKey: "client" });
const config = loadConfig({
  PELICAN_URL: fake.url, PELICAN_APP_KEY: "app", PELICAN_CLIENT_KEY: "client", PELICAN_OWNER_ID: "1",
  ACCEPT_MINECRAFT_EULA: "true", TRANSFER_FOLDER: mkdtempSync(join(tmpdir(), "doodcraft-demo-")),
  DOODCRAFT_URL: `http://127.0.0.1:${Number(process.env.PORT) || 8080}`,
});
const app = await startApp(openDb(":memory:"), config, Number(process.env.PORT) || 8080, "127.0.0.1");
app.auth.saveUser("Alex", "kid", "1111");
app.auth.saveUser("Steve", "kid", "2222");
app.auth.saveUser("Parent", "parent", "9999");
console.log(`Demo: http://localhost:${app.port}
Alex 1111, Steve 2222, Parent 9999. Worlds are pretend and vanish when you stop this.`);
