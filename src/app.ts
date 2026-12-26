import type { AddressInfo } from "node:net";
import { Auth } from "./auth.ts";
import { Backups } from "./backups.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { Deck } from "./deck.ts";
import { Hosts } from "./hosts.ts";
import { Mods } from "./mods.ts";
import { Moves } from "./moves.ts";
import { Pelican } from "./pelican.ts";
import { Friends } from "./friends.ts";
import { Players } from "./players.ts";
import { makeServer } from "./server.ts";
import { Transfers } from "./transfers.ts";
import { Worlds } from "./worlds.ts";

/** Put the parts together and listen. Used by the real service, the demo and the tests. */
export async function startApp(db: Db, config: Config, port: number, host?: string, players = new Players(), pollMs?: number, flushMs?: number, mods = new Mods()) {
  const auth = new Auth(db);
  const pelican = new Pelican(config);
  const hosts = new Hosts(config);
  const worlds = new Worlds(db, pelican, hosts, config);
  const backups = new Backups(db, pelican, worlds, undefined, pollMs, flushMs);
  const moves = new Moves(db, pelican, worlds, backups, hosts, config, undefined, pollMs);
  const friends = new Friends(db, players, () => void worlds.updateGuests());
  const transfers = new Transfers(db, pelican, worlds, friends, players, mods, config, undefined, pollMs);
  const deck = new Deck(auth, worlds, friends, players, transfers, config);
  const server = makeServer(auth, worlds, friends, backups, players, deck, transfers, moves, config.proxy?.token);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  void moves.tick(); // goes on with what was under way
  // New worlds have to be finished even if nobody keeps the page open.
  const timer = setInterval(() => {
    if (worlds.hasPending()) void worlds.refresh();
  }, 5_000);
  const idleTimer = setInterval(() => void worlds.sleepIdle().then(() => worlds.updateGuests()).then(() => transfers.tidy()).then(() => moves.tick()).then(() => backups.run()), 60_000);
  return {
    auth,
    worlds,
    backups,
    transfers,
    moves,
    hosts,
    deck,
    port: (server.address() as AddressInfo).port,
    close() {
      clearInterval(timer);
      clearInterval(idleTimer);
      server.close();
      server.closeAllConnections();
    },
  };
}
