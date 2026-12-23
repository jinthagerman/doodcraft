import assert from "node:assert/strict";
import { createServer } from "node:net";
import { afterEach, test } from "node:test";
import { startApp } from "../src/app.ts";
import { Auth } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { type FakeOptions, startFakePelican } from "../src/fake-pelican.ts";
import { acceptVelocity, escapeProperty, mergeProperties } from "../src/templates.ts";
import { Pelican } from "../src/pelican.ts";
import { countPlayers } from "../src/ping.ts";
import { slugify, Worlds } from "../src/worlds.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});

async function setup(env: NodeJS.ProcessEnv = {}, timing: Partial<FakeOptions> = {}) {
  const fake = await startFakePelican({ appKey: "app", clientKey: "client", installMs: 20, startMs: 20, stopMs: 20, ...timing });
  const config = loadConfig({
    PELICAN_URL: fake.url, PELICAN_APP_KEY: "app", PELICAN_CLIENT_KEY: "client", PELICAN_OWNER_ID: "1",
    ACCEPT_MINECRAFT_EULA: "true", ...env,
  });
  const db = openDb(":memory:");
  const app = await startApp(db, config, 0, "127.0.0.1");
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
  const { app, fake, as } = await setup({ MAX_WORLDS_PER_KID: "2", MAX_AWAKE_MEMORY_MB: "4096" });
  const alex = await as("Alex", "1111");
  const replies = await Promise.all(["A1", "A2", "A3", "A4"].map((name) => alex("POST", "worlds", { name, template: "survival" })));
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 200, 409, 409]);
  assert.equal(fake.servers.size, 2);
  // Only one 3 GB world fits in 4 GB.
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
const FRIEND = "d2530e8d-249f-4e29-8a35-0d0bde0cb812";
const STRANGER = "00000000-0000-4000-8000-000000000000";

async function setupProxy(env: NodeJS.ProcessEnv = {}, timing: Partial<FakeOptions> = {}) {
  const all = await setup({ ...PROXY, ...env }, timing);
  const join = async (host: string, uuid: string, token = "token") => {
    const r = await fetch(`http://127.0.0.1:${all.app.port}/api/proxy/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ host, uuid }),
    });
    return { status: r.status, data: (await r.json()) as any };
  };
  const invite = (name: string) =>
    [...all.fake.servers.values()].find((s) => s.name === name)!.files.set("whitelist.json", JSON.stringify([{ uuid: FRIEND, name: "Pal" }]));
  return { ...all, join, invite };
}

test("joining wakes a world for someone on its whitelist and for nobody else", async () => {
  const { fake, as, until, join, invite } = await setupProxy();
  const alex = await as("Alex", "1111");
  const { id } = (await alex("POST", "worlds", { name: "Sky Base", template: "survival" })).data;
  assert.equal((await until(alex, "Sky Base", "awake")).address, "sky-base.mc.example");
  invite("Sky Base");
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

test("waking by joining respects the memory limit, and an unreadable whitelist lets nobody in", async () => {
  const { fake, as, until, join, invite } = await setupProxy({ MAX_AWAKE_MEMORY_MB: "4096" });
  const alex = await as("Alex", "1111");
  await alex("POST", "worlds", { name: "One", template: "survival" });
  await until(alex, "One", "awake");
  await alex("POST", "worlds", { name: "Two", template: "survival" });
  await until(alex, "Two", "asleep");
  invite("Two");
  assert.match((await join("two.mc.example", FRIEND)).data.error, /Too many worlds/);
  invite("One");
  fake.beforeReply = (route) => (route.includes("/files/") ? "drop" : undefined);
  assert.equal((await join("one.mc.example", FRIEND)).status, 502);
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
  await alex("POST", "worlds", { name: "Base", template: "survival" });
  await until(alex, "Base", "awake");
  invite("Base");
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
  await worlds.join("base.mc.example", FRIEND);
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

test("text helpers", () => {
  assert.equal(slugify("Sam's Épic World!!"), "sams-epic-world");
  assert.equal(mergeProperties("#hi\na=1\r\nb = 2\n", { b: "3", c: "4" }), "#hi\na=1\nb=3\nc=4\n");
  assert.equal(mergeProperties("", { a: "1" }), "a=1\n");
  assert.equal(escapeProperty("a\\é"), "a\\\\\\u00e9");
});
