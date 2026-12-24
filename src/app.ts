import type { AddressInfo } from "node:net";
import { Auth } from "./auth.ts";
import { Backups } from "./backups.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { Pelican } from "./pelican.ts";
import { Friends } from "./friends.ts";
import { Players } from "./players.ts";
import { makeServer } from "./server.ts";
import { Worlds } from "./worlds.ts";

/** Put the parts together and listen. Used by the real service, the demo and the tests. */
export async function startApp(db: Db, config: Config, port: number, host?: string, players = new Players(), pollMs?: number, flushMs?: number) {
  const auth = new Auth(db);
  const pelican = new Pelican(config);
  const worlds = new Worlds(db, pelican, config);
  const backups = new Backups(db, pelican, worlds, undefined, pollMs, flushMs);
  const friends = new Friends(db, players, () => void worlds.updateGuests());
  const server = makeServer(auth, worlds, friends, backups, players, config.proxy?.token);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  // New worlds have to be finished even if nobody keeps the page open.
  const timer = setInterval(() => {
    if (worlds.hasPending()) void worlds.refresh();
  }, 5_000);
  const idleTimer = setInterval(() => void worlds.sleepIdle().then(() => worlds.updateGuests()).then(() => backups.run()), 60_000);
  return {
    auth,
    worlds,
    backups,
    port: (server.address() as AddressInfo).port,
    close() {
      clearInterval(timer);
      clearInterval(idleTimer);
      server.close();
      server.closeAllConnections();
    },
  };
}
