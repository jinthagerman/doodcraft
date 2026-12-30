import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import { createGunzip } from "node:zlib";
import { startApp } from "../src/app.ts";
import { Auth } from "../src/auth.ts";
import { thin } from "../src/backups.ts";
import { loadConfig } from "../src/config.ts";
import { copyDatabases } from "../src/copy-databases.ts";
import { makeBackupFiles } from "../src/backup-files.ts";
import { Hosts } from "../src/hosts.ts";
import { openDb } from "../src/db.ts";
import { type FakeOptions, startFakePelican } from "../src/fake-pelican.ts";
import { acceptVelocity, escapeProperty, mergeProperties } from "../src/templates.ts";
import { type Backup, Pelican } from "../src/pelican.ts";
import { COBBLEMON, LOADERS } from "../src/modpacks.ts";
import { countPlayers } from "../src/ping.ts";
import { Players } from "../src/players.ts";
import { Mods } from "../src/mods.ts";
import { cleanArchive, fromPaper } from "../src/world-archive.ts";
import { slugify, Worlds } from "../src/worlds.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});

/** Knows Pal, Buddy and Alex_MC. Pal has a skin. */
const PEOPLE: Record<string, string> = { pal: "1".repeat(12) + "4111" + "8" + "1".repeat(15), buddy: "2".repeat(12) + "4222" + "8" + "2".repeat(15), alex_mc: "3".repeat(12) + "4333" + "8" + "3".repeat(15) };
const PNG = Buffer.from("\x89PNG\r\n", "latin1");
const fakeMojang = (async (url: string) => {
  const name = /\/lookup\/name\/(\w+)$/.exec(url)?.[1]?.toLowerCase();
  if (name === "down") return new Response("", { status: 500 });
  if (name) return PEOPLE[name] ? Response.json({ id: PEOPLE[name], name: name[0]!.toUpperCase() + name.slice(1) }) : new Response("", { status: 404 });
  if (url === "https://textures.minecraft.net/texture/abc123") return new Response(PNG);
  if (!url.startsWith("https://sessionserver.mojang.com/")) throw new Error(`unexpected request: ${url}`);
  const skin = url.endsWith(PEOPLE.pal!) ? "http://textures.minecraft.net/texture/abc123" : "http://evil.example/texture/abc123";
  return Response.json({ properties: [{ name: "textures", value: Buffer.from(JSON.stringify({ textures: { SKIN: { url: skin } } })).toString("base64") }] });
}) as unknown as typeof fetch;

const temporary = () => {
  const folder = mkdtempSync(join(tmpdir(), "doodcraft-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
};

const sha1 = (id: string) => id.padEnd(40, "0").replace(/[^0-9a-f]/g, "a");
/** Mods: id, title, server_side, what it needs, and the loader it is for. */
const MODS: [string, string, string, string[], string?][] = [
  ["DOUdJVEm", "Controlify", "optional", ["yacl"]], ["yacl", "YACL", "optional", []], ["sodium", "Sodium", "unsupported", []],
  ["gvQqBUqZ", "Lithium", "optional", []], ["big", "Big Mod", "required", ["looks"]], ["looks", "Looks Library", "unsupported", []],
  ["forge", "Forge Mod", "required", [], "neoforge"], ["8dI2tmqs", "FabricProxy-Lite", "required", []], ["P7dR8mSH", "Fabric API", "optional", []],
];
const modVersion = ([id, , , needs, loader = "fabric"]: (typeof MODS)[number]) => ({
  id: `v-${id}`, project_id: id, version_type: "release", date_published: "2026-01-01T00:00:00Z", loaders: [loader],
  files: [{ url: `https://cdn.modrinth.com/data/${id}/${id}.jar`, filename: `${id}.jar`, primary: true, hashes: { sha1: sha1(id), sha512: sha1(id).padEnd(128, "0") } }],
  dependencies: needs.map((project_id) => ({ project_id, dependency_type: "required" })),
});
const fakeModrinth = (async (url: string, init?: RequestInit) => {
  const { hostname, pathname, searchParams } = new URL(url);
  if (pathname.endsWith("version_manifest_v2.json")) return Response.json({ versions: [{ id: "26.4.1", type: "release", url: "https://piston-meta.mojang.com/v" }, { id: "26w01a", type: "snapshot", url: "" }] });
  if (hostname === "piston-meta.mojang.com") return Response.json({ javaVersion: { majorVersion: 25 } });
  if (hostname === "meta.fabricmc.net") return pathname.endsWith("/0.0.1") ? new Response("", { status: 400 }) : Response.json([{ loader: { version: "0.20.1" } }]);
  if (hostname !== "api.modrinth.com") throw new Error(`unexpected request: ${url}`);
  if (pathname === "/v2/version_files") {
    const { hashes } = JSON.parse(String(init!.body));
    return Response.json(Object.fromEntries(MODS.filter((m) => hashes.includes(sha1(m[0]))).map((m) => [sha1(m[0]), modVersion(m)])));
  }
  if (pathname === "/v2/projects") return Response.json(MODS.filter((m) => searchParams.get("ids")!.includes(`"${m[0]}"`)).map(([id, title, server_side]) => ({ id, title, server_side })));
  const one = MODS.find((m) => pathname === `/v2/project/${m[0]}/version`);
  return one ? Response.json([modVersion(one)]) : new Response("", { status: 404 });
}) as unknown as typeof fetch;

async function setup(env: NodeJS.ProcessEnv = {}, timing: Partial<FakeOptions> = {}) {
  const fake = await startFakePelican({ appKey: "app", clientKey: "client", installMs: 20, startMs: 20, stopMs: 20, backupMs: 20, ...timing });
  const config = loadConfig({
    PELICAN_URL: fake.url, PELICAN_APP_KEY: "app", PELICAN_CLIENT_KEY: "client", PELICAN_OWNER_ID: "1",
    ACCEPT_MINECRAFT_EULA: "true", TRANSFER_FOLDER: temporary(), ...env,
  });
  const db = openDb(":memory:");
  const app = await startApp(db, config, 0, "127.0.0.1", new Players(fakeMojang), 5, 1, new Mods(fakeModrinth));
  if (config.ownUrl) config.ownUrl = `http://127.0.0.1:${app.port}`;
  cleanup.push(app.close, fake.close);
  app.auth.saveUser("Alex", "kid", "1111");
  app.auth.saveUser("Steve", "kid", "2222");
  app.auth.saveUser("Parent", "parent", "9999");

  async function as(name: string, pin: string) {
    const url = `http://127.0.0.1:${app.port}/api/`;
    const user = app.auth.users().find((u) => u.name === name)!.id;
    const headers = { "Content-Type": "application/json", Cookie: "" };
    const call = async (method: string, path: string, body: unknown = {}) => {
      const r = await fetch(url + path, { method, headers, body: method === "GET" ? undefined : JSON.stringify(body) });
      return { status: r.status, cookie: r.headers.get("set-cookie"), data: (await r.json()) as any };
    };
    const login = await call("POST", "login", { user, pin });
    headers.Cookie = login.cookie?.split(";")[0] ?? "";
    return call;
  }
  const phase = (name: string) => (db.prepare("SELECT phase FROM worlds WHERE name = ?").get(name) as any)?.phase;
  /** Refresh until a world gets there. */
  async function until(call: Awaited<ReturnType<typeof as>>, name: string, status: string) {
    let world: any;
    for (let i = 0; i < 100; i++) {
      await app.worlds.refresh();
      world = (await call("GET", "worlds")).data.worlds.find((w: any) => w.name === name);
      if (world?.status === status) return world;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`${name} is ${world?.status}, not ${status}`);
  }
  return { fake, app, db, config, as, until, phase };
}

test("a kid creates a world and it wakes up, set up as its template says", async () => {
  const { fake, as, until } = await setup();
  const alex = await as("Alex", "1111");
  const made = await alex("POST", "worlds", { name: "  Sky   Café ", template: "creative" });
  assert.equal(made.status, 200);
  assert.equal(made.data.name, "Sky Café");
  assert.equal(made.data.status, "building");
  const world = await until(alex, "Sky Café", "awake");
  assert.equal(world.address, "127.0.0.1:25570");
  const { files } = [...fake.servers.values()][0]!;
  const properties = files.get("server.properties")!;
  assert.match(properties, /^gamemode=creative$/m);
  assert.match(properties, /^motd=Sky Caf\\u00e9$/m);
  assert.match(properties, /^server-port=25565$/m, "other settings are kept");
  assert.equal(properties.match(/gamemode=/g)!.length, 2, "gamemode and force-gamemode, no duplicates");
});

test("only the owner or a parent can stop a world, but anyone can wake it", async () => {
  const { as, until } = await setup();
  const [alex, steve, parent] = [await as("Alex", "1111"), await as("Steve", "2222"), await as("Parent", "9999")];
  const { id } = (await alex("POST", "worlds", { name: "Base", template: "survival" })).data;
  await until(alex, "Base", "awake");
  assert.deepEqual((await steve("GET", "worlds")).data.worlds[0].actions, []);
  assert.equal((await steve("POST", `worlds/${id}/stop`)).status, 403);
  assert.equal((await parent("POST", `worlds/${id}/stop`)).data.status, "stopping");
  await until(alex, "Base", "asleep");
  assert.equal((await steve("POST", `worlds/${id}/start`)).data.status, "waking");
});

test("limits hold when buttons are pressed at the same time", async () => {
  const { app, fake, as } = await setup({ MAX_WORLDS_PER_KID: "2", MAX_AWAKE_MEMORY_MB: "3072" });
  const alex = await as("Alex", "1111");
  const replies = await Promise.all(["A1", "A2", "A3", "A4"].map((name) => alex("POST", "worlds", { name, template: "survival" })));
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 200, 409, 409]);
  assert.equal(fake.servers.size, 2);
  // Only one 2 GB world fits in 3 GB.
  for (let i = 0; i < 100 && ![...fake.servers.values()].some((s) => s.state === "running"); i++) {
    await app.worlds.refresh();
    await new Promise((r) => setTimeout(r, 10));
  }
  await app.worlds.refresh();
  assert.equal(app.worlds.hasPending(), false);
  const states = [...fake.servers.values()].map((s) => s.state).sort();
  assert.deepEqual(states, ["offline", "running"]);
  const asleep = (await alex("GET", "worlds")).data.worlds.find((w: any) => w.status === "asleep");
  assert.match((await alex("POST", `worlds/${asleep.id}/start`)).data.error, /Too many worlds/);
});

