import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { startApp } from "../src/app.ts";
import { Auth } from "../src/auth.ts";
import { thin } from "../src/backups.ts";
import { loadConfig } from "../src/config.ts";
import { copyDatabases } from "../src/copy-databases.ts";
import { openDb } from "../src/db.ts";
import { type FakeOptions, startFakePelican } from "../src/fake-pelican.ts";
import { acceptVelocity, escapeProperty, mergeProperties } from "../src/templates.ts";
import { type Backup, Pelican } from "../src/pelican.ts";
import { COBBLEMON, LOADERS } from "../src/modpacks.ts";
import { countPlayers } from "../src/ping.ts";
import { Players } from "../src/players.ts";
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

async function setup(env: NodeJS.ProcessEnv = {}, timing: Partial<FakeOptions> = {}) {
  const fake = await startFakePelican({ appKey: "app", clientKey: "client", installMs: 20, startMs: 20, stopMs: 20, backupMs: 20, ...timing });
  const config = loadConfig({
    PELICAN_URL: fake.url, PELICAN_APP_KEY: "app", PELICAN_CLIENT_KEY: "client", PELICAN_OWNER_ID: "1",
    ACCEPT_MINECRAFT_EULA: "true", ...env,
  });
  const db = openDb(":memory:");
  const app = await startApp(db, config, 0, "127.0.0.1", new Players(fakeMojang), 5, 1);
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
  const worlds = new Worlds(db, new Pelican(config), config, () => now, async (host, port) => {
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
  server.activity.unshift({ id: "a", event: "server:backup.restore-failed" });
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
    return { uuid: `${hoursAgo}`, name: "Doodcraft: automatic", is_successful: true, is_locked: false, bytes: 1, created_at: at, completed_at: at, ...more };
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
