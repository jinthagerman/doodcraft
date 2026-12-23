import { startApp } from "./app.ts";
import { databasePath, loadConfig } from "./config.ts";
import { openDb } from "./db.ts";

try {
  const app = await startApp(openDb(databasePath()), loadConfig(), Number(process.env.PORT) || 8080);
  console.log(`Doodcraft is on port ${app.port}`);
  if (!app.auth.users().length) console.log('Nobody can sign in yet. Add people with "npm run user -- <name> <kid|parent>".');
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