test("a world gets more memory when it has mods, and gives it back without them", async () => {
  const { app, fake, as, until } = await setup({ MAX_AWAKE_MEMORY_MB: "5120" });
  const alex = await as("Alex", "1111");
  const press = async (id: number, signal: string) => {
    const reply = await alex("POST", `worlds/${id}/${signal}`);
    // As if the time in which Pelican may repeat old answers had passed.
    if (signal !== "start") (app.worlds as any).settling.clear();
    return reply;
  };
  const one = (await alex("POST", "worlds", { name: "One", template: "survival" })).data.id;
  await until(alex, "One", "awake");
  const [server] = [...fake.servers.values()] as [any];
  assert.equal(server.limits.memory, 2048);
  assert.equal(server.limits.disk, 10240);

  // Folders and settings alone are not mods.
  server.files.set("plugins/spark/config.json", "{}");
  await press(one, "restart");
  await until(alex, "One", "awake");
  assert.equal(server.limits.memory, 2048);
  server.files.set("plugins/Fun.jar", "");
  await press(one, "restart");
  assert.equal(server.limits.memory, 4096);
  assert.equal(server.limits.disk, 10240);
  await until(alex, "One", "awake");

  // 4 + 2 GB is too much for 5.
  const two = (await alex("POST", "worlds", { name: "Two", template: "survival" })).data.id;
  await until(alex, "Two", "asleep");
  assert.match((await press(two, "start")).data.error, /Too many worlds/);

  // A running world never loses memory, a sleeping one does when it wakes.
  server.files.delete("plugins/Fun.jar");
  await press(one, "restart");
  await until(alex, "One", "awake");
  assert.equal(server.limits.memory, 4096);
  await press(one, "stop");
  await until(alex, "One", "asleep");
  assert.equal((await press(one, "start")).status, 200);
  assert.equal(server.limits.memory, 2048);
  assert.equal((await press(two, "start")).status, 200);

  // Sizes chosen in Pelican stay.
  await until(alex, "One", "awake");
  await press(one, "stop");
  await until(alex, "One", "asleep");
  server.limits.memory = 1024;
  await press(one, "start");
  assert.equal(server.limits.memory, 1024);
});

test("a modpack world gets its pack, says what players need, and only trusts the proxy with the right mod", async () => {
  const { fake, app, as, until } = await setup({ JOIN_DOMAIN: "mc.example", PROXY_TOKEN: "t".repeat(32), VELOCITY_SECRET: "s3cret" });
  const alex = await as("Alex", "1111");
  const { id } = (await alex("POST", "worlds", { name: "Catch", template: "cobblemon" })).data;
  const world = await until(alex, "Catch", "awake");
  assert.deepEqual(world.needs, { title: COBBLEMON.title, version: COBBLEMON.version, minecraft: "1.21.1", loader: "NeoForge" });
  const [server] = [...fake.servers.values()] as [any];
  assert.equal(server.environment.PACK_URL, COBBLEMON.url);
  assert.equal(server.limits.memory, 4096);
  assert.match(server.files.get("config/proxy-compatible-forge.toml"), /^enabled = true\nmode = "MODERN"\nsecret = "s3cret"$/m);
  assert.match(server.files.get("server.properties"), /^online-mode=false$/m);
  assert.match(server.files.get("server.properties"), /^white-list=true$/m);
  assert.equal(server.files.has("config/paper-global.yml"), false);

  await alex("POST", `worlds/${id}/stop`);
  (app.worlds as any).settling.clear();
  await until(alex, "Catch", "asleep");
  const mod = [...server.files.keys()].find((f: string) => f.includes("proxy-compatible"));
  server.files.delete(mod);
  assert.equal((await alex("POST", `worlds/${id}/start`)).status, 502);
  assert.equal(server.state, "offline");
});

test("a pack that couldn't be installed shows as failed and is never started", async () => {
  const { fake, as, until } = await setup();
  fake.spoil = "install";
  const alex = await as("Alex", "1111");
  await alex("POST", "worlds", { name: "Catch", template: "cobblemon" });
  await until(alex, "Catch", "failed");
  await until(alex, "Catch", "failed");
  const [server] = [...fake.servers.values()] as [any];
  assert.equal(server.state, "offline");
  // Installed again in Pelican, this time with success.
  server.files.set("launch_args.txt", "-jar x");
  await until(alex, "Catch", "awake");
  assert.equal(server.files.get("eula.txt"), "eula=true\n");
});

test("the proxy mod's other settings survive", () => {
  const { acceptProxy } = LOADERS.neoforge;
  const made = acceptProxy('version = 2.0\n\n[forwarding]\n\t#Note\n\tenabled = true\n\tsecret = "old"\n\tapprovedProxyHosts = []\n\n[debug]\n\tenabled = false\n', "new");
  assert.equal(made, 'version = 2.0\n\n[forwarding]\nenabled = true\nmode = "MODERN"\nsecret = "new"\n\t#Note\n\tapprovedProxyHosts = []\n\n[debug]\n\tenabled = false\n');
  assert.equal(acceptProxy(made, "new"), made);
  assert.equal(acceptProxy(""), '[forwarding]\nenabled = false\nmode = "MODERN"\nsecret = ""\n');
});

test("bad names and duplicates are refused", async () => {
  const { as } = await setup();
  const alex = await as("Alex", "1111");
  await alex("POST", "worlds", { name: "My World", template: "survival" });
  for (const name of ["", "🐸", "admin", "my-world", "x".repeat(25), "a\u0000b"]) {
    assert.ok((await alex("POST", "worlds", { name, template: "survival" })).status >= 400, JSON.stringify(name));
  }
  assert.equal((await alex("POST", "worlds", { name: "Ok", template: "nope" })).status, 400);
});

test("a refused creation leaves nothing behind", async () => {
  const { as, phase } = await setup({ PORT_RANGE: "25570-25570" });
  const alex = await as("Alex", "1111");
  await alex("POST", "worlds", { name: "One", template: "survival" });
  assert.equal((await alex("POST", "worlds", { name: "Two", template: "survival" })).status, 502);
  assert.equal(phase("Two"), undefined);
});

test("a world is found again if Pelican's answer to its creation got lost", async () => {
  const { fake, as, until } = await setup();
  const alex = await as("Alex", "1111");
  fake.beforeReply = (route) => (route === "POST /api/application/servers" ? "drop-after" : undefined);
  assert.equal((await alex("POST", "worlds", { name: "Lost", template: "survival" })).data.status, "building");
  fake.beforeReply = undefined;
  await until(alex, "Lost", "awake");
  assert.equal(fake.servers.size, 1);
});

test("an outage is reported and worlds come back afterwards", async () => {
  const { fake, app, as, until, phase } = await setup();
  const alex = await as("Alex", "1111");
  await alex("POST", "worlds", { name: "Base", template: "survival" });
  await until(alex, "Base", "awake");
  fake.beforeReply = () => "drop";
  await app.worlds.refresh();
  const { data } = await alex("GET", "worlds");
  assert.equal(data.reachable, false);
  assert.equal(data.worlds[0].status, "unknown");
  assert.equal(phase("Base"), "ready", "an outage must not look like a deleted world");
  fake.beforeReply = undefined;
  await until(alex, "Base", "awake");
});

test("a world can only be taken off the list once its server is gone", async () => {
  const { fake, as, until } = await setup();
  const alex = await as("Alex", "1111");
  const { id } = (await alex("POST", "worlds", { name: "Base", template: "survival" })).data;
  await until(alex, "Base", "awake");
  assert.equal((await alex("DELETE", `worlds/${id}`)).status, 409);
  fake.servers.clear();
  assert.equal((await until(alex, "Base", "missing")).canRemove, true);
  assert.equal((await alex("DELETE", `worlds/${id}`)).status, 200);
  assert.deepEqual((await alex("GET", "worlds")).data.worlds, []);
});

test("a parent renames a world, and its old addresses keep working", async () => {
  const { app, fake, as, until, join, invite } = await setupProxy();
  const [alex, parent] = [await as("Alex", "1111"), await as("Parent", "9999")];
  const { id } = (await alex("POST", "worlds", { name: "Sky Base", template: "survival" })).data;
  await alex("POST", "worlds", { name: "Other", template: "survival" });
  await until(alex, "Sky Base", "awake");
  await until(alex, "Other", "awake");
  await invite(alex, id);
  const rename = (name: string, call = parent) => call("POST", `worlds/${id}/name`, { name });

  assert.equal((await rename("Mine", alex)).status, 403);
  assert.equal((await alex("GET", "worlds")).data.worlds[0].canChange, false);
  for (const name of ["", "???", "x".repeat(25)]) assert.equal((await rename(name)).status, 400);
  assert.equal((await rename("other")).status, 409);

  const renamed = await rename("Robin/Kim");
  assert.equal(renamed.data.name, "Robin/Kim");
  assert.equal(renamed.data.address, "robin-kim.mc.example");
  assert.equal(renamed.data.status, "awake", "nobody is thrown out");
  assert.equal([...fake.servers.values()][0]!.name, "Robin/Kim");
  for (const address of ["robin-kim.mc.example", "sky-base.mc.example"]) assert.equal((await join(address, FRIEND)).data.title, "Robin/Kim");
  assert.equal((await alex("POST", "worlds", { name: "Sky Base", template: "survival" })).status, 409, "or the old address would lead there");
  assert.equal((await rename("Robin & Kim")).data.address, "robin-kim.mc.example", "only the name differs");

  // And back to its first name.
  assert.equal((await rename("Sky Base")).data.address, "sky-base.mc.example");
  assert.equal((await join("robin-kim.mc.example", FRIEND)).data.title, "Sky Base");
  assert.deepEqual(app.worlds.oldAddresses(app.worlds.get(id)), ["robin-kim.mc.example"]);
});

test("a parent deletes a world for good, but only a sleeping one and by typing its name", async () => {
  const { fake, db, as, until } = await setup();
  const [alex, parent] = [await as("Alex", "1111"), await as("Parent", "9999")];
  const { id } = (await alex("POST", "worlds", { name: "Sky Base", template: "survival" })).data;
  await alex("POST", "worlds", { name: "Other", template: "survival" });
  await until(alex, "Sky Base", "awake");
  await until(alex, "Other", "awake");
  const remove = (name = "sky base ", call = parent) => call("POST", `worlds/${id}/delete`, { name });
  assert.match((await remove()).data.error, /Put the world to sleep first/);
  await alex("POST", `worlds/${id}/stop`);
  await until(alex, "Sky Base", "asleep");
  assert.equal((await remove(undefined, alex)).status, 403, "not even its owner");
  assert.equal((await remove("Other")).status, 400);
  assert.equal((await remove("")).status, 400);

  // Pelican can't do it.
  fake.beforeReply = (route) => (route.startsWith("DELETE") ? "drop" : undefined);
  assert.equal((await remove()).status, 502);
  await until(alex, "Sky Base", "asleep");
  // Its answer gets lost, so doodcraft doesn't know that it is gone.
  fake.beforeReply = (route) => (route.startsWith("DELETE") ? "drop-after" : undefined);
  assert.equal((await remove()).status, 502);
  fake.beforeReply = undefined;
  assert.equal((await until(parent, "Sky Base", "missing")).canRemove, true);
  assert.equal((await alex("DELETE", `worlds/${id}`)).status, 200);

  assert.deepEqual([...fake.servers.values()].map((s) => s.name), ["Other"]);
  assert.equal((db.prepare("SELECT count(*) AS n FROM world_backups").get() as any).n, 1);
  const again = await alex("POST", "worlds", { name: "Sky Base", template: "survival" });
  assert.equal(again.status, 200, "the name is free again");
  await until(alex, "Sky Base", "awake");
  await alex("POST", `worlds/${again.data.id}/stop`);
  await until(alex, "Sky Base", "asleep");
  assert.equal((await parent("POST", `worlds/${again.data.id}/delete`, { name: "Sky Base" })).status, 200);
  assert.deepEqual((await parent("GET", "worlds")).data.worlds.map((w: any) => w.name), ["Other"]);
  assert.equal(fake.servers.size, 1);
});

