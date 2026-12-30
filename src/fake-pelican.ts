/**
 * A stand-in for a Pelican panel, for the demo and the tests. It speaks the same HTTP API as Pelican 1.x for the
 * routes doodcraft uses, but runs no Minecraft: servers only pretend to install and start.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "./pelican.ts";

interface FakeServer {
  id: number;
  uuid: string;
  external_id: string | null;
  name: string;
  status: string | null;
  node: number;
  user: number;
  startup: string;
  egg: number;
  port: number;
  state: string;
  files: Map<string, string>;
  commands: string[];
  environment: Record<string, string>;
  timer?: NodeJS.Timeout;
  /** The archive with its world, for one that was moved here. */
  world?: Buffer;
  limits: Server["limits"];
  backupLimit: number;
  backups: FakeBackup[];
  activity: { id: string; event: string; timestamp: string }[];
}

interface FakeBackup {
  uuid: string;
  name: string;
  is_successful: boolean;
  is_locked: boolean;
  bytes: number;
  created_at: string;
  completed_at: string | null;
  files: Map<string, string>;
}

export interface FakeOptions {
  appKey: string;
  clientKey: string;
  installMs?: number;
  startMs?: number;
  stopMs?: number;
  backupMs?: number;
  /** Each has the ports 25570 to 25599. */
  nodes?: number;
}

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function startFakePelican(options: FakeOptions) {
  const { installMs = 6_000, startMs = 5_000, stopMs = 2_000, backupMs = 1_500, nodes = 1 } = options;
  const servers = new Map<number, FakeServer>();
  let nextId = 1;
  /** Tests set this to break things: called before each request. */
  const fake = { url: "", servers, beforeReply: undefined as ((route: string) => void | "drop" | "drop-after") | undefined, spoil: undefined as "backup" | "restore" | "install" | undefined, close,
    /** Hosts that are off. */
    off: new Set<number>() };

  const allocation = (s: FakeServer) => ({ id: s.node * 100_000 + s.port, ip: "127.0.0.1", alias: null, port: s.port, notes: null, assigned: true });
  const describe = (s: FakeServer, include: boolean) => ({
    object: "server",
    attributes: {
      id: s.id, uuid: s.uuid, identifier: s.uuid.slice(0, 8), external_id: s.external_id, name: s.name,
      status: s.status, node: s.node, user: s.user, description: null, egg: s.egg, allocation: allocation(s).id,
      container: { startup_command: s.startup, image: "java", environment: s.environment }, limits: s.limits, feature_limits: { databases: 0, allocations: 0, backups: s.backupLimit },
      ...(include && {
        relationships: { allocations: { object: "list", data: [{ object: "allocation", attributes: allocation(s) }] } },
      }),
    },
  });

  function later(server: FakeServer, ms: number, change: () => void) {
    clearTimeout(server.timer);
    server.timer = setTimeout(change, ms);
  }

  function create(body: any) {
    const missing = ["name", "user", "egg", "environment", "limits", "feature_limits"].filter((k) => body[k] === undefined);
    for (const key of ["memory", "swap", "disk", "io", "cpu"]) {
      if (typeof body.limits?.[key] !== "number") missing.push(`limits.${key}`);
    }
    for (const key of ["databases", "backups"]) if (body.feature_limits?.[key] === undefined) missing.push(`feature_limits.${key}`);
    if (!body.allocation) for (const key of ["tags", "dedicated_ip", "port_range"]) if (body.deploy?.[key] === undefined) missing.push(`deploy.${key}`);
    const needed = [["USER_AGENT"], ["PACK_URL", "PACK_SHA512"], ["MOVE_URL", "MOVE_CHECKSUM", "MOVE_ID"]][body.egg - 1] ?? [];
    for (const key of needed) if (!body.environment?.[key]) missing.push(`environment.${key}`);
    if (missing.length) throw new Refusal(422, `Required: ${missing.join(", ")}`);
    if (![1, 2, 3].includes(body.egg)) throw new Refusal(422, "The selected egg is invalid.");
    const all = [...servers.values()];
    if (all.some((s) => s.external_id === body.external_id)) throw new Refusal(422, "The external id has already been taken.");
    const [from, to] = String(body.deploy?.port_range[0] ?? "1-65535").split("-").map(Number) as [number, number];
    const node = body.allocation ? Math.floor(body.allocation.default / 100_000) : 1;
    let port = body.allocation ? body.allocation.default % 100_000 : from;
    const taken = () => all.some((s) => s.node === node && s.port === port);
    if (body.allocation && taken()) throw new Refusal(422, "The selected allocation is invalid.");
    if (fake.off.has(node)) throw new Refusal(500, "The daemon is off.");
    while (taken()) port++;
    if (port > (to ?? from)) throw new Refusal(400, "No allocations satisfying the requirements were found.");
    const server: FakeServer = {
      id: nextId++, uuid: randomUUID(), external_id: body.external_id ?? null, name: body.name, status: "installing",
      node, user: body.user, startup: body.startup, egg: body.egg, port, state: "offline", files: new Map(), commands: [], environment: body.environment, limits: { threads: null, ...body.limits }, backupLimit: body.feature_limits.backups, backups: [], activity: [],
    };
    servers.set(server.id, server);
    install(server);
    return server;
  }

  /** The files of a backup, as the archive that Wings would give out. */
  const pack = (backup: FakeBackup) => JSON.stringify([...backup.files]);
  const checksum = (backup: FakeBackup) => `sha1:${createHash("sha1").update(pack(backup)).digest("hex")}`;

  function install(server: FakeServer) {
    server.status = "installing";
    const body = { egg: server.egg, environment: server.environment };
    later(server, installMs, async () => {
      if (body.egg === 3) {
        const { MOVE_URL, MOVE_CHECKSUM, MOVE_ID } = body.environment as Record<string, string>;
        const reply = await fetch(MOVE_URL!).catch(() => undefined);
        const text = (await reply?.text()) ?? "";
        const whole = reply?.ok && `sha1:${createHash("sha1").update(text).digest("hex")}` === MOVE_CHECKSUM;
        if (whole && fake.spoil !== "install") server.files = new Map([...JSON.parse(text), [".doodcraft-moved", `${MOVE_ID}\n`]]);
        return void (server.status = null);
      }
      if (body.environment.WORLD_URL) {
        // As the real installer does: fetch both, and check them.
        const get = async (what: string) => {
          const reply = await fetch(body.environment[`${what}_URL`]!);
          const data = Buffer.from(await reply.arrayBuffer());
          return createHash("sha512").update(data).digest("hex") === body.environment[`${what}_SHA512`] ? data : undefined;
        };
        const [pack, world] = await Promise.all([get("PACK"), get("WORLD")]).catch(() => []);
        if (!pack || !world) return void (server.status = "install_failed");
        for (const { path } of JSON.parse(pack.toString()).files) server.files.set(path, "");
        server.files.set("world/level.dat", "");
        server.files.set("launch_args.txt", "-jar x");
        server.files.set("server.properties", "server-port=25565\n");
        server.world = world;
        return void (server.status = null);
      }
      server.status = null;
      if (body.egg === 2) {
        server.files.set("mods/Pack.jar", "");
        if (fake.spoil !== "install") server.files.set("launch_args.txt", "-jar x");
        for (const mod of body.environment.EXTRA_MODS!.split(" ").filter((s: string) => s.startsWith("https:"))) server.files.set(`mods/${mod.split("/").pop()}`, "");
        return;
      }
      server.files.set("versions/26.4.1/paper-26.4.1.jar", "");
      server.files.set("server.properties", "#Minecraft server properties\ngamemode=survival\nserver-port=25565\nmotd=A Minecraft Server\n");
    });
  }

  function power(server: FakeServer, signal: string) {
    const start = () => {
      server.state = "starting";
      // Without the EULA, Minecraft writes eula.txt and quits.
      const accepted = server.files.get("eula.txt")?.includes("eula=true");
      later(server, startMs, () => (server.state = accepted ? "running" : "offline"));
    };
    if (signal === "start") {
      if (server.state === "offline") start();
    } else if (signal === "stop" || signal === "restart") {
      server.state = "stopping";
      later(server, stopMs, signal === "stop" ? () => (server.state = "offline") : start);
    } else throw new Refusal(422, "The selected signal is invalid.");
  }

  function list(server: FakeServer, directory: string) {
    const inside = [...server.files.keys()].map((f) => `/${f}`).filter((f) => f.startsWith(directory));
    const names = new Set(inside.map((f) => f.slice(directory.length).split("/")[0]!));
    return [...names].map((name) => ({ object: "file_object", attributes: { name } }));
  }

  function backUp(server: FakeServer, name: string) {
    if (server.backups.filter((b) => b.is_successful || !b.completed_at).length >= server.backupLimit) throw new Refusal(400, "Too many backups.");
    const backup: FakeBackup = {
      uuid: randomUUID(), name, is_successful: false, is_locked: false, bytes: 0, created_at: new Date().toISOString(),
      completed_at: null, files: new Map(server.files),
    };
    server.backups.push(backup);
    setTimeout(() => {
      backup.is_successful = fake.spoil !== "backup";
      backup.bytes = backup.is_successful ? 60_000_000 : 0;
      backup.completed_at = new Date().toISOString();
    }, backupMs).unref();
    return backup;
  }

  function restore(server: FakeServer, backup: FakeBackup) {
    server.status = "restoring_backup";
    server.files.clear();
    setTimeout(() => {
      const worked = fake.spoil !== "restore";
      if (worked) server.files = new Map(backup.files);
      note(server, { event: `server:backup.restore-${worked ? "complete" : "failed"}` });
      server.status = null;
    }, backupMs).unref();
  }

  const note = (server: FakeServer, { event }: { event: string }) => server.activity.unshift({ id: randomUUID(), event, timestamp: new Date().toISOString() });

  const showBackup = ({ files, ...attributes }: FakeBackup) => ({ object: "backup", attributes: { ...attributes, checksum: checksum({ files, ...attributes }) } });

  function handle(method: string, url: URL, auth: string | undefined, text: string): unknown {
    const route = `${method} ${url.pathname}`;
    if (route === "GET /download/file") {
      const [, id, file] = /^(\d+)-(.+)$/.exec(url.searchParams.get("token") ?? "") ?? [];
      const server = servers.get(Number(id));
      // A world that was moved here comes back as it was sent.
      return server?.world ?? server?.files.get(file!);
    }
    const wings = /^GET \/wings\/(\d+)\//.exec(route);
    if (wings) throw new Refusal(401, "The required authorization heads were not present in the request.");
    if (route === "GET /download/backup") {
      for (const s of servers.values()) for (const b of s.backups) if (b.uuid === url.searchParams.get("token")) return pack(b);
    }
    const isApp = url.pathname.startsWith("/api/application/");
    if (auth !== `Bearer ${isApp ? options.appKey : options.clientKey}`) throw new Refusal(401, "Unauthenticated.");
    const include = url.searchParams.get("include") === "allocations";

    if (route === "GET /api/application/eggs") return { object: "list", data: ["Paper", "Doodcraft Modpack", "Doodcraft Moved World"].map((name, i) => ({ object: "egg", attributes: { id: i + 1, name } })) };
    if (route === "POST /api/application/servers") return describe(create(JSON.parse(text)), include);
    if (route === "GET /api/application/servers") {
      const size = Number(url.searchParams.get("per_page") ?? 50);
      const page = Number(url.searchParams.get("page") ?? 1);
      const all = [...servers.values()];
      return {
        object: "list",
        data: all.slice((page - 1) * size, page * size).map((s) => describe(s, include)),
        meta: { pagination: { total_pages: Math.max(1, Math.ceil(all.length / size)) } },
      };
    }
    const external = /^GET \/api\/application\/servers\/external\/(.+)$/.exec(route);
    if (external) {
      const found = [...servers.values()].find((s) => s.external_id === decodeURIComponent(external[1]!));
      if (found) return describe(found, include);
    }
    const ports = /^GET \/api\/application\/nodes\/(\d+)\/allocations$/.exec(route);
    if (ports && Number(ports[1]) <= nodes) {
      const node = Number(ports[1]);
      const data = Array.from({ length: 30 }, (_, i) => 25570 + i).map((port) => ({
        object: "allocation", attributes: { id: node * 100_000 + port, port, assigned: [...servers.values()].some((s) => s.node === node && s.port === port) },
      }));
      return { object: "list", data, meta: { pagination: { total_pages: 1 } } };
    }
    const one = /^(GET|PATCH|POST|DELETE) \/api\/application\/servers\/(\d+)(\/build|\/startup|\/details|\/reinstall)?$/.exec(route);
    const chosen = one && servers.get(Number(one[2]));
    if (chosen) {
      if (one[1] === "DELETE") {
        if (fake.off.has(chosen.node)) throw new Refusal(500, "The daemon is off.");
        clearTimeout(chosen.timer);
        servers.delete(chosen.id);
        return undefined;
      }
      if (one[3] === "/details") chosen.name = JSON.parse(text).name;
      if (one[3] === "/startup") {
        const { egg, startup, environment } = JSON.parse(text);
        Object.assign(chosen, { egg, startup, environment });
      }
      if (one[3] === "/reinstall") {
        if (fake.off.has(chosen.node)) throw new Refusal(500, "The daemon is off.");
        chosen.state = "offline";
        install(chosen);
      }
      if (one[1] === "PATCH" && one[3] === "/build") {
        const { feature_limits, limits } = JSON.parse(text);
        chosen.backupLimit = feature_limits.backups;
        if (limits) chosen.limits = limits;
      }
      return describe(chosen, include);
    }
    const client = /^(GET|POST|DELETE) \/api\/client\/servers\/([0-9a-f-]+)\/(.+)$/.exec(route);
    const server = client && [...servers.values()].find((s) => s.uuid === client[2]);
    if (server) {
      if (client[3] === "activity") return { object: "list", data: server.activity.filter((a) => a.event.startsWith(url.searchParams.get("filter[event]") ?? "")).map((attributes) => ({ object: "activity_log", attributes })) };
      if (server.status !== null) throw new Refusal(409, "This server has not yet completed its installation process.");
      const file = url.searchParams.get("file") ?? "";
      const [, id, action] = /^backups\/([0-9a-f-]+)(\/restore|\/download)?$/.exec(client[3]!) ?? [];
      const backup = server.backups.find((b) => b.uuid === id);
      const off = fake.off.has(server.node);
      if (off && client[3] === "resources") return { object: "stats", attributes: { current_state: "missing" } };
      if (off && !(method === "GET" && client[3]!.startsWith("backups"))) throw new Refusal(500, "The daemon is off.");
      if (backup) {
        if (action === "/download") {
          if (off) throw new Refusal(500, "The daemon is off.");
          return { object: "signed_url", attributes: { url: `${fake.url}/download/backup?token=${backup.uuid}` } };
        }
        if (method === "DELETE") return void server.backups.splice(server.backups.indexOf(backup), 1);
        return action ? restore(server, backup) : showBackup(backup);
      }
      switch (`${method} ${client[3]}`) {
        case "GET resources":
          return { object: "stats", attributes: { current_state: server.state, is_suspended: false, resources: {} } };
        case "POST power":
          return power(server, JSON.parse(text).signal);
        case "POST command":
          if (server.state !== "running") throw new Refusal(502, "Server must be online in order to send commands.");
          server.commands.push(JSON.parse(text).command);
          return undefined;
        case "GET backups":
          return { object: "list", data: server.backups.map(showBackup) };
        case "POST backups":
          return showBackup(backUp(server, JSON.parse(text).name));
        case "GET files/list":
          return { object: "list", data: list(server, url.searchParams.get("directory") ?? "/") };
        case "GET files/contents":
          if (!server.files.has(file)) throw new Refusal(500, "An unexpected error was encountered.");
          return server.files.get(file);
        case "POST files/compress": {
          const { files, name, extension } = JSON.parse(text);
          server.files.set(`${name}.${extension}`, `pretend archive of ${files}`);
          return { object: "file_object", attributes: { name: `${name}.${extension}` } };
        }
        case "POST files/delete":
          for (const name of JSON.parse(text).files) server.files.delete(name);
          return undefined;
        case "GET files/download":
          return { object: "signed_url", attributes: { url: `${fake.url}/download/file?token=${server.id}-${file}` } };
        case "POST files/write":
          server.files.set(file, text);
          note(server, { event: "server:file.write" });
          return undefined;
      }
    }
    throw new Refusal(404, "The requested resource could not be found.");
  }

  const http = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req.setEncoding("utf8")) text += chunk;
    const url = new URL(req.url!, "http://fake");
    try {
      const sabotage = fake.beforeReply?.(`${req.method} ${url.pathname}`);
      const wings = /^\/wings\/(\d+)\//.exec(url.pathname);
      if (sabotage === "drop" || (wings && fake.off.has(Number(wings[1])))) return void req.socket.destroy();
      const reply = handle(req.method!, url, req.headers.authorization, text);
      if (sabotage === "drop-after") return void req.socket.destroy();
      res.statusCode = reply === undefined ? 204 : 200;
      res.end(typeof reply === "string" || Buffer.isBuffer(reply) ? reply : reply === undefined ? undefined : JSON.stringify(reply));
    } catch (e) {
      res.statusCode = e instanceof Refusal ? e.status : 500;
      res.end(JSON.stringify({ errors: [{ detail: (e as Error).message }] }));
    }
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  function close() {
    for (const s of servers.values()) clearTimeout(s.timer);
    http.close();
    http.closeAllConnections();
  }
  return fake;
}
