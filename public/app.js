const app = document.getElementById("app");
const notice = document.getElementById("notice");
const STATUS = {
  building: "Being built", asleep: "Asleep", waking: "Waking up", awake: "Awake",
  stopping: "Going to sleep", failed: "Didn't work", missing: "Gone", unknown: "Not sure",
  restoring: "Going back", broken: "Needs a parent", moving: "Moving",
};
const HINT = {
  building: "This takes a minute or two. It wakes up by itself when it's done.",
  failed: "Something went wrong while building it. Ask a parent to look in Pelican.",
  missing: "Its server was deleted in Pelican.",
  moving: "It's moving to another computer, because its own is full or off. It wakes up there in a minute or two.",
  restoring: "It is being put back to an older backup.",
  broken: "Going back to a backup didn't work. A parent can try again or pick another one under Backups.",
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

// ---- the bar at the top ----

function header(me, page) {
  const tab = (id, label, show) =>
    el("button", { "aria-current": page === id ? "page" : "false", onclick: (e) => press(e.currentTarget, show) }, label);
  const friends = tab("friends", "Friends", showFriends);
  const bar = el("div", {},
    el("div", { className: "row between" },
      el("h1", { textContent: "Doodcraft" }),
      el("button", {
        textContent: `Not ${me.name}?`,
        onclick: (e) => press(e.currentTarget, async () => {
          await api("POST", "logout");
          await showPeople();
        }),
      })),
    el("nav", { className: "row" }, tab("worlds", "Worlds", showHome), friends));
  return { bar, setWaiting: (n) => (friends.textContent = n ? `Friends (${n} waiting)` : "Friends") };
}

// ---- worlds ----

async function showHome() {
  const me = await api("GET", "me");
  const { bar, setWaiting } = header(me, "worlds");
  const list = el("div");
  const offline = el("p", { className: "card failed", hidden: true, textContent: "Can't reach the server computer. Worlds may be out of date." });
  const cards = new Map();

  const load = async () => {
    const { worlds, reachable, waiting } = await api("GET", "worlds");
    setWaiting(waiting);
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

  app.replaceChildren(...[
    bar,
    me.account ? null : el("section", { className: "card", style: "margin-top: 20px" },
      el("p", { textContent: "Worlds only let in people they know. Add your Minecraft name so you can join." }),
      el("button", { className: "main", textContent: "Add my Minecraft name", onclick: (e) => press(e.currentTarget, showFriends) })),
    el("h2", { textContent: "Worlds" }), offline, list, empty,
    el("h2", { textContent: "Make a new world" }), createForm(me.templates, load),
  ].filter(Boolean));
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
  if (world.backup) buttons.push(el("button", { textContent: "Backups", onclick: (e) => press(e.currentTarget, () => showBackups(world)) }));
  if (world.canChange) buttons.push(el("button", { textContent: "Settings", onclick: (e) => press(e.currentTarget, () => showSettings(world)) }));
  if (world.canRescue) {
    buttons.push(sureButton("Go on from the last backup", "Really leave the rest behind?", async () => {
      await api("POST", `worlds/${world.id}/rescue`);
      await reload();
    }));
  }
  if (world.canRemove) buttons.push(act("Take off the list", "DELETE", `worlds/${world.id}`));
  return el("section", { className: "card", tabIndex: -1 },
    el("div", { className: "row between" },
      el("h3", { textContent: world.name }),
      el("span", { className: `status ${world.status}`, textContent: STATUS[world.status] })),
    el("p", { className: "soft", textContent: `${world.template} · made by ${world.owner}${world.host ? ` · on ${world.host}` : ""}` }),
    world.needs ? needs(world.needs) : null,
    world.backup ? el("p", { className: "soft", textContent: world.backup.at ? `Last backup: ${when(world.backup.at)}` : "Not backed up yet" }) : null,
    world.backup?.failed ? el("p", { className: "failed", textContent: "The last try at a backup didn't work. Look in Pelican if this stays." }) : null,
    HINT[world.status] ? el("p", { textContent: HINT[world.status] }) : null,
    world.note ? el("p", { className: "failed", textContent: world.note }) : null,
    world.canRescue ? el("p", { className: "soft", textContent: "Turn that computer back on, or go on from the last backup on another one. The rest is kept, and shows up under Backups once it is back on." }) : null,
    world.address && world.status === "awake"
      ? el("p", {}, "Join in Minecraft: ", el("code", { textContent: world.address })) : null,
    buttons.length ? el("div", { className: "row", style: "margin-top: 12px" }, ...buttons) : null,
  );
}

/** What to have in Prism to join a world that needs something. */
function needs({ title, version, minecraft, loader, mods }) {
  if (title) return el("p", { className: "soft" }, "To join, get ", el("strong", { textContent: `${title} ${version}` }), " in Prism (under Modrinth).");
  const what = el("strong", { textContent: `Minecraft ${minecraft}${loader ? ` with ${loader}` : ""}` });
  if (!mods?.length) return el("p", { className: "soft" }, "To join, use ", what, ".");
  return el("details", { className: "soft" },
    el("summary", {}, "To join, use ", what, ` and the same mods (${mods.length})`),
    el("p", { textContent: mods.join(", ") }));
}

const when = (at) => new Date(at).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

// ---- backups, for parents ----

async function showBackups({ id }) {
  const [me, { worlds }, backups] = await Promise.all([api("GET", "me"), api("GET", "worlds"), api("GET", `worlds/${id}/backups`)]);
  const world = worlds.find((w) => w.id === id);
  if (!world) return showHome();
  const { bar } = header(me, "backups");
  const ready = world.status === "asleep" || world.status === "broken";
  clearInterval(poll);
  app.replaceChildren(
    bar,
    el("h2", { textContent: `Backups of ${world.name}` }),
    el("p", { textContent: "Going back undoes everything built since then, for everyone. How the world is now is backed up first." }),
    ...(ready ? [] : [el("p", { className: "card", textContent: "Put the world to sleep before going back." })]),
    ...backups.map((b) => {
      const go = sureButton("Go back to this", "Really go back?", async () => {
        say("Getting ready. This can take a minute.");
        await api("POST", `worlds/${id}/backups/${b.id}`);
        await showHome();
        say(`${world.name} is going back to ${when(b.at)}.`);
      });
      go.hidden = !ready;
      return el("section", { className: "card row between" },
        el("div", {}, el("h3", { textContent: when(b.at) }),
          el("p", { className: "soft", textContent: `${b.before ? "Made before going back · " : ""}${b.left ? "Left on the other computer when it went off · " : ""}${Math.ceil(b.bytes / 1e6)} MB` })),
        go);
    }),
    ...(backups.length ? [] : [el("p", { className: "soft", textContent: "None yet. The first one is made when the world goes to sleep." })]),
  );
}

// ---- rename and delete, for parents ----

async function showSettings({ id }) {
  const [me, { worlds }] = await Promise.all([api("GET", "me"), api("GET", "worlds")]);
  const world = worlds.find((w) => w.id === id);
  if (!world) return showHome();
  const { bar } = header(me, "settings");
  const gone = ["asleep", "failed", "broken", "missing"].includes(world.status);
  clearInterval(poll);

  const name = el("input", { id: "new-name", maxLength: 24, required: true, autocomplete: "off", value: world.name });
  const rename = el("button", { className: "main", textContent: "Rename" });
  const typed = el("input", { id: "delete-name", maxLength: 24, required: true, autocomplete: "off" });
  const remove = el("button", { className: "danger", textContent: "Delete for good" });
  const form = (button, task, ...inside) => el("form", { onsubmit: (e) => (e.preventDefault(), press(button, task)) }, ...inside, el("div", { style: "margin-top: 16px" }, button));

  app.replaceChildren(
    bar,
    el("h2", { textContent: `Settings of ${world.name}` }),
    el("section", { className: "card" }, form(rename, async () => {
      const now = await api("POST", `worlds/${id}/name`, { name: name.value });
      await showHome();
      say(`It is called ${now.name} now.`);
    },
      el("label", { htmlFor: "new-name", textContent: "Name" }), name,
      el("p", { className: "soft", textContent: "The address changes with it. The old address keeps working." }))),
    el("h2", { textContent: "Delete this world" }),
    el("section", { className: "card" }, gone
      ? form(remove, async () => {
        say("Deleting. This can take a minute.");
        await api("POST", `worlds/${id}/delete`, { name: typed.value });
        await showHome();
        say(`${world.name} is deleted.`);
      },
        el("p", { className: "failed", textContent: "This deletes everything built in it and all of its backups. Nobody can bring it back." }),
        el("label", { htmlFor: "delete-name", textContent: `Type ${world.name} to delete it` }), typed)
      : el("p", { textContent: "Put the world to sleep first." })),
  );
}

// ---- friends ----

/** The front of a player's head, cut out of their skin. */
function face(player) {
  const node = el("span", { className: "face", "aria-hidden": "true", textContent: player.name[0] });
  const skin = new Image();
  skin.onload = () => {
    const canvas = el("canvas", { width: 8, height: 8 });
    const draw = canvas.getContext("2d", { willReadFrequently: true });
    // The hat goes on top of the head. Old skins have a solid block there when there is no hat.
    draw.drawImage(skin, 40, 8, 8, 8, 0, 0, 8, 8);
    const solid = draw.getImageData(0, 0, 8, 8).data.every((value, i) => i % 4 !== 3 || value === 255);
    if (solid && skin.height === 32) draw.clearRect(0, 0, 8, 8);
    draw.globalCompositeOperation = "destination-over";
    draw.drawImage(skin, 8, 8, 8, 8, 0, 0, 8, 8);
    node.replaceChildren(canvas);
  };
  skin.src = `/api/skins/${player.uuid}`;
  return node;
}

const person = (player, ...more) => el("div", { className: "row" }, face(player), el("div", {}, el("h3", { textContent: player.name }), ...more));

/** A button that has to be pressed twice. */
function sureButton(label, sure, task) {
  let armed;
  return el("button", {
    textContent: label,
    onclick: (e) => {
      const button = e.currentTarget;
      if (armed) return press(button, task);
      armed = true;
      button.textContent = sure;
      setTimeout(() => ((armed = false), (button.textContent = label)), 4000);
    },
  });
}

/** Pick all worlds or some. value() is what the API wants. */
function worldPicker(choices, now) {
  const box = (label, checked, onchange) => {
    const input = el("input", { type: "checkbox", checked, onchange });
    return { input, node: el("label", { className: "check" }, input, label) };
  };
  const some = choices.map((w) => ({ id: w.id, ...box(w.name, now !== "all" && now.includes(w.id), () => (all.input.checked = false)) }));
  const all = box("All my worlds, and new ones too", now === "all", () => {
    if (all.input.checked) for (const s of some) s.input.checked = false;
  });
  return {
    node: el("fieldset", {}, el("legend", { textContent: "Which worlds can they join?" }), all.node, ...some.map((s) => s.node)),
    value: () => (all.input.checked ? "all" : some.filter((s) => s.input.checked).map((s) => s.id)),
  };
}

/** Type a name, see who it is, then confirm. */
function findPlayer(label, confirm) {
  const id = `find-${label.length}`;
  const name = el("input", { id, maxLength: 16, required: true, autocomplete: "off", autocapitalize: "off", spellcheck: false });
  const go = el("button", { textContent: "Find" });
  const found = el("div");
  return el("div", {},
    el("form", {
      onsubmit: (e) => {
        e.preventDefault();
        found.replaceChildren();
        press(go, async () => {
          const player = await api("POST", "players", { name: name.value });
          found.replaceChildren(confirm(player));
          found.querySelector("button, input")?.focus();
        });
      },
    }, el("label", { htmlFor: id, textContent: label }), el("div", { className: "row" }, name, go)),
    found);
}

async function showFriends() {
  const [me, data] = await Promise.all([api("GET", "me"), api("GET", "friends")]);
  const parent = me.role === "parent";
  const { bar, setWaiting } = header(me, "friends");
  clearInterval(poll);
  /** Do something, then show the page again. */
  const then = (method, path, body, message) => async () => {
    await api(method, path, body?.());
    await showFriends();
    if (message) say(message);
  };
  const button = (label, main, task) => el("button", { textContent: label, className: main ? "main" : "", onclick: (e) => press(e.currentTarget, task) });

  const knocks = data.knocks.map((k) => {
    const path = `knocks/${k.worldId}/${k.uuid}`;
    const where = `wants to join ${k.world}${parent ? `, ${k.owner}'s world` : ""}`;
    return el("section", { className: "card" },
      person(k,
        el("p", { className: "soft", textContent: where }),
        k.asked ? el("p", { textContent: parent ? `${k.owner} asked you to let them in.` : "Waiting for a parent to say yes." }) : null),
      el("div", { className: "row", style: "margin-top: 12px" },
        ...(parent ? [button("Let them in", true, then("POST", `${path}/allow`, null, `${k.name} can join ${k.world} now.`))]
          : k.asked ? [] : [button("Ask a parent", true, then("POST", `${path}/ask`))]),
        button("Ignore", false, then("POST", `${path}/dismiss`))));
  });

  const friends = data.friends.map((f) => {
    const names = f.worlds === "all" ? "All worlds" : f.choices.filter((c) => f.worlds.includes(c.id)).map((c) => c.name).join(", ") || "No worlds";
    const edit = el("div");
    return el("section", { className: "card" },
      person(f, el("p", { className: "soft", textContent: parent ? `${f.owner}'s friend · ${names}` : names })),
      el("div", { className: "row", style: "margin-top: 12px" },
        button("Change worlds", false, async () => {
          if (edit.firstChild) return edit.replaceChildren();
          const picker = worldPicker(f.choices, f.worlds);
          edit.replaceChildren(picker.node, button("Save", true, then("POST", `friends/${f.id}`, () => ({ worlds: picker.value() }), "Saved.")));
        }),
        sureButton("Remove", "Really remove?", then("DELETE", `friends/${f.id}`, null, `${f.name} can't join any more.`))),
      edit);
  });

  const addFriend = findPlayer("Your friend's Minecraft name", (player) => {
    const picker = worldPicker(data.choices, "all");
    return el("section", { className: "card", style: "margin-top: 16px" },
      person(player, el("p", { className: "soft", textContent: "Is this your friend?" })),
      picker.node,
      button("Yes, add them", true, then("POST", "friends", () => ({ ...player, worlds: picker.value() }), `${player.name} is on your list!`)));
  });
  const setAccount = findPlayer(data.account ? "Use a different account" : "Your Minecraft name", (player) =>
    el("section", { className: "card", style: "margin-top: 16px" },
      person(player), el("div", { style: "margin-top: 12px" }, button("Yes, that's me", true, then("POST", "account", () => player, `Hi ${player.name}!`)))));

  app.replaceChildren(...[
    bar,
    ...(knocks.length ? [el("h2", { textContent: "Tried to join" }), ...knocks] : []),
    el("h2", { textContent: parent ? "Everyone's friends" : "Your friends" }),
    ...friends,
    friends.length ? null : el("p", { className: "soft", textContent: "Nobody yet." }),
    el("h2", { textContent: "Add a friend" }), addFriend,
    el("h2", { textContent: "You in Minecraft" }),
    data.account ? el("section", { className: "card" }, person(data.account, el("p", { className: "soft", textContent: "You can join every world." }))) : null,
    setAccount,
    ...(data.family.length ? [
      el("h2", { textContent: "The family's accounts" }),
      ...data.family.map((f) => el("section", { className: "card row between" },
        person(f, el("p", { className: "soft", textContent: `${f.person} · can join every world` })),
        sureButton("Remove", "Really remove?", then("DELETE", `account/${f.id}`)))),
    ] : []),
  ].filter(Boolean));
  setWaiting(parent ? knocks.length : data.knocks.filter((k) => !k.asked).length);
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
