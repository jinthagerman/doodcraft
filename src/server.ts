import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type Auth, SESSION_SECONDS } from "./auth.ts";
import type { User } from "./db.ts";
import type { Deck, FileReply } from "./deck.ts";
import { UserError } from "./errors.ts";
import type { Backups } from "./backups.ts";
import type { Friends } from "./friends.ts";
import type { Moves } from "./moves.ts";
import type { Signal } from "./pelican.ts";
import { isUuid, type Players } from "./players.ts";
import { templates } from "./templates.ts";
import type { Transfers } from "./transfers.ts";
import type { Worlds } from "./worlds.ts";

const FILES: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};
const COOKIE = "doodcraft";
const LONGEST_UPLOAD_MS = 6 * 3600_000;

function sessionToken(req: IncomingMessage) {
  const pair = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  return pair?.slice(COOKIE.length + 1);
}

async function readBody(req: IncomingMessage, most = 10_000): Promise<Record<string, unknown>> {
  // Other websites cannot send this type without permission, so they cannot act for a signed-in kid.
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new UserError("Expected JSON.", 415);
  let text = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    // The rest is still read, so that the answer gets through.
    if (text.length <= most) text += chunk;
  }
  if (text.length > most) throw new UserError("That's too much data.", 413);
  try {
    const body = JSON.parse(text || "{}");
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {}
  throw new UserError("Expected JSON.");
}

const digest = (text: string) => createHash("sha256").update(text).digest();

const isFile = (data: unknown): data is FileReply => typeof (data as FileReply | null)?.file === "string";

const isStream = (data: unknown): data is { stream: ReadableStream<Uint8Array> } => (data as { stream?: unknown } | null)?.stream instanceof ReadableStream;

const done = async (task: unknown) => {
  await task;
  return {};
};

