/** The routes under /api/deck/, for Prism Deck. docs/deck-api.md is the contract; change it first. */
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import type { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import type { User, World } from "./db.ts";
import { UserError } from "./errors.ts";
import type { Friends } from "./friends.ts";
import type { Signal } from "./pelican.ts";
import type { Players } from "./players.ts";
import type { Transfers } from "./transfers.ts";
import { forPlayers, isPlain, needsOf, type Worlds } from "./worlds.ts";

const PLAN_CHARS = 300_000;

export type ReadBody = (req: IncomingMessage, most?: number) => Promise<Record<string, unknown>>;
/** A file to send instead of JSON. */
export interface FileReply {
  file: string;
  bytes?: number;
}

export class Deck {
  private auth: Auth;
  private worlds: Worlds;
  private friends: Friends;
  private players: Players;
  private transfers: Transfers;
  private config: Config;
  /** How long nothing may arrive during an upload. */
  quietMs = 120_000;

  constructor(auth: Auth, worlds: Worlds, friends: Friends, players: Players, transfers: Transfers, config: Config) {
    this.auth = auth;
    this.worlds = worlds;
    this.friends = friends;
    this.players = players;
    this.transfers = transfers;
    this.config = config;
  }

  private async world(user: User, world: World) {
    const { id, name, owner, status, address, actions } = this.worlds.view(world, user);
    const needs = needsOf(world);
    return {
      id, name, owner, mine: world.owner_id === user.id, status, address, oldAddresses: this.worlds.oldAddresses(world), actions,
      minecraft: await this.worlds.minecraft(world),
      loader: needs && !isPlain(needs) ? needs.loader : null,
      canExport: this.transfers.canExport(user, world),
    };
  }

  private async instance(world: World) {
    const needs = needsOf(world);
    const minecraft = await this.worlds.minecraft(world);
    if (!needs || isPlain(needs)) return { minecraft, loader: null, loaderVersion: null, pack: null, mods: [] };
    const { loader, loaderVersion = null, title, version, url = null, sha512 = null } = needs;
    return { minecraft, loader, loaderVersion, pack: title === null ? null : { title, version, url, sha512 }, mods: forPlayers(needs) };
  }

  async handle(req: IncomingMessage, path: string, readBody: ReadBody): Promise<unknown | FileReply> {
    const route = `${req.method} ${path.slice("/api/deck".length)}`;
    if (route === "GET ") {
      return { doodcraft: true, api: 1, people: this.auth.users().map(({ id, name }) => ({ id, name })), canImport: this.transfers.canImport };
    }
    if (route === "POST /pair") {
      const body = await readBody(req);
      return this.auth.pair(Number(body.user), String(body.pin ?? ""), String(body.device ?? "").slice(0, 60));
    }
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    const user = token && this.auth.device(token);
    if (!user) throw new UserError("Pair this device with Doodcraft again.", 401);

    const upload = /^PUT \/imports\/([0-9a-f-]+)\/world$/.exec(route);
    if (upload) return this.receive(req, user, upload[1]!);
    const body = req.method === "GET" ? {} : await readBody(req, PLAN_CHARS);

    switch (route) {
      case "POST /unpair":
        this.auth.unpair(token);
        return {};
      case "GET /me":
        return {
          ...user,
          account: this.friends.account(user),
          friends: this.friends.of(user),
          worlds: { mine: this.worlds.countOf(user), most: user.role === "parent" ? null : this.config.maxWorldsPerKid },
        };
      case "POST /account": {
        const { name, uuid } = await this.players.find(String(body.name ?? ""));
        await this.friends.setAccount(user, name, uuid);
        return { uuid, name };
      }
      case "GET /worlds":
        await this.worlds.list(user);
        return { reachable: this.worlds.reachable, worlds: await Promise.all(this.worlds.all().map((w) => this.world(user, w))) };
      case "GET /imports":
        return this.transfers.list(user);
      case "POST /imports":
        return this.transfers.plan(user, body);
    }

    const one = /^(GET|POST) \/worlds\/(\d+)(?:\/(\w+))?$/.exec(route);
    if (one) {
      const id = Number(one[2]);
      const what = `${one[1]} ${one[3] ?? ""}`;
      if (what === "GET ") {
        await this.worlds.list(user);
        return this.world(user, this.worlds.get(id));
      }
      if (what === "GET instance") return this.instance(this.worlds.get(id));
      if (what === "POST exports") return this.transfers.startExport(user, id);
      if (["POST start", "POST stop", "POST restart"].includes(what)) {
        await this.worlds.power(user, id, one[3] as Signal);
        return this.world(user, this.worlds.get(id));
      }
    }
    const transfer = /^(GET|POST) \/(imports|exports)\/([0-9a-f-]+)(?:\/(\w+))?$/.exec(route);
    if (transfer) {
      const id = transfer[3]!;
      switch (`${transfer[1]} ${transfer[2]} ${transfer[4] ?? ""}`) {
        case "GET imports ":
          return this.transfers.show(user, id);
        case "POST imports cancel":
          this.transfers.cancel(user, id);
          return {};
        case "GET exports ":
          return this.transfers.showExport(user, id);
        case "GET exports file":
          return this.transfers.exported(user, id);
      }
    }
    throw new UserError("Not found.", 404);
  }

  private async receive(req: IncomingMessage, user: User, id: string) {
    const { socket } = req; // req lets go of it once it is closed
    const body = new PassThrough();
    // Whatever comes after a refusal is still read, or the Deck would see a broken connection and not the reason.
    req.on("data", (chunk) => {
      if (!body.destroyed && !body.write(chunk)) req.pause();
    });
    body.on("drain", () => req.resume()).on("close", () => req.resume()).on("error", () => {});
    req.on("end", () => body.end());
    // The connection may take hours, but not without anything arriving.
    const quiet = () => socket.destroy();
    socket.setTimeout(this.quietMs, quiet);
    req.on("error", () => {}).on("close", () => {
      if (!req.complete) body.destroy(new Error("the connection was closed"));
      socket.off("timeout", quiet);
      socket.setTimeout(0);
    });
    try {
      return await this.transfers.receive(user, id, body);
    } finally {
      body.destroy();
    }
  }
}