test("the API needs a session and JSON", async () => {
  const { app } = await setup();
  const url = `http://127.0.0.1:${app.port}`;
  assert.equal((await fetch(`${url}/api/worlds`)).status, 401);
  assert.equal((await fetch(`${url}/api/worlds`, { method: "POST", body: "{}" })).status, 415);
  assert.equal((await fetch(`${url}/..%2f.env`)).status, 404);
  assert.deepEqual(Object.keys((await (await fetch(`${url}/api/people`)).json() as any)[0]), ["id", "name"]);
});

test("wrong PINs lock the account for a while, and a new PIN signs everyone out", () => {
  let now = 1_000_000;
  const auth = new Auth(openDb(":memory:"), () => now);
  auth.saveUser("Alex", "kid", "1111");
  for (let i = 0; i < 5; i++) assert.throws(() => auth.login(1, "0000"), /isn't right/);
  assert.throws(() => auth.login(1, "1111"), /Too many/);
  now += 61_000;
  const token = auth.login(1, "1111");
  assert.equal(auth.session(token)?.name, "Alex");
  auth.saveUser("alex", "kid", "3333");
  assert.equal(auth.session(token), undefined);
});

const PROXY = { JOIN_DOMAIN: "mc.example", PROXY_TOKEN: "token", VELOCITY_SECRET: "secret" };
const FRIEND = "11111111-1111-4111-8111-111111111111";
const STRANGER = "00000000-0000-4000-8000-000000000000";

async function setupProxy(env: NodeJS.ProcessEnv = {}, timing: Partial<FakeOptions> = {}) {
  const all = await setup({ ...PROXY, ...env }, timing);
  const join = async (host: string, uuid: string, token = "token", name = "Someone") => {
    const r = await fetch(`http://127.0.0.1:${all.app.port}/api/proxy/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ host, uuid, name }),
    });
    return { status: r.status, data: (await r.json()) as any };
  };
  /** Everyone in these tests' worlds belongs to Alex, whose friend this makes them. */
  const invite = async (alex: Awaited<ReturnType<typeof all.as>>, id: number) => {
    const r = await alex("POST", "friends", { name: "pal", uuid: FRIEND, worlds: [id] });
    assert.equal(r.status, 200, r.data.error);
  };
  return { ...all, join, invite };
}

test("joining wakes a world for someone on its guest list and for nobody else", async () => {
  const { fake, as, until, join, invite } = await setupProxy();
  const alex = await as("Alex", "1111");
  const { id } = (await alex("POST", "worlds", { name: "Sky Base", template: "survival" })).data;
  assert.equal((await until(alex, "Sky Base", "awake")).address, "sky-base.mc.example");
  await invite(alex, id);
  await alex("POST", `worlds/${id}/stop`);
  await until(alex, "Sky Base", "asleep");

  const powered: string[] = [];
  fake.beforeReply = (route) => void (route.endsWith("/power") && powered.push(route));
  const refused = await join("sky-base.mc.example", STRANGER);
  assert.equal(refused.status, 403);
  assert.deepEqual(await join("no-such-world.mc.example", FRIEND), refused, "strangers cannot tell which worlds exist");
  assert.equal((await join("sky-base.elsewhere", FRIEND)).status, 403);
  assert.equal((await join("sky-base.mc.example", FRIEND, "wrong")).status, 401);
  assert.equal(powered.length, 0);
  assert.equal([...fake.servers.values()][0]!.state, "offline");

  const [first, second] = await Promise.all([join("Sky-Base.mc.example.", FRIEND), join("sky-base.mc.example", FRIEND.toUpperCase())]);
  assert.deepEqual(first.data, { host: "127.0.0.1", port: 25570, name: "sky-base", title: "Sky Base" });
  assert.deepEqual(second, first);
  assert.equal(powered.length, 1, "two friends at once start it once");
  await until(alex, "Sky Base", "awake");
});

test("waking by joining respects the memory limit", async () => {
  const { as, until, join, invite } = await setupProxy({ MAX_AWAKE_MEMORY_MB: "3072" });
  const alex = await as("Alex", "1111");
  await alex("POST", "worlds", { name: "One", template: "survival" });
  await until(alex, "One", "awake");
  const { id } = (await alex("POST", "worlds", { name: "Two", template: "survival" })).data;
  await until(alex, "Two", "asleep");
  await invite(alex, id);
  assert.match((await join("two.mc.example", FRIEND)).data.error, /Too many worlds/);
});

test("behind a proxy, a world trusts the proxy before it stops checking sign-ins itself", async () => {
  const { fake, as, until } = await setupProxy();
  const alex = await as("Alex", "1111");
  const written: string[] = [];
  fake.beforeReply = (route) => {
    const files = [...fake.servers.values()][0]?.files;
    if (route.endsWith("/power")) written.push(files!.get("config/paper-global.yml")!, files!.get("server.properties")!);
    else if (/^online-mode=false$/m.test(files?.get("server.properties") ?? "")) assert.ok(files!.has("config/paper-global.yml"));
  };
  await alex("POST", "worlds", { name: "Base", template: "survival" });
  await until(alex, "Base", "awake");
  assert.equal(written[0], 'proxies:\n  velocity:\n    enabled: true\n    online-mode: true\n    secret: "secret"\n');
  assert.match(written[1]!, /^online-mode=false$/m);
  assert.match(written[1]!, /^white-list=true$/m);
});

test("proxy settings are all or nothing, and without them there is no way in", async () => {
  assert.throws(() => loadConfig({ ACCEPT_MINECRAFT_EULA: "true", PROXY_TOKEN: "x" }), /all of/);
  const { app } = await setup();
  const r = await fetch(`http://127.0.0.1:${app.port}/api/proxy/join`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer undefined" }, body: "{}",
  });
  assert.equal(r.status, 401);
});

test("Paper's own settings survive turning on the proxy", () => {
  const before = "a: 1\nproxies:\n  bungee-cord:\n    enabled: false\n    online-mode: true\n  # note\n  proxy-protocol: false\n" +
    "  velocity:\n    # Whether\n    enabled: false\n    online-mode: true\n    secret: ''\n\nscoreboards:\n  enabled: false\n";
  const after = acceptVelocity(before, 's"1');
  assert.equal(after, before.replace("    # Whether\n    enabled: false\n    online-mode: true\n    secret: ''\n", '    enabled: true\n    online-mode: true\n    secret: "s\\"1"\n    # Whether\n'));
  assert.equal(acceptVelocity(after, 's"1'), after, "nothing changes the second time");
  assert.throws(() => acceptVelocity("a: 1\n", "x"), /no proxies.velocity/);
});

test("an empty world goes to sleep after a while, but never under someone", async () => {
  const { fake, db, config, as, until, invite } = await setupProxy({ IDLE_MINUTES: "10" });
  const alex = await as("Alex", "1111");
  const { id } = (await alex("POST", "worlds", { name: "Base", template: "survival" })).data;
  await until(alex, "Base", "awake");
  await invite(alex, id);
  let now = Date.now();
  let players: number | Error = 0;
  let asked = 0;
  let onAsk = () => {};
  const worlds = new Worlds(db, new Pelican(config), new Hosts(config), config, () => now, async (host, port) => {
    assert.deepEqual([host, port], ["127.0.0.1", 25570]);
    asked++;
    onAsk();
    if (players instanceof Error) throw players;
    return players;
  });
  const server = [...fake.servers.values()][0]!;
  const after = async (minutes: number) => {
    now += minutes * 60_000;
    await worlds.sleepIdle();
    return server.state;
  };
  assert.equal(await after(0), "running");
  assert.equal(await after(9), "running", "not empty for long enough");
  players = 1;
  assert.equal(await after(2), "running", "someone is playing");
  players = 0;
  assert.equal(await after(20), "running", "the wait starts again once they leave");
  players = new Error("no answer");
  assert.equal(await after(11), "running", "unknown is not empty");
  players = 0;
  await after(1);
  await worlds.join("base.mc.example", FRIEND, "Pal");
  assert.equal(await after(11), "running", "someone was just let in");
  // Someone gets in between the first and the last look.
  asked = 0;
  onAsk = () => void (asked === 2 && (players = 1));
  assert.equal(await after(11), "running");
  assert.equal(asked, 2);
  onAsk = () => {};
  players = 0;
  await after(1);
  assert.notEqual(await after(11), "running");
});

test("idle sleep can be turned off, but not set to nonsense", () => {
  const env = { ACCEPT_MINECRAFT_EULA: "true", PELICAN_URL: "x", PELICAN_APP_KEY: "x", PELICAN_CLIENT_KEY: "x", PELICAN_OWNER_ID: "1" };
  assert.equal(loadConfig(env).idleMinutes, 15);
  assert.equal(loadConfig({ ...env, IDLE_MINUTES: "0" }).idleMinutes, 0);
  assert.throws(() => loadConfig({ ...env, IDLE_MINUTES: "soon" }), /IDLE_MINUTES/);
});