export function makeServer(auth: Auth, worlds: Worlds, friends: Friends, backups: Backups, players: Players, deck: Deck, transfers: Transfers, moves: Moves, proxyToken?: string) {
  const setCookie = (res: ServerResponse, token: string, seconds: number) =>
    res.setHeader("Set-Cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${seconds}`);

  async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<unknown> {
    const route = `${req.method} ${path}`;
    if (route === "POST /api/proxy/join" && proxyToken) {
      if (!timingSafeEqual(digest(req.headers.authorization ?? ""), digest(`Bearer ${proxyToken}`))) {
        throw new UserError("Wrong proxy token.", 401);
      }
      const { host, uuid, name } = await readBody(req);
      return worlds.join(String(host ?? ""), String(uuid ?? ""), String(name ?? ""));
    }
    if (path === "/api/deck" || path.startsWith("/api/deck/")) return deck.handle(req, path, readBody);
    // The game host fetches worlds that are moved here. The address itself is the secret.
    const transfer = /^GET \/api\/transfers\/([0-9a-f]{64})\/(pack|world|backup)$/.exec(route);
    if (transfer?.[2] === "backup") return moves.fetch(transfer[1]!);
    if (transfer) return transfers.fetch(transfer[1]!, transfer[2]!);
    const body = req.method === "GET" ? {} : await readBody(req);

    if (route === "GET /api/people") return auth.users().map(({ id, name }) => ({ id, name }));
    if (route === "POST /api/login") {
      setCookie(res, auth.login(Number(body.user), String(body.pin ?? "")), SESSION_SECONDS);
      return {};
    }
    if (route === "POST /api/logout") {
      auth.logout(sessionToken(req));
      setCookie(res, "", 0);
      return {};
    }

    const user: User | undefined = auth.session(sessionToken(req));
    if (!user) throw new UserError("Sign in first.", 401);
    if (route === "GET /api/me") {
      return { ...user, account: friends.account(user), templates: templates.map(({ id, title, blurb }) => ({ id, title, blurb })) };
    }
    if (route === "GET /api/worlds") {
      const list = await worlds.list(user);
      return { worlds: list, reachable: worlds.reachable, waiting: friends.waiting(user) };
    }
    if (route === "POST /api/worlds") return worlds.create(user, String(body.name ?? ""), String(body.template ?? ""));

    const match = /^\/api\/worlds\/(\d+)(?:\/(start|stop|restart))?$/.exec(path);
    if (match && req.method === "POST" && match[2]) return worlds.power(user, Number(match[1]), match[2] as Signal);
    if (match && req.method === "DELETE" && !match[2]) {
      await worlds.remove(user, Number(match[1]));
      return {};
    }

    const change = /^POST \/api\/worlds\/(\d+)\/(name|delete)$/.exec(route);
    if (change?.[2] === "name") return worlds.rename(user, Number(change[1]), String(body.name ?? ""));
    if (change) return done(worlds.delete(user, Number(change[1]), String(body.name ?? "")));

    const rescue = /^POST \/api\/worlds\/(\d+)\/rescue$/.exec(route);
    if (rescue) return moves.rescue(user, Number(rescue[1]));

    const copies = /^(GET|POST) \/api\/worlds\/(\d+)\/backups(?:\/([0-9a-f-]+))?$/.exec(route);
    if (copies?.[1] === "GET" && !copies[3]) return backups.list(user, Number(copies[2]));
    if (copies?.[1] === "POST" && copies[3]) return done(backups.restore(user, Number(copies[2]), copies[3]));

    const text = (key: string) => String(body[key] ?? "");
    const skin = /^GET \/api\/skins\/([0-9a-f-]+)$/.exec(route)?.[1];
    if (skin && isUuid(skin)) {
      const png = await players.skin(skin);
      if (png) return png;
    }
    if (route === "GET /api/friends") return friends.overview(user);
    if (route === "POST /api/players") return friends.find(text("name"));
    if (route === "POST /api/account") return done(friends.setAccount(user, text("name"), text("uuid")));
    if (route === "POST /api/friends") return done(friends.add(user, text("name"), text("uuid"), body.worlds));
    const account = /^DELETE \/api\/account\/(\d+)$/.exec(route);
    if (account) return done(friends.removeAccount(user, Number(account[1])));
    const friend = /^(POST|DELETE) \/api\/friends\/(\d+)$/.exec(route);
    if (friend) {
      const id = Number(friend[2]);
      return done(friend[1] === "POST" ? friends.change(user, id, body.worlds) : friends.remove(user, id));
    }
    const knock = /^POST \/api\/knocks\/(\d+)\/([0-9a-f-]+)\/(ask|allow|dismiss)$/.exec(route);
    if (knock) return done(friends[knock[3] as "ask" | "allow" | "dismiss"](user, Number(knock[1]), knock[2]!));
    throw new UserError("Not found.", 404);
  }

  const server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (path.startsWith("/api/")) {
        const data = await api(req, res, path);
        if (Buffer.isBuffer(data)) {
          res.setHeader("Cache-Control", "private, max-age=3600");
          res.setHeader("Content-Type", "image/png");
          res.end(data);
          return;
        }
        res.setHeader("Cache-Control", "no-store");
        if (isStream(data)) {
          res.setHeader("Content-Type", "application/gzip");
          await pipeline(Readable.from(data.stream), res).catch((e) => console.error("sending a backup:", e.message));
          return;
        }
        if (isFile(data)) {
          res.setHeader("Content-Type", "application/gzip");
          res.setHeader("Content-Length", data.bytes ?? (await stat(data.file)).size);
          // If this breaks off, the connection does too, and the other side sees that bytes are missing.
          await pipeline(createReadStream(data.file), res).catch((e) => console.error("sending a world:", e.message));
          return;
        }
        res.setHeader("Content-Type", "application/json");
        // Text is JSON already.
        res.end(typeof data === "string" ? data : JSON.stringify(data));
        return;
      }
      const file = FILES[path];
      if (!file || req.method !== "GET") throw new UserError("Not found.", 404);
      const content = await readFile(new URL(`../public/${file[0]}`, import.meta.url));
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Content-Type", file[1]);
      res.end(content);
    } catch (e) {
      if (!(e instanceof UserError)) console.error(req.method, path, e);
      res.statusCode = e instanceof UserError ? e.status : 500;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: e instanceof UserError ? e.message : "Something went wrong. Try again." }));
    }
  });
  // Node's own 5 minutes are too few for a big world over Wi-Fi.
  server.requestTimeout = LONGEST_UPLOAD_MS;
  return server;
}
