const app = document.getElementById("app");
const notice = document.getElementById("notice");
const STATUS = {
  building: "Being built", asleep: "Asleep", waking: "Waking up", awake: "Awake",
  stopping: "Going to sleep", failed: "Didn't work", missing: "Gone", unknown: "Not sure",
};
const HINT = {
  building: "This takes a minute or two. It wakes up by itself when it's done.",
  failed: "Something went wrong while building it. Ask a parent to look in Pelican.",
  missing: "Its server was deleted in Pelican.",
};
const ACTION = { start: "Wake up", stop: "Put to sleep", restart: "Restart" };

/** Make an element. Text is always set as text, so names can never become HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((c) => c != null));
  return node;
}

let noticeTimer;
function say(text) {
  notice.textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (notice.textContent = ""), 6000);
}

async function api(method, path, body) {
  let response;
  try {
    response = await fetch(`/api/${path}`, {
      method,
      headers: method === "GET" ? {} : { "Content-Type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    throw new Error("Can't reach Doodcraft. Check the network.");
  }
  const data = await response.json();
  if (response.ok) return data;
  if (response.status === 401 && path !== "login") showPeople();
  throw new Error(data.error);
}

/** Run something from a button, once at a time, and show what went wrong. */
async function press(button, task) {
  button.disabled = true;
  try {
    await task();
  } catch (e) {
    say(e.message);
  } finally {
    button.disabled = false;
  }
}

// ---- signing in ----

let poll;
async function showPeople() {
  clearInterval(poll);
  const people = await api("GET", "people");
  app.replaceChildren(
    el("h1", { textContent: "Who's playing?" }),
    el("p", { textContent: "Nobody has been added yet. Ask a parent.", hidden: people.length > 0 }),
    el("div", { className: "tiles", style: "margin-top: 20px" },
      ...people.map((p) => el("button", { className: "tile", textContent: p.name, onclick: () => showPin(p) }))),
  );
  app.querySelector("button")?.focus();
}

function showPin(person) {
  const pin = el("input", { id: "pin", type: "password", inputMode: "numeric", autocomplete: "off", maxLength: 8, required: true });
  const go = el("button", { className: "main", textContent: "Go" });
  app.replaceChildren(
    el("h1", { textContent: `Hi ${person.name}!` }),
    el("form", {
      onsubmit: (e) => {
        e.preventDefault();
        press(go, async () => {
          try {
            await api("POST", "login", { user: person.id, pin: pin.value });
          } catch (error) {
            pin.value = "";
            pin.focus();
            throw error;
          }
          await showHome();
        });
      },
    },
      el("label", { htmlFor: "pin", textContent: "Your PIN" }),
      pin,
      el("div", { className: "row", style: "margin-top: 16px" },
        go, el("button", { type: "button", textContent: "Back", onclick: () => showPeople().catch((e) => say(e.message)) })),
    ),
  );
  pin.focus();
}

// ---- worlds ----

async function showHome() {
  const me = await api("GET", "me");
  const list = el("div");
  const offline = el("p", { className: "card failed", hidden: true, textContent: "Can't reach the server computer. Worlds may be out of date." });
  const cards = new Map();

  const load = async () => {
    const { worlds, reachable } = await api("GET", "worlds");
    offline.hidden = reachable;
    for (const [id, card] of cards) {
      if (!worlds.some((w) => w.id === id)) {
        card.node.remove();
        cards.delete(id);
      }
    }
    worlds.forEach((world, i) => {
      const known = cards.get(world.id);
      const key = JSON.stringify(world);
      // Only touch cards that changed, so a controller does not lose its place.
      if (known?.key !== key) {
        const node = worldCard(world, load);
        const focused = known?.node.contains(document.activeElement);
        if (known) known.node.replaceWith(node);
        cards.set(world.id, { key, node });
        if (focused) (node.querySelector("button") ?? node).focus();
      }
      const { node } = cards.get(world.id);
      if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null);
    });
    empty.hidden = worlds.length > 0;
  };
  const empty = el("p", { className: "soft", textContent: "No worlds yet. Make the first one below!", hidden: true });

  app.replaceChildren(
    el("div", { className: "row between" },
      el("h1", { textContent: "Doodcraft" }),
      el("button", {
        textContent: `Not ${me.name}?`,
        onclick: (e) => press(e.currentTarget, async () => {
          await api("POST", "logout");
          await showPeople();
        }),
      })),
    el("h2", { textContent: "Worlds" }), offline, list, empty,
    el("h2", { textContent: "Make a new world" }), createForm(me.templates, load),
  );
  clearInterval(poll);
  poll = setInterval(() => {
    if (!document.hidden) load().catch(() => (offline.hidden = false));
  }, 4000);
  await load();
}

function worldCard(world, reload) {
  const act = (label, method, path, main) =>
    el("button", {
      textContent: label,
      className: main ? "main" : "",
      onclick: (e) => press(e.currentTarget, async () => {
        await api(method, path);
        await reload();
      }),
    });
  const buttons = world.actions.map((a) => act(ACTION[a], "POST", `worlds/${world.id}/${a}`, a === "start"));
  if (world.canRemove) buttons.push(act("Take off the list", "DELETE", `worlds/${world.id}`));
  return el("section", { className: "card", tabIndex: -1 },
    el("div", { className: "row between" },
      el("h3", { textContent: world.name }),
      el("span", { className: `status ${world.status}`, textContent: STATUS[world.status] })),
    el("p", { className: "soft", textContent: `${world.template} · made by ${world.owner}` }),
    HINT[world.status] ? el("p", { textContent: HINT[world.status] }) : null,
    world.address && world.status === "awake"
      ? el("p", {}, "Join in Minecraft: ", el("code", { textContent: world.address })) : null,
    buttons.length ? el("div", { className: "row", style: "margin-top: 12px" }, ...buttons) : null,
  );
}

function createForm(templates, reload) {
  let picked = templates[0].id;
  const tiles = templates.map((t) =>
    el("button", {
      type: "button", className: "tile", "aria-pressed": String(t.id === picked),
      onclick: (e) => {
        picked = t.id;
        for (const tile of tiles) tile.setAttribute("aria-pressed", String(tile === e.currentTarget));
      },
    }, t.title, el("span", { className: "soft", textContent: t.blurb })));
  const name = el("input", { id: "name", maxLength: 24, required: true, autocomplete: "off" });
  const go = el("button", { className: "main", textContent: "Create world" });
  return el("form", {
    onsubmit: (e) => {
      e.preventDefault();
      press(go, async () => {
        const world = await api("POST", "worlds", { name: name.value, template: picked });
        name.value = "";
        say(`${world.name} is being built!`);
        await reload();
      });
    },
  },
    el("div", { className: "tiles" }, ...tiles),
    el("label", { htmlFor: "name", textContent: "Name your world" }), name,
    el("div", { style: "margin-top: 16px" }, go));
}

try {
  await showHome();
} catch (e) {
  if (e.message !== "Sign in first.") say(e.message);
}
