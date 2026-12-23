/** npm run user -- <name> <kid|parent>: add someone, or change their PIN. */
import { createInterface } from "node:readline/promises";
import { Auth } from "./auth.ts";
import { databasePath } from "./config.ts";
import { openDb } from "./db.ts";

const [name, role] = process.argv.slice(2);
if (!name || (role !== "kid" && role !== "parent")) {
  console.error("Usage: npm run user -- <name> <kid|parent>");
  process.exit(1);
}
const input = createInterface({ input: process.stdin, output: process.stdout });
const pin = (await input.question(`PIN for ${name} (4 to 8 digits): `)).trim();
input.close();
try {
  new Auth(openDb(databasePath())).saveUser(name, role, pin);
  console.log(`Saved ${name}.`);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