test("counting players copes with split and wrong answers", async () => {
  const json = Buffer.from(JSON.stringify({ description: "é".repeat(100), players: { online: 3, max: 20 } }));
  const two = (n: number) => Buffer.from([(n & 127) | 128, n >> 7]);
  const good = Buffer.concat([two(json.length + 3), Buffer.from([0]), two(json.length), json]);
  const ask = async (chunks: Buffer[]) => {
    const server = createServer((s) => {
      s.on("error", () => {});
      s.once("data", async () => {
        for (const c of chunks) {
          s.write(c);
          await new Promise((r) => setTimeout(r, 5));
        }
        s.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      return await countPlayers("127.0.0.1", (server.address() as any).port, 500);
    } finally {
      server.close();
    }
  };
  assert.equal(await ask([good.subarray(0, 1), good.subarray(1, 60), good.subarray(60)]), 3);
  await assert.rejects(ask([good.subarray(0, 60)]));
  await assert.rejects(ask([Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n")]));
  await assert.rejects(ask([Buffer.from([4, 0, 2, 0x7b, 0x7d])]), /no player count/);
});

const BUDDY = "22222222-2222-4222-8222-222222222222";
const guests = (server: { files: Map<string, string> }) => JSON.parse(server.files.get("whitelist.json")!).map((g: any) => g.name);

test("friends get into the worlds they were invited to, and out again", async () => {
  const { app, fake, as, until, join } = await setupProxy();
  const [alex, steve] = [await as("Alex", "1111"), await as("Steve", "2222")];
  const one = (await alex("POST", "worlds", { name: "One", template: "survival" })).data.id;
  const two = (await alex("POST", "worlds", { name: "Two", template: "survival" })).data.id;
  const other = (await steve("POST", "worlds", { name: "Other", template: "survival" })).data.id;
  for (const name of ["One", "Two", "Other"]) await until(alex, name, "awake");
  const [s1, s2, s3] = [...fake.servers.values()] as [any, any, any];

  const pal = (await alex("POST", "players", { name: " PAL " })).data;
  assert.deepEqual(pal, { uuid: FRIEND, name: "Pal" });
  assert.equal((await alex("POST", "friends", { ...pal, worlds: [other] })).status, 403, "not someone else's world");
  assert.equal((await alex("POST", "friends", { ...pal, worlds: [] })).status, 400);
  assert.equal((await alex("POST", "friends", { name: "buddy", uuid: FRIEND, worlds: "all" })).status, 409, "not a different player than was shown");
  assert.equal((await alex("POST", "friends", { ...pal, worlds: [one] })).status, 200);
  assert.equal((await alex("POST", "friends", { ...pal, worlds: "all" })).status, 409);
  await app.worlds.updateGuests();
  assert.deepEqual([guests(s1), guests(s2), guests(s3)], [["Pal"], [], []]);
  assert.ok(s1.commands.includes("whitelist reload"));
  assert.equal((await join("two.mc.example", FRIEND)).status, 403);

  const { id } = (await alex("GET", "friends")).data.friends[0];
  assert.equal((await steve("DELETE", `friends/${id}`)).status, 404, "not someone else's friend");
  assert.equal((await alex("POST", `friends/${id}`, { worlds: "all" })).status, 200);
  assert.equal((await join("two.mc.example", FRIEND)).status, 200);
  assert.deepEqual([guests(s2), guests(s3)], [["Pal"], []], "told before they arrive");

  const parent = await as("Parent", "9999");
  assert.equal((await parent("GET", "friends")).data.friends[0].owner, "Alex");
  assert.equal((await parent("DELETE", `friends/${id}`)).status, 200);
  assert.equal((await join("one.mc.example", FRIEND)).status, 403);
  await app.worlds.updateGuests();
  assert.deepEqual([guests(s1), guests(s2)], [[], []]);
  assert.ok(two);
});

test("the family can join every world with their own accounts", async () => {
  const { app, fake, as, until, join } = await setupProxy();
  const [alex, steve, parent] = [await as("Alex", "1111"), await as("Steve", "2222"), await as("Parent", "9999")];
  await steve("POST", "worlds", { name: "Base", template: "survival" });
  await until(steve, "Base", "awake");
  const me = (await alex("POST", "players", { name: "alex_mc" })).data;
  assert.equal((await alex("POST", "account", me)).status, 200);
  assert.equal((await alex("GET", "me")).data.account.name, "Alex_mc");
  assert.equal((await join("base.mc.example", me.uuid)).status, 200);
  const { family } = (await parent("GET", "friends")).data;
  assert.deepEqual(family.map((f: any) => [f.person, f.name]), [["Alex", "Alex_mc"]]);
  assert.deepEqual((await steve("GET", "friends")).data.family, []);
  assert.equal((await steve("DELETE", `account/${family[0].id}`)).status, 403);
  assert.equal((await parent("DELETE", `account/${family[0].id}`)).status, 200);
  await app.worlds.updateGuests();
  assert.deepEqual(guests([...fake.servers.values()][0]!), []);
});

test("someone who was turned away is let in only by a parent", async () => {
  const { db, as, until, join } = await setupProxy();
  const [alex, steve, parent] = [await as("Alex", "1111"), await as("Steve", "2222"), await as("Parent", "9999")];
  const { id } = (await alex("POST", "worlds", { name: "Base", template: "survival" })).data;
  await until(alex, "Base", "awake");
  for (let i = 0; i < 2; i++) await join("base.mc.example", BUDDY, "token", "Buddy");
  await join("base.mc.example", STRANGER, "token", "<b>bad</b>");
  await join("nowhere.mc.example", STRANGER, "token", "Nobody");
  const { knocks } = (await alex("GET", "friends")).data;
  assert.deepEqual(knocks.map((k: any) => [k.name, k.world, k.asked]), [["Buddy", "Base", false]]);
  assert.equal((await alex("GET", "worlds")).data.waiting, 1);
  assert.deepEqual((await steve("GET", "friends")).data.knocks, []);

  const knock = `knocks/${id}/${BUDDY}`;
  assert.equal((await steve("POST", `${knock}/ask`)).status, 404);
  assert.equal((await alex("POST", `${knock}/allow`)).status, 403);
  assert.equal((await join("base.mc.example", BUDDY, "token", "Buddy")).status, 403);
  assert.equal((await alex("POST", `${knock}/ask`)).status, 200);
  assert.equal((await alex("GET", "worlds")).data.waiting, 0);
  // Strangers cannot push someone a kid asked about off the list.
  for (let i = 0; i < 40; i++) await join("base.mc.example", `00000000-0000-4000-8000-0000000000${10 + i}`, "token", `Bot${i}`);
  const waiting = (await parent("GET", "friends")).data.knocks;
  assert.equal(waiting.length, 30);
  assert.deepEqual([waiting[0].name, waiting[0].asked, waiting[0].owner], ["Buddy", true, "Alex"]);
  assert.equal((await parent("POST", `${knock}/allow`)).status, 200);
  assert.equal((await join("base.mc.example", BUDDY)).status, 200);
  const after = (await alex("GET", "friends")).data;
  assert.deepEqual([after.friends[0].name, after.friends[0].worlds], ["Buddy", [id]]);
  assert.ok(!after.knocks.some((k: any) => k.name === "Buddy"));
  assert.equal((await alex("POST", `knocks/${id}/${after.knocks[0].uuid}/dismiss`)).status, 200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM knocks").get()!.n, 28);
});

test("names and skins come from Mojang and nowhere else", async () => {
  const { app, as } = await setup();
  const alex = await as("Alex", "1111");
  assert.equal((await alex("POST", "players", { name: "nobody" })).status, 404);
  assert.equal((await alex("POST", "players", { name: "../x" })).status, 400);
  assert.equal((await alex("POST", "players", { name: "down" })).status, 502);
  const url = `http://127.0.0.1:${app.port}/api/skins`;
  assert.equal((await fetch(`${url}/${FRIEND}`)).status, 401);
  assert.deepEqual(await new Players(fakeMojang).skin(FRIEND), PNG);
  assert.equal(await new Players(fakeMojang).skin(BUDDY), null, "a skin hosted elsewhere is not fetched");
  assert.equal((await alex("GET", `skins/${BUDDY}`)).status, 404);
});

/** One world, asleep, whose first backup was made after its castle was built. */
async function withBackup(timing: Partial<FakeOptions> = {}) {
  const all = await setup({}, timing);
  const { app, fake, as, until } = all;
  const [alex, parent] = [await as("Alex", "1111"), await as("Parent", "9999")];
  const { id } = (await alex("POST", "worlds", { name: "Base", template: "survival" })).data;
  await until(alex, "Base", "awake");
  const server = [...fake.servers.values()][0]!;
  server.files.set("world/castle", "built");
  const sleepNow = async () => {
    await parent("POST", `worlds/${id}/stop`);
    await until(alex, "Base", "asleep");
  };
  await sleepNow();
  await app.backups.run();
  return { ...all, id, alex, parent, server, sleepNow, path: `worlds/${id}/backups` };
}

test("a world is backed up after it was played in, and only then", async () => {
  const { app, alex, parent, server, until, id, path, sleepNow } = await withBackup();
  assert.equal(server.backups.length, 1);
  await app.backups.run();
  assert.equal(server.backups.length, 1, "nothing changed since");
  const [backup] = (await parent("GET", path)).data;
  assert.equal(backup.bytes, 60_000_000);
  assert.ok((await parent("GET", "worlds")).data.worlds[0].backup.at);
  assert.equal((await alex("GET", "worlds")).data.worlds[0].backup, undefined);
  await alex("POST", `worlds/${id}/start`);
  await until(alex, "Base", "awake");
  await app.backups.run();
  assert.equal(server.backups.length, 1, "it waits for the world to sleep");
  await sleepNow();
  await app.backups.run();
  assert.equal(server.backups.length, 2);
});

test("a parent puts a world back, and can undo that", async () => {
  const { alex, parent, server, until, id, path, sleepNow, fake } = await withBackup();
  const [backup] = (await parent("GET", path)).data;
  assert.equal((await alex("GET", path)).status, 403);
  assert.equal((await alex("POST", `${path}/${backup.id}`)).status, 403);
  await alex("POST", `worlds/${id}/start`);
  await until(alex, "Base", "awake");
  assert.equal((await parent("POST", `${path}/${backup.id}`)).status, 409, "not while it is awake");
  server.files.set("world/castle", "blown up");
  server.files.set("world/crater", "deep");
  await sleepNow();
  assert.equal((await parent("POST", `${path}/${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}`)).status, 404);
  assert.equal((await parent("POST", `${path}/${backup.id}`)).status, 200);
  assert.equal((await alex("GET", "worlds")).data.worlds[0].status, "restoring");
  assert.equal((await alex("POST", `worlds/${id}/start`)).status, 409, "nobody can start it meanwhile");
  await until(alex, "Base", "asleep");
  assert.equal(server.files.get("world/castle"), "built");
  assert.equal(server.files.has("world/crater"), false);

  const before = (await parent("GET", path)).data.find((b: any) => b.before);
  assert.equal((await parent("POST", `${path}/${before.id}`)).status, 200);
  await until(alex, "Base", "asleep");
  assert.equal(server.files.get("world/castle"), "blown up");
  assert.equal(fake.servers.size, 1);
});

test("if how it is now can't be backed up first, going back changes nothing", async () => {
  const { fake, alex, parent, server, until, id, path, sleepNow } = await withBackup();
  const [backup] = (await parent("GET", path)).data;
  await alex("POST", `worlds/${id}/start`);
  await until(alex, "Base", "awake");
  server.files.set("world/castle", "bigger");
  await sleepNow();
  fake.spoil = "backup";
  assert.equal((await parent("POST", `${path}/${backup.id}`)).status, 502);
  assert.equal(server.files.get("world/castle"), "bigger");
  assert.equal((await alex("GET", "worlds")).data.worlds[0].status, "asleep");
});

test("a world whose restore failed can't be started until one works", async () => {
  const { fake, alex, parent, server, until, id, path } = await withBackup();
  const [backup] = (await parent("GET", path)).data;
  fake.spoil = "restore";
  assert.equal((await parent("POST", `${path}/${backup.id}`)).status, 200);
  await until(alex, "Base", "broken");
  assert.equal((await parent("POST", `worlds/${id}/start`)).status, 409, "Minecraft would make a new, empty world");
  fake.spoil = undefined;
  assert.equal((await parent("POST", `${path}/${backup.id}`)).status, 200);
  await until(alex, "Base", "asleep");
  assert.equal(server.files.get("world/castle"), "built");
});

test("a restore that was going on when doodcraft stopped is followed to its end", async () => {
  const { app, db, alex, server, until, id } = await withBackup();
  db.prepare("UPDATE world_backups SET restoring = ? WHERE world_id = ?").run(`${Date.now()} none`, id);
  server.status = "restoring_backup";
  await app.backups.run();
  await until(alex, "Base", "restoring");
  server.activity.unshift({ id: "a", event: "server:backup.restore-failed", timestamp: new Date().toISOString() });
  server.status = null;
  await until(alex, "Base", "broken");
});

test("a restore Pelican refuses leaves the world as it was", async () => {
  const { fake, alex, parent, server, path } = await withBackup();
  const [backup] = (await parent("GET", path)).data;
  server.status = null;
  fake.beforeReply = (route) => {
    if (route.endsWith("/restore")) server.backups.length = 0; // gone at the last moment: 404
  };
  assert.equal((await parent("POST", `${path}/${backup.id}`)).status, 502);
  assert.equal((await alex("GET", "worlds")).data.worlds[0].status, "asleep");
  assert.equal(server.files.get("world/castle"), "built");
});

test("a backup is thrown away if the world was woken while it was made", async () => {
  const { app, alex, server, until, id, sleepNow } = await withBackup({ backupMs: 150 });
  await alex("POST", `worlds/${id}/start`);
  await until(alex, "Base", "awake");
  await sleepNow();
  const run = app.backups.run();
  while (server.backups.length < 2) await new Promise((r) => setTimeout(r, 2));
  assert.equal((await alex("POST", `worlds/${id}/start`)).status, 200, "nobody has to wait for a backup");
  await run;
  assert.equal(server.backups.length, 1);
  await until(alex, "Base", "awake");
  await sleepNow();
  await app.backups.run();
  assert.equal(server.backups.length, 2);
});

test("a world that stays awake is backed up now and then, with saving paused", async () => {
  const { app, db, fake, alex, server, until, id } = await withBackup();
  await alex("POST", `worlds/${id}/start`);
  await until(alex, "Base", "awake");
  const old = Date.now() - 7 * 3600_000;
  db.prepare("UPDATE world_backups SET changed_at = ?, saved_at = ?").run(old, old);
  server.commands.length = 0;
  await app.backups.run();
  assert.equal(server.backups.length, 2);
  assert.deepEqual(server.commands, ["save-off", "save-all flush", "save-on"]);
  await app.backups.run();
  assert.equal(server.backups.length, 2);

  // Saving comes back on even if that failed at first.
  db.prepare("UPDATE world_backups SET changed_at = ?, saved_at = ?").run(old, old);
  fake.spoil = "backup";
  let commands = 0;
  fake.beforeReply = (route) => (route.endsWith("/command") && ++commands === 3 ? "drop" : undefined);
  await app.backups.run();
  assert.notEqual(server.commands.at(-1), "save-on");
  await app.backups.run();
  assert.equal(server.commands.at(-1), "save-on");
});

test("parents see when a backup failed, and old worlds may keep enough of them", async () => {
  const { app, fake, alex, parent, server, until, id, sleepNow } = await withBackup();
  await alex("POST", `worlds/${id}/start`);
  await until(alex, "Base", "awake");
  await sleepNow();
  fake.spoil = "backup";
  server.backupLimit = 1;
  await app.backups.run();
  assert.equal(server.backupLimit, 20);
  assert.equal((await parent("GET", "worlds")).data.worlds[0].backup.failed, true);
  const tries = server.backups.length;
  await app.backups.run();
  assert.equal(server.backups.length, tries, "not every minute");
});

test("old backups are thinned out, but never someone's own", () => {
  const start = new Date(2026, 5, 15, 20).getTime(); // a Monday
  const make = (hoursAgo: number, more: Partial<Backup> = {}): Backup => {
    const at = new Date(start - hoursAgo * 3600_000).toISOString();
    return { uuid: `${hoursAgo}`, name: "Doodcraft: automatic", is_successful: true, is_locked: false, bytes: 1, checksum: null, created_at: at, completed_at: at, ...more };
  };
  const many = Array.from({ length: 24 * 60 / 2 }, (_, i) => make(i * 2));
  const gone = new Set(thin(many));
  const kept = many.filter((b) => !gone.has(b)).map((b) => Number(b.uuid));
  // Last three, then the last of each day for a week, then of each week.
  assert.deepEqual(kept, [0, 2, 4, 22, 46, 70, 94, 118, 142, 190, 358]);
  assert.deepEqual(thin([make(9000, { name: "Before the party" }), make(9001, { is_locked: true }), make(1, { completed_at: null })]), []);
  assert.equal(thin([make(1, { is_successful: false })]).length, 1);
  assert.deepEqual(thin([make(9000), make(20000)]), [], "a world nobody plays keeps its backups");
});

test("text helpers", () => {
  assert.equal(slugify("Sam's Épic World!!"), "sams-epic-world");
  assert.equal(mergeProperties("#hi\na=1\r\nb = 2\n", { b: "3", c: "4" }), "#hi\na=1\nb=3\nc=4\n");
  assert.equal(mergeProperties("", { a: "1" }), "a=1\n");
  assert.equal(escapeProperty("a\\é"), "a\\\\\\u00e9");
});

test("databases are copied with what is needed to use them, and old copies go", () => {
  const root = mkdtempSync(join(tmpdir(), "doodcraft-"));
  cleanup.push(() => rmSync(root, { recursive: true }));
  const [live, copies] = [join(root, "data"), join(root, "copies")];
  for (const folder of ["doodcraft", "pelican/database", "config"]) mkdirSync(join(live, folder), { recursive: true });
  mkdirSync(copies);
  writeFileSync(join(live, "pelican/.env"), "APP_KEY=x");
  writeFileSync(join(live, "config/doodcraft.env"), "PROXY_TOKEN=x");
  const db = openDb(join(live, "doodcraft/doodcraft.db"));
  new Auth(db).saveUser("Alex", "kid", "1111");
  assert.throws(() => copyDatabases(live, copies), /database.sqlite is not there/);
  assert.deepEqual(readdirSync(copies).filter((d) => d !== "unfinished"), [], "never half a copy");
  const pelican = new DatabaseSync(join(live, "pelican/database/database.sqlite"));
  pelican.exec("CREATE TABLE servers (id INTEGER); INSERT INTO servers VALUES (7)");
  for (let day = 1; day <= 16; day++) copyDatabases(live, copies, new Date(2026, 0, day));
  const kept = readdirSync(copies);
  assert.equal(kept.length, 14);
  assert.ok(kept.includes("2026-01-16") && !kept.includes("2026-01-02"));
  // Taken while doodcraft has it open, and from the same day twice.
  new Auth(db).saveUser("Steve", "kid", "2222");
  const newest = join(copies, copyDatabases(live, copies, new Date(2026, 0, 16)));
  const copy = openDb(join(newest, "doodcraft/doodcraft.db"));
  assert.deepEqual(new Auth(copy).users().map((u) => u.name), ["Alex", "Steve"]);
  assert.equal(readFileSync(join(newest, "pelican/.env"), "utf8"), "APP_KEY=x");
  copy.close();
  pelican.close();
  db.close();
});

// ---- Prism Deck, see docs/deck-api.md ----

/** Makes archives the way the Deck does, and reads them again. */
const python = (code: string, ...args: string[]) => {
  const run = spawnSync("python3", ["-I", "-c", code, ...args], { maxBuffer: 1 << 28 });
  assert.equal(run.status, 0, String(run.stderr));
  return run.stdout;
};
const MAKE = `
import gzip, io, struct, sys, tarfile
def s(t): r = t.encode(); return struct.pack(">H", len(r)) + r
def tag(k, name, v): return bytes([k]) + s(name) + v
end = b"\\0"
kind = sys.argv[1]
player = tag(11, "UUID", struct.pack(">i4I", 4, 0x11111111, 0x11114111, 0x81111111, 0x11111111)) + tag(3, "XpLevel", struct.pack(">i", 42)) + tag(9, "Pos", b"\\6" + struct.pack(">i3d", 3, 1, 2, 3)) + end
data = tag(8, "LevelName", s("Süß")) + tag(3, "GameType", struct.pack(">i", 1)) + tag(1, "Difficulty", b"\\3") + tag(1, "hardcore", b"\\0")
if kind != "new": data += tag(10, "Player", player)
else: data += tag(10, "difficulty_settings", tag(8, "difficulty", s("easy")) + tag(1, "hardcore", b"\\1") + end)
level = gzip.compress(tag(10, "", tag(10, "Data", data + tag(4, "Time", struct.pack(">q", 7)) + end) + end))
out = io.BytesIO()
with tarfile.open(mode="w|gz", fileobj=out) as t:
  def add(name, body=b"", **more):
    i = tarfile.TarInfo(name); i.size = len(body)
    for k, v in more.items(): setattr(i, k, v)
    t.addfile(i, io.BytesIO(body))
  add("world", type=tarfile.DIRTYPE)
  if kind != "empty": add("world/level.dat", b"junk" if kind == "junk" else level)
  add("world/session.lock", b"x")
  add("world/region/r.0.0.mca", b"R" * 70000)
  add("world/data/" + "ü" * 90 + "/file.dat", b"long")
  if kind == "link": add("world/evil", type=tarfile.SYMTYPE, linkname="/etc/passwd")
  if kind == "up": add("world/../../evil", b"x")
  if kind == "else": add("mods/evil.jar", b"x")
  if kind == "played": add("world/playerdata/11111111-1111-4111-8111-111111111111.dat", b"older")
  add("config/big.toml", b"a = 1")
sys.stdout.buffer.write(out.getvalue())
`;
const LIST = `
import gzip, json, sys, tarfile
with tarfile.open(sys.argv[1]) as t: print(json.dumps({m.name: (t.extractfile(m).read() if not m.name.endswith((".dat")) or m.size < 10 else gzip.decompress(t.extractfile(m).read())).decode("latin1") if m.isfile() else None for m in t}))
`;
const bundle = (kind: string) => python(MAKE, kind);
const unpacked = (file: string) => JSON.parse(String(python(LIST, file)));

async function deck(app: { port: number }, user: number, pin: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const call = async (method: string, path: string, body: unknown = {}) => {
    const raw = Buffer.isBuffer(body);
    const r = await fetch(`http://127.0.0.1:${app.port}/api/deck${path}`, {
      method, headers: { ...headers, ...(raw && { "Content-Type": "application/gzip" }) }, body: method === "GET" ? undefined : raw ? new Uint8Array(body) : JSON.stringify(body),
    });
    return { status: r.status, data: (r.headers.get("content-type") === "application/gzip" ? Buffer.from(await r.arrayBuffer()) : await r.json()) as any };
  };
  const { status, data } = await call("POST", "/pair", { user, pin, device: "Deck" });
  assert.equal(status, 200);
  headers.Authorization = `Bearer ${data.token}`;
  return call;
}
const DECK = { JOIN_DOMAIN: "mc.example", PROXY_TOKEN: "t".repeat(32), VELOCITY_SECRET: "s3cret", DOODCRAFT_URL: "http://placeholder" };
const PLAN = { name: "Sky Base", minecraft: "26.4.1", loader: "fabric", loaderVersion: "0.20.1", worldBytes: 100_000 };
const sent = (...ids: string[]) => ids.map((id) => ({ file: `${id}.jar`, hash: sha1(id) }));

test("a device acts for one person, only under /api/deck, until it is unpaired or the PIN changes", async () => {
  const { app } = await setup();
  const [alex] = app.auth.users();
  const bad = await fetch(`http://127.0.0.1:${app.port}/api/deck/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ user: alex!.id, pin: "0000" }) });
  assert.equal(bad.status, 401);
  const call = await deck(app, alex!.id, "1111");
  const me = (await call("GET", "/me")).data;
  assert.deepEqual(me, { id: alex!.id, name: "Alex", role: "kid", account: null, friends: [], worlds: { mine: 0, most: 3 } });
  assert.equal((await call("POST", "/account", { name: "pal" })).data.name, "Pal");
  assert.equal((await call("GET", "/me")).data.account.name, "Pal");
  const { token } = app.auth.pair(alex!.id, "1111", "other");
  const outside = await fetch(`http://127.0.0.1:${app.port}/api/worlds`, { headers: { Authorization: `Bearer ${token}`, Cookie: `doodcraft=${token}` } });
  assert.equal(outside.status, 401);
  assert.equal((await call("POST", "/unpair")).status, 200);
  assert.equal((await call("GET", "/me")).status, 401);
  assert.ok(app.auth.device(token));
  app.auth.saveUser("Alex", "kid", "4321");
  assert.equal(app.auth.device(token), undefined);
});

test("a device sees worlds, wakes them, and learns what to join them with", async () => {
  const { app, fake, as, until } = await setup();
  const alex = await as("Alex", "1111");
  await alex("POST", "worlds", { name: "Base", template: "survival" });
  await alex("POST", "worlds", { name: "Catch", template: "cobblemon" });
  await until(alex, "Base", "awake");
  await until(alex, "Catch", "awake");
  for (const s of fake.servers.values()) if (!s.environment.PACK_URL) s.files.set("versions/26.4/paper-26.4.jar", "");
  const steve = await deck(app, app.auth.users().find((u) => u.name === "Steve")!.id, "2222");
  const { worlds } = (await steve("GET", "/worlds")).data;
  assert.deepEqual(worlds.map((w: any) => [w.name, w.mine, w.minecraft, w.loader, w.canExport]), [["Base", false, "26.4.1", null, false], ["Catch", false, "1.21.1", "neoforge", false]]);
  assert.equal((await steve("POST", `/worlds/${worlds[0].id}/stop`)).status, 403);
  assert.deepEqual((await steve("GET", `/worlds/${worlds[0].id}/instance`)).data, { minecraft: "26.4.1", loader: null, loaderVersion: null, pack: null, mods: [] });
  const { pack } = (await steve("GET", `/worlds/${worlds[1].id}/instance`)).data;
  assert.deepEqual(pack, { title: COBBLEMON.title, version: COBBLEMON.version, url: COBBLEMON.url, sha512: COBBLEMON.sha512 });
});

test("a world moves here from a Prism instance, with the mods a server needs, and back", async () => {
  const { app, fake, db, config, as, until } = await setup(DECK);
  const alex = await as("Alex", "1111");
  const call = await deck(app, app.auth.users()[0]!.id, "1111");
  assert.equal((await call("GET", "")).data.canImport, true);
  const made = await call("POST", "/imports", {
    ...PLAN, players: ["pal", "nobody"],
    mods: [...sent("DOUdJVEm", "yacl", "sodium", "gvQqBUqZ", "big", "looks", "forge"), { file: "own.jar", hash: "f".repeat(40) }],
  });
  assert.equal(made.status, 200, made.data.error);
  const { id, state, mods, players } = made.data;
  assert.equal(state, "upload");
  assert.deepEqual(mods.server, ["Big Mod", "Lithium", "Looks Library", "YACL"], "a library Big Mod can't do without comes along");
  assert.deepEqual(mods.playersOnly, ["Controlify", "Sodium"]);
  assert.deepEqual(mods.leftOut, [{ file: "forge.jar", why: "It isn't made for Fabric." }, { file: "own.jar", why: "It isn't on Modrinth." }]);
  assert.deepEqual(players, { invited: ["Pal"], notFound: ["nobody"] });
  assert.equal(fake.servers.size, 0);

  // Broken off or no good: nothing is made, and it can be sent again.
  assert.match((await call("PUT", `/imports/${id}/world`, bundle("old").subarray(0, 300))).data.error, /one piece/);
  assert.match((await call("PUT", `/imports/${id}/world`, bundle("link"))).data.error, /no links/);
  assert.equal(fake.servers.size, 0);
  const steve = await deck(app, app.auth.users().find((u) => u.name === "Steve")!.id, "2222");
  assert.equal((await steve("PUT", `/imports/${id}/world`, bundle("old"))).status, 404);

  const moved = await call("PUT", `/imports/${id}/world`, bundle("old"));
  assert.equal(moved.status, 200, moved.data.error);
  assert.equal(moved.data.state, "building");
  const states = new Set<string>();
  while (!states.has("done")) states.add((await call("GET", `/imports/${id}`)).data.state) && (await app.worlds.refresh());
  assert.deepEqual([...states].filter((s) => s !== "building"), ["starting", "done"], "never asleep in between");
  const world = await until(alex, "Sky Base", "awake");
  assert.equal(world.id, moved.data.world);
  assert.equal(world.address, "sky-base.mc.example");
  assert.deepEqual(world.needs.mods, ["yacl.jar", "gvQqBUqZ.jar", "big.jar", "P7dR8mSH.jar", "looks.jar"]);
  assert.equal((await call("GET", `/imports/${id}`)).data.state, "done");
  assert.equal((await call("PUT", `/imports/${id}/world`, bundle("old"))).status, 409);

  const [server] = [...fake.servers.values()] as [any];
  assert.equal(server.limits.memory, 4096);
  const properties = server.files.get("server.properties");
  for (const line of ["gamemode=creative", "difficulty=hard", "hardcore=false", "allow-flight=true", "online-mode=false", "white-list=true"]) assert.match(properties, new RegExp(`^${line}$`, "m"));
  assert.match(server.files.get("config/FabricProxy-Lite.toml"), /^secret = "s3cret"$/m);
  assert.match(server.files.get("whitelist.json"), /"Pal"/);
  const { mods: join } = (await steve("GET", `/worlds/${world.id}/instance`)).data;
  assert.deepEqual(join[1], { file: "gvQqBUqZ.jar", project: "gvQqBUqZ", version: "v-gvQqBUqZ", url: "https://cdn.modrinth.com/data/gvQqBUqZ/gvQqBUqZ.jar", sha512: sha1("gvQqBUqZ").padEnd(128, "0") });
  assert.equal(join.some((m: any) => m.project === "8dI2tmqs"), false);
  // Once it has run, the copy that was sent is no longer kept.
  app.transfers.tidy();
  assert.deepEqual(readdirSync(config.transferFolder), []);

  assert.equal((await call("POST", `/worlds/${world.id}/exports`)).status, 409);
  await call("POST", `/worlds/${world.id}/stop`);
  (app.worlds as any).settling.clear();
  await until(alex, "Sky Base", "asleep");
  assert.equal((await steve("POST", `/worlds/${world.id}/exports`)).status, 403);
  let copy = (await call("POST", `/worlds/${world.id}/exports`)).data;
  for (let i = 0; copy.state === "packing" && i < 100; i++) {
    await new Promise((r) => setTimeout(r, 10));
    copy = (await call("GET", `/exports/${copy.id}`)).data;
  }
  assert.equal(copy.state, "ready", copy.error);
  const file = (await call("GET", `/exports/${copy.id}/file`)).data;
  assert.equal(file.length, copy.bytes);
  assert.equal(createHash("sha512").update(file).digest("hex"), copy.sha512);
  assert.equal([...server.files.keys()].some((f) => f.includes("export")), false);
  assert.equal((await steve("GET", `/exports/${copy.id}`)).status, 404);

  // What the server was given: the host's own things are where servers keep them, and nothing odd is in it.
  const at = path.join(config.transferFolder, "sent.tar.gz");
  writeFileSync(at, file);
  const files = unpacked(at);
  assert.equal("world/session.lock" in files, false);
  assert.equal(files["world/region/r.0.0.mca"].length, 70000);
  assert.equal(files[`world/data/${"ü".repeat(90)}/file.dat`], "long");
  assert.doesNotMatch(files["world/level.dat"], /Player|XpLevel/);
  assert.match(files["world/level.dat"], /LevelName[^]*Time/);
  assert.match(files["world/playerdata/11111111-1111-4111-8111-111111111111.dat"], /XpLevel/);
  assert.equal(files["config/big.toml"], "a = 1");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM imports").get()!.n, 1);
});

test("an instance without mods makes a small world that says nothing about Fabric", async () => {
  const { app, fake, as, until } = await setup(DECK);
  const alex = await as("Alex", "1111");
  const call = await deck(app, app.auth.users()[0]!.id, "1111");
  const { id } = (await call("POST", "/imports", { ...PLAN, loader: null, loaderVersion: undefined })).data;
  assert.equal((await call("PUT", `/imports/${id}/world`, bundle("new"))).status, 200);
  const world = await until(alex, "Sky Base", "awake");
  assert.deepEqual(world.needs, { title: null, version: null, minecraft: "26.4.1", loader: "", mods: [] });
  const [server] = [...fake.servers.values()] as [any];
  assert.equal(server.limits.memory, 2048);
  assert.match(server.files.get("server.properties"), /^difficulty=easy$/m);
  assert.match(server.files.get("server.properties"), /^hardcore=true$/m);
  const seen = (await call("GET", `/worlds/${world.id}`)).data;
  assert.deepEqual([seen.loader, seen.minecraft], [null, "26.4.1"]);
  assert.deepEqual((await call("GET", `/worlds/${world.id}/instance`)).data.mods, []);

  // Deleted in Pelican and taken off the list: nothing of the move is left either.
  fake.servers.clear();
  await until(alex, "Sky Base", "missing");
  await alex("DELETE", `worlds/${world.id}`);
  assert.equal((await call("GET", `/imports/${id}`)).status, 404);
  app.transfers.tidy();
  assert.deepEqual(readdirSync(app.transfers.folder), []);
});

test("a Paper world is changed into one that single player can open", async () => {
  const at = join(temporary(), "x.tar");
  const tar = python(`
import io, sys, tarfile
with tarfile.open(mode="w|", fileobj=sys.stdout.buffer) as t:
  for name, body in [("world/data/minecraft/world_clocks.dat", b"old"), ("world/data/minecraft/scoreboard.dat", b"s"), ("world/level.dat", b"l"),
      ("world/dimensions/minecraft/overworld/data/minecraft/world_clocks.dat", b"new"), ("world/dimensions/minecraft/overworld/data/minecraft/world_gen_settings.dat", b"seed"),
      ("world/dimensions/minecraft/overworld/data/minecraft/raids.dat", b"r"), ("world/dimensions/minecraft/overworld/data/paper/metadata.dat", b"p"),
      ("world/dimensions/minecraft/the_end/data/minecraft/weather.dat", b"w"), ("world/dimensions/minecraft/the_end/paper-world.yml", b"y"), ("world/dimensions/minecraft/the_end/region/r.0.0.mca", b"R" * 3000)]:
    i = tarfile.TarInfo(name); i.size = len(body); t.addfile(i, io.BytesIO(body))
`);
  const out: Buffer[] = [];
  for await (const piece of fromPaper(Readable.from([tar]))) out.push(piece);
  writeFileSync(at, Buffer.concat(out));
  assert.deepEqual(unpacked(at), {
    "world/level.dat": "l", "world/data/minecraft/world_clocks.dat": "new", "world/data/minecraft/scoreboard.dat": "s", "world/data/minecraft/world_gen_settings.dat": "seed",
    "world/dimensions/minecraft/overworld/data/minecraft/raids.dat": "r", "world/dimensions/minecraft/the_end/region/r.0.0.mca": "R".repeat(3000),
  });
});

test("plans that can't work are refused before anything is sent", async () => {
  const { app } = await setup({ ...DECK, MAX_IMPORT_MB: "1" });
  const call = await deck(app, app.auth.users()[0]!.id, "1111");
  const refused = async (change: object, status: number, why: RegExp) => {
    const { status: got, data } = await call("POST", "/imports", { ...PLAN, ...change });
    assert.match(data.error ?? "", why);
    assert.equal(got, status);
  };
  const light = (await call("POST", "/imports", { ...PLAN, mods: sent("DOUdJVEm", "yacl", "gvQqBUqZ") })).data.mods;
  assert.deepEqual([light.server, light.playersOnly], [["Lithium"], ["Controlify", "YACL"]], "a library nobody on the server needs stays behind");
  await refused({ name: "" }, 400, /name first/);
  await refused({ minecraft: "26w01a" }, 400, /finished version/);
  await refused({ minecraft: "../x" }, 400, /Which Minecraft/);
  await refused({ loader: "quilt" }, 400, /Only Fabric/);
  await refused({ loaderVersion: "0.0.1" }, 400, /no Fabric 0.0.1/);
  await refused({ worldBytes: 2 ** 21 }, 413, /too big/);
  await refused({ mods: [{ file: "x", hash: "nope" }] }, 400, /list of mods/);
  const many = Array.from({ length: 500 }, (_, i) => ({ file: `${"m".repeat(60)}${i}.jar`, hash: "e".repeat(128) }));
  assert.equal((await call("POST", "/imports", { ...PLAN, mods: many })).status, 200);
  const other = await setup();
  assert.match((await (await deck(other.app, 1, "1111"))("POST", "/imports", PLAN)).data.error, /set up/);
});

test("only a whole, honest world gets through", async () => {
  const check = async (data: Buffer, max = 1 << 20) => {
    const out: Buffer[] = [];
    let level: any;
    for await (const piece of cleanArchive(Readable.from(data).pipe(createGunzip()), max, (l) => (level = l))) out.push(piece);
    const at = join(temporary(), "x.tar");
    writeFileSync(at, Buffer.concat(out));
    return { level, files: unpacked(at) };
  };
  for (const [kind, why] of [["empty", /no world/], ["junk", /can't be read/], ["link", /no links/], ["up", /odd name/], ["else", /Only the world/]] as const) {
    await assert.rejects(check(bundle(kind)), why);
  }
  await assert.rejects(check(bundle("old"), 50_000), /too big/);
  const { files, level } = await check(bundle("played"));
  assert.match(files["world/playerdata/11111111-1111-4111-8111-111111111111.dat"], /XpLevel/, "level.dat wins, as in single player");
  assert.equal(level.gamemode, "creative");
});

test("an upload that is refused early still gets its answer, and one that takes long isn't cut off", async () => {
  const { app } = await setup({ ...DECK, MAX_IMPORT_MB: "1" });
  const { token } = app.auth.pair(app.auth.users()[0]!.id, "1111", "x");
  const call = await deck(app, app.auth.users()[0]!.id, "1111");
  const { id } = (await call("POST", "/imports", PLAN)).data;
  // Sends 40 MB of noise in chunks with Python, like the Deck, and only then reads the answer.
  const run = `
import http.client, os, sys
c = http.client.HTTPConnection("127.0.0.1", int(sys.argv[1]), timeout=20)
c.request("PUT", "/api/deck/imports/" + sys.argv[2] + "/world", (os.urandom(1 << 20) for _ in range(40)), {"Authorization": "Bearer " + sys.argv[3], "Content-Type": "application/gzip"}, encode_chunked=False)
r = c.getresponse(); print(r.status, r.read().decode())
`;
  const said = await new Promise<string>((resolve) => execFile("python3", ["-I", "-c", run, String(app.port), id, token], (error, out, err) => resolve(out + (error ? err : ""))));
  assert.match(said, /^400 .*one piece/);

  // The game was started meanwhile, or the Wi-Fi went away.
  app.deck.quietMs = 100;
  for (const end of ["destroy", "wait"]) {
    const socket = connect(app.port, "127.0.0.1");
    socket.on("error", () => {});
    socket.write(`PUT /api/deck/imports/${id}/world HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nTransfer-Encoding: chunked\r\n\r\n`);
    socket.write(Buffer.concat([Buffer.from("64\r\n"), bundle("old").subarray(0, 100), Buffer.from("\r\n")]));
    await new Promise((r) => setTimeout(r, 50));
    if (end === "destroy") socket.destroy();
    else await new Promise((r) => socket.once("close", r));
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal((await call("GET", `/imports/${id}`)).data.state, "upload");
  assert.equal((await call("PUT", `/imports/${id}/world`, bundle("old"))).status, 200, "and then it still works");
});

/** Two hosts with room for one plain world each, and one sleeping, backed up world named Base on "big". */
async function twoHosts(timing: Partial<FakeOptions> = {}) {
  const all = await setup({ JOIN_DOMAIN: "mc.test", PROXY_TOKEN: "t", VELOCITY_SECRET: "s", DOODCRAFT_URL: "http://later:1" }, { nodes: 2, ...timing });
  const { app, as, until, fake, config, db } = all;
  config.hosts.push({ id: 1, name: "big", url: `${fake.url}/wings/1`, memory: 3000 }, { id: 2, name: "mini", url: `${fake.url}/wings/2`, memory: 2500 });
  app.hosts.freshMs = 0;
  app.moves.surelyOffMs = 0;
  const [alex, steve, parent] = [await as("Alex", "1111"), await as("Steve", "2222"), await as("Parent", "9999")];
  const { id } = (await alex("POST", "worlds", { name: "Base", template: "survival" })).data;
  await until(alex, "Base", "awake");
  const first = [...fake.servers.values()][0]!;
  first.files.set("world/castle", "built");
  const sleep = async (name: string) => {
    const world = (await parent("GET", "worlds")).data.worlds.find((w: any) => w.name === name);
    assert.equal((await parent("POST", `worlds/${world.id}/stop`)).status, 200);
    await until(parent, name, "asleep");
  };
  await sleep("Base");
  await app.backups.run();
  const show = async (call = parent) => (await call("GET", "worlds")).data.worlds.find((w: any) => w.name === "Base");
  /** The server that is Base now. */
  const current = () => fake.servers.get((db.prepare("SELECT pelican_id FROM worlds WHERE id = ?").get(id) as any).pelican_id)!;
  return { ...all, alex, steve, parent, id, first, sleep, show, current };
}

test("a world wakes on another host when its own is full, as it was, and can come back", async () => {
  const { fake, app, alex, steve, parent, id, until, first, sleep, show, current } = await twoHosts();
  assert.equal(first.node, 1, "made where there is most room");
  assert.equal((await show()).host, "big");
  assert.equal((await show(alex)).host, undefined);
  await steve("POST", "worlds", { name: "Other", template: "survival" });
  await until(steve, "Other", "awake");
  const other = [...fake.servers.values()][1]!;
  assert.equal(other.node, 1, "an asleep world takes no room");

  // Put in by a parent while it slept, so it is in no backup yet.
  first.files.set("world/datapacks/New.zip", "");
  first.activity.unshift({ id: "x", event: "server:file.uploaded", timestamp: new Date(Date.now() + 1000).toISOString() });
  first.activity.unshift({ id: "y", event: "server:file.read", timestamp: new Date(Date.now() + 2000).toISOString() });
  first.limits.memory = 2100; // chosen by hand, so it is kept
  const settled = () => (app.worlds as any).settling.clear(); // half a minute later
  settled();
  const before = (await show()).address;
  const answer = await alex("POST", `worlds/${id}/start`);
  assert.equal(answer.data.status, "moving", answer.data.error);
  assert.deepEqual(answer.data.actions, []);
  assert.equal((await alex("POST", `worlds/${id}/start`)).status, 409, "once is enough");
  const seen = new Set<string>();
  while (!seen.has("awake")) {
    await app.worlds.refresh();
    seen.add((await show()).status);
  }
  assert.deepEqual([...seen], ["moving", "waking", "awake"], "it never looks as if it had failed");
  const world = await show();
  assert.equal(world.host, "mini");
  assert.equal(world.address, before);
  const second = current();
  assert.equal(second.node, 2);
  assert.equal(second.files.get("world/castle"), "built");
  assert.ok(second.files.has("world/datapacks/New.zip"));
  assert.equal(second.limits.memory, 2100);
  assert.equal(first.state, "offline");
  assert.deepEqual([first.name, second.name], ["Base (old copy)", "Base"]);

  // Back again, into the server it had there.
  second.files.set("world/tower", "built");
  await sleep("Base");
  await sleep("Other");
  await parent("POST", `worlds/${(await parent("GET", "worlds")).data.worlds.find((w: any) => w.name === "Other").id}/start`);
  await until(parent, "Other", "awake");
  other.limits.memory = 100;
  second.limits.memory = 2900; // too big for mini now
  settled();
  const back = await alex("POST", `worlds/${id}/start`);
  assert.equal(back.data.status, "moving", back.data.error);
  assert.equal((await until(parent, "Base", "awake")).host, "big");
  assert.equal(current(), first);
  assert.equal(first.files.get("world/tower"), "built");
  assert.equal(fake.servers.size, 3);
});

test("deleting a world that has moved takes its old copy along, and leaves nothing on a host that is off", async () => {
  const { fake, app, db, alex, steve, parent, id, until, first, sleep, current } = await twoHosts();
  await steve("POST", "worlds", { name: "Other", template: "survival" });
  await until(steve, "Other", "awake");
  (app.worlds as any).settling.clear();
  assert.equal((await alex("POST", `worlds/${id}/start`)).data.status, "moving");
  assert.equal((await parent("POST", `worlds/${id}/name`, { name: "New" })).status, 409, "not while it moves");
  await until(parent, "Base", "awake");
  assert.equal((await parent("POST", `worlds/${id}/name`, { name: "New" })).status, 200);
  assert.deepEqual([first.name, current().name], ["New (old copy)", "New"]);
  await sleep("New");
  await app.backups.run();
  const remove = () => parent("POST", `worlds/${id}/delete`, { name: "New" });

  fake.off.add(1);
  await app.worlds.refreshAnew();
  assert.match((await remove()).data.error, /is off/);
  assert.equal(fake.servers.size, 3);
  fake.off.clear();
  await app.worlds.refreshAnew();

  // Only the old copy goes. Until it works, the world must stay whole, and not count on a backup that went with it.
  db.prepare("UPDATE world_backups SET newest = ? WHERE world_id = ?").run(`${first.uuid}/${first.backups[0]!.uuid}`, id);
  const main = current().id;
  fake.beforeReply = (route) => (route === `DELETE /api/application/servers/${main}` ? "drop" : undefined);
  assert.equal((await remove()).status, 502);
  fake.beforeReply = undefined;
  assert.deepEqual([...fake.servers.values()].map((s) => s.name), ["Other", "New"]);
  const left = app.worlds.get(id);
  assert.equal(left.newest, null);
  assert.notEqual(left.changed_at, null);
  assert.equal((await remove()).status, 200);
  assert.deepEqual([...fake.servers.values()].map((s) => s.name), ["Other"]);
});

test("with every host full, nothing moves", async () => {
  const { fake, alex, steve, id, until, show } = await twoHosts();
  await steve("POST", "worlds", { name: "One", template: "survival" });
  await until(steve, "One", "awake");
  await steve("POST", "worlds", { name: "Two", template: "survival" });
  await until(steve, "Two", "awake");
  assert.deepEqual([...fake.servers.values()].map((s) => s.node), [1, 1, 2]);
  const answer = await alex("POST", `worlds/${id}/start`);
  assert.equal(answer.status, 409);
  assert.match(answer.data.error, /Too many worlds are awake/);
  assert.equal((await show()).status, "asleep");
});

test("a sleeping world wakes elsewhere when its host is off, also for someone who joins", async () => {
  const { fake, app, config, alex, until, show } = await twoHosts();
  await alex("POST", "friends", { name: "Pal", uuid: "11111111-1111-4111-8111-111111111111", worlds: "all" });
  await app.worlds.refresh();
  fake.off.add(1);
  await app.worlds.refreshAnew();
  assert.equal((await show()).status, "asleep");
  const knock = () => app.worlds.join("base.mc.test", "11111111-1111-4111-8111-111111111111", "Pal");
  await assert.rejects(knock, /Base is moving to another computer. Try again in a minute/);
  await assert.rejects(knock, /is moving/);
  // The host that made the backup is off and there is no shared folder, so it can't be had.
  const world = await until(alex, "Base", "asleep");
  assert.match(world.note, /couldn't move to another computer/);

  // With the folder it can.
  const folder = temporary();
  const { uuid, backups } = [...fake.servers.values()][0]!;
  mkdirSync(join(folder, uuid));
  writeFileSync(join(folder, uuid, `${backups[0]!.uuid}.tar.gz`), JSON.stringify([...backups[0]!.files]));
  writeFileSync(join(folder, "secret"), "");
  const files = makeBackupFiles(folder);
  await new Promise<void>((r) => files.listen(0, "127.0.0.1", r));
  cleanup.push(() => files.close());
  const url = `http://127.0.0.1:${(files.address() as any).port}`;
  for (const path of ["/secret", "/", `/${uuid}/../secret`, `/${uuid}/%2e%2e/secret`, `/${uuid}`]) assert.equal((await fetch(url + path)).status, 404);
  config.backupFilesUrl = url;
  await assert.rejects(knock, /is moving/);
  const there = await until(alex, "Base", "awake");
  assert.equal(there.note, null);
  assert.equal((await knock()).port, 25570);
});

test("what was built after the last backup is only left behind if a parent says so, and is kept", async () => {
  const { fake, app, config, alex, parent, id, until, first, show, current, sleep } = await twoHosts();
  const folder = temporary();
  await alex("POST", `worlds/${id}/start`);
  await until(alex, "Base", "awake");
  first.files.set("world/moat", "dug");
  fake.off.add(1);
  await app.worlds.refresh();
  assert.deepEqual([(await show(alex)).status, (await show(alex)).canRescue], ["unknown", undefined]);
  assert.match((await show(alex)).note, /is off. Ask a parent/);
  assert.equal((await show()).canRescue, true);
  assert.equal((await alex("POST", `worlds/${id}/rescue`)).status, 403);
  app.moves.surelyOffMs = 60_000;
  assert.match((await parent("POST", `worlds/${id}/rescue`)).data.error, /may be restarting/);
  app.moves.surelyOffMs = 0;
  mkdirSync(join(folder, first.uuid));
  writeFileSync(join(folder, first.uuid, `${first.backups[0]!.uuid}.tar.gz`), JSON.stringify([...first.backups[0]!.files]));
  const files = makeBackupFiles(folder);
  await new Promise<void>((r) => files.listen(0, "127.0.0.1", r));
  cleanup.push(() => files.close());
  config.backupFilesUrl = `http://127.0.0.1:${(files.address() as any).port}`;
  assert.equal((await parent("POST", `worlds/${id}/rescue`)).data.status, "moving");
  await until(parent, "Base", "awake");
  assert.equal(current().files.get("world/moat"), undefined);
  assert.equal(current().files.get("world/castle"), "built");

  // The host is back and has started what ran before.
  fake.off.delete(1);
  assert.equal(first.state, "running");
  await app.worlds.refresh();
  await app.moves.tick();
  assert.equal(first.state, "stopping");
  while (first.state !== "offline") await new Promise((r) => setTimeout(r, 5));
  await app.moves.tick();
  const list = (await parent("GET", `worlds/${id}/backups`)).data;
  const left = list.filter((b: any) => b.left);
  assert.equal(left.length, 1);
  await app.moves.tick();
  assert.equal(first.backups.length, 2, "kept once");

  // A parent wants that one after all. It stays on the host it is on.
  assert.equal((await parent("POST", `worlds/${id}/backups/${left[0].id}`)).status, 409, "not while it is awake");
  await sleep("Base");
  const second = current();
  second.files.set("world/bridge", "built");
  await app.backups.run();
  assert.equal((await parent("POST", `worlds/${id}/backups/${left[0].id}`)).status, 200);
  assert.equal((await show()).status, "restoring");
  await until(parent, "Base", "asleep");
  assert.equal(current(), second);
  assert.equal(second.files.get("world/moat"), "dug");
  assert.equal(second.files.get("world/bridge"), undefined);
});

test("a move that fails leaves the world where it was, and one that is cut off goes on", async () => {
  const { fake, db, config, alex, parent, steve, id, until, first, current } = await twoHosts();
  await steve("POST", "worlds", { name: "Other", template: "survival" });
  await until(steve, "Other", "awake");
  fake.spoil = "install";
  assert.equal((await alex("POST", `worlds/${id}/start`)).data.status, "moving");
  const world = await until(parent, "Base", "asleep");
  assert.match(world.note, /couldn't move/);
  assert.equal(world.host, "big");
  assert.equal(current(), first);
  assert.equal(world.canRemove, false);

  // Doodcraft stops in the middle of the next try.
  fake.spoil = undefined;
  assert.equal((await alex("POST", `worlds/${id}/start`)).data.status, "moving");
  const row = (db.prepare("SELECT moving FROM world_backups WHERE world_id = ?").get(id) as any).moving;
  await until(parent, "Base", "awake");
  assert.equal(fake.servers.size, 3, "the half-made server is used again");
  const second = current();
  second.state = "offline";
  db.prepare("DELETE FROM world_copies").run();
  db.prepare("UPDATE worlds SET pelican_id = ?, pelican_uuid = ? WHERE id = ?").run(first.id, first.uuid, id);
  db.prepare("INSERT INTO world_copies (pelican_id, pelican_uuid, world_id) VALUES (?, ?, ?)").run(second.id, second.uuid, id);
  db.prepare("UPDATE world_backups SET moving = ? WHERE world_id = ?").run(row, id);
  const again = await startApp(db, config, 0, "127.0.0.1", new Players(fakeMojang), 5, 1, new Mods(fakeModrinth));
  cleanup.push(again.close);
  config.ownUrl = `http://127.0.0.1:${again.port}`;
  await until(parent, "Base", "awake");
  assert.equal(current(), second);
  assert.equal(fake.servers.size, 3);
});

test("the backup of a move is given out only while it moves", async () => {
  const { app, alex, steve, id, db, until } = await twoHosts({ installMs: 60 });
  await steve("POST", "worlds", { name: "Other", template: "survival" });
  await until(steve, "Other", "awake");
  await alex("POST", `worlds/${id}/start`);
  const move = () => JSON.parse((db.prepare("SELECT moving FROM world_backups WHERE world_id = ?").get(id) as any).moving);
  while (!move().checksum) await new Promise((r) => setTimeout(r, 2));
  const { secret } = move();
  const get = (s: string) => fetch(`http://127.0.0.1:${app.port}/api/transfers/${s}/backup`).then(async (r) => [r.status, await r.text()] as const);
  assert.equal((await get("0".repeat(64)))[0], 404);
  const [status, text] = await get(secret);
  assert.equal(status, 200);
  assert.match(text, /castle/);
  assert.doesNotMatch(JSON.stringify((await alex("GET", "worlds")).data), new RegExp(secret));
  await until(alex, "Base", "awake");
  assert.equal((await get(secret))[0], 404);
});

test("game hosts are only taken as they should be, and older databases still work", () => {
  const env = { PELICAN_URL: "http://p", PELICAN_APP_KEY: "a", PELICAN_CLIENT_KEY: "c", PELICAN_OWNER_ID: "1", ACCEPT_MINECRAFT_EULA: "true" };
  const proxy = { JOIN_DOMAIN: "mc.test", PROXY_TOKEN: "t", VELOCITY_SECRET: "s" };
  const [one, two] = ["1,big,http://10.0.0.2:8081,4096", "2,mini,http://10.0.0.3:8081/,8192"];
  assert.deepEqual(loadConfig(env).hosts, []);
  assert.equal(loadConfig({ ...env, GAME_HOSTS: one }).hosts[0]!.memory, 4096);
  assert.deepEqual(loadConfig({ ...env, ...proxy, DOODCRAFT_URL: "http://d", GAME_HOSTS: `${one} ${two}` }).hosts[1], { id: 2, name: "mini", url: "http://10.0.0.3:8081", memory: 8192 });
  assert.throws(() => loadConfig({ ...env, GAME_HOSTS: "big,1" }), /GAME_HOSTS must look like/);
  assert.throws(() => loadConfig({ ...env, GAME_HOSTS: `${one} ${one}` }), /same number twice/);
  assert.throws(() => loadConfig({ ...env, GAME_HOSTS: `${one} ${two}` }), /JOIN_DOMAIN/);
  assert.throws(() => loadConfig({ ...env, ...proxy, GAME_HOSTS: `${one} ${two}` }), /DOODCRAFT_URL/);

  const file = join(temporary(), "old.db");
  openDb(file).exec("ALTER TABLE world_backups DROP COLUMN newest; ALTER TABLE world_backups DROP COLUMN moving; DROP TABLE world_copies");
  const columns = openDb(file).prepare("SELECT name FROM pragma_table_info('world_backups')").all().map((c: any) => c.name);
  assert.ok(columns.includes("newest") && columns.includes("moving"));
});
