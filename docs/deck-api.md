# Doodcraft's API for Prism Deck

The contract between doodcraft (the server side) and Prism Deck (the [Decky plugin](https://github.com/jinthagerman/prism-deck)).
**This file is the source of truth.** Doodcraft's session owns everything above "Requests from Prism Deck". Prism Deck's
session writes only below that heading. Doodcraft answers there too, and changes the contract above when something is agreed.

API version: **1**. Status of each part is under [Status](#status).

## What it is for

1. See worlds, wake them, and join them from the Steam Machine.
2. **Move game to cloud:** turn a single-player world in a Prism instance into a doodcraft world, with its mods.
3. Bring a doodcraft world back to the Deck.

## Basics

- Base address: whatever the user enters, for example `http://192.168.1.10:8080` (the NAS) or `http://localhost:8080` (dev).
- Plain HTTP, home network only. **Away from home this API can't be reached**, but joining still works, and wakes the world.
- Requests and replies are JSON unless said otherwise. Send `Content-Type: application/json` on every `POST` and `DELETE`,
  with `{}` when there is nothing to say.
- Errors: status 4xx or 5xx with `{"error": "A sentence for the person."}`. It is written to be shown as it is.
- `401` means the token is no longer good (or, when pairing, that the PIN is wrong). Pair again.
- Ignore fields you don't know. New ones may appear without a new version.
- Times are milliseconds since 1970. Sizes are bytes.

### Pairing

| | |
|---|---|
| `GET /api/deck` | No token. `{"doodcraft": true, "api": 1, "people": [{"id": 1, "name": "Alex"}], "canImport": true}` |
| `POST /api/deck/pair` | No token. `{"user": 1, "pin": "1234", "device": "Steam Machine"}` → `{"token": "…", "user": {"id", "name", "role"}}` |
| `POST /api/deck/unpair` | Forgets this token. |

Send the token as `Authorization: Bearer <token>` everywhere else. It works only under `/api/deck/`, lasts until it has gone
unused for a year, and stops when that person's PIN is changed. After 5 wrong PINs doodcraft answers `429` for a while.

A token stands for one person, so keep one per Steam account. Store it readable by the user only. Don't store the PIN.
`role` is `kid` or `parent`.

### Who am I

`GET /api/deck/me` →

```json
{
  "id": 1, "name": "Alex", "role": "kid",
  "account": {"uuid": "…", "name": "AlexMC"},
  "friends": [{"uuid": "…", "name": "Pal"}],
  "worlds": {"mine": 1, "most": 3}
}
```

`account` is their Minecraft account, or `null`. **Without one they can't join any world.** Offer to set it with
`POST /api/deck/account` `{"name": "AlexMC"}` → `{"uuid", "name"}`; doodcraft checks it with Mojang.
`worlds.most` is `null` for parents.

## Worlds

| | |
|---|---|
| `GET /api/deck/worlds` | `{"reachable": true, "worlds": [World]}`. `reachable: false`: the game host is not answering. |
| `GET /api/deck/worlds/:id` | `World` |
| `POST /api/deck/worlds/:id/start` | Wake. Anyone may. → `World` |
| `POST /api/deck/worlds/:id/stop`, `…/restart` | Its owner or a parent. → `World` |
| `GET /api/deck/worlds/:id/instance` | What a Prism instance needs to join it. See below. |

```json
{
  "id": 7, "name": "Sky Base", "owner": "Alex", "mine": true,
  "status": "asleep",
  "address": "sky-base.mc.example.com",
  "oldAddresses": [],
  "actions": ["start"],
  "minecraft": "26.4.1", "loader": "fabric",
  "canExport": true
}
```

- `status`: `building`, `asleep`, `waking`, `awake`, `stopping`, `failed`, `missing` (deleted in Pelican), `unknown`,
  `restoring`, `broken`, `moving` (to another game host; it wakes there by itself in a minute or two). Treat a new one as `unknown`.
- `actions`: exactly the buttons to show, out of `start`, `stop`, `restart`.
- `loader`: `fabric`, `neoforge`, or `null` for a plain world, also one moved from an instance without a loader. A plain world
  can be joined from any instance with the same `minecraft` version. `minecraft` is `null` while doodcraft doesn't know it yet.
- `address` can include a port. It is `null` until the world has one. It changes when a parent renames the world.
- `oldAddresses`: what it was before, if it was renamed. They keep working, and never come to mean another world.
- Poll every 4 seconds or slower, and only while the page is open.

### Joining

Start the right Prism instance with `--server <address>`. **Joining wakes the world**, so waking first is not needed, but it
hides the wait: a plain world wakes in about 10 seconds and a modded one in about 25, close to the 30 after which Minecraft
gives up. For the smoothest join: `POST …/start` if `asleep`, start Minecraft right away, and let it connect.
Do not ping `address` to see whether a world is awake: the proxy answers for all of them. Use `status`.

`GET /api/deck/worlds/:id/instance` →

```json
{
  "minecraft": "26.4.1", "loader": "fabric", "loaderVersion": "0.20.1",
  "pack": null,
  "mods": [{"file": "lithium.jar", "project": "gvQqBUqZ", "version": "…", "url": "https://cdn.modrinth.com/…", "sha512": "…"}]
}
```

- A world that came from a Deck lists the mods it runs that players may need too. The Deck adds its own (Controlify, Sodium, …).
- A modpack world has `"pack": {"title", "version", "url", "sha512"}` (a Modrinth `.mrpack`) and `mods: []`. Everyone needs
  that whole pack. `loaderVersion` is then `null`, because the pack says it. `url` and `sha512` are `null` for worlds made
  before this API.
- A plain world has `loader`, `loaderVersion` and `pack` `null`, and `mods: []`.

## Move game to cloud

Doodcraft makes a new world on a Fabric or NeoForge server with the same Minecraft version, loader version and mods. An
instance without a loader also gets a Fabric server, which plain Minecraft can join.

**The mods themselves are not uploaded.** The Deck sends their hashes; doodcraft finds them on Modrinth and the server downloads
them there, checked by SHA-512. That way nothing unknown runs on the game host. Mods that aren't on Modrinth are left out,
and the reply says so.

### 1. Ask for a plan

`POST /api/deck/imports`

```json
{
  "name": "Sky Base",
  "minecraft": "26.4.1",
  "loader": "fabric", "loaderVersion": "0.20.1",
  "worldBytes": 734003200,
  "mods": [{"file": "lithium-fabric-0.30.jar", "hash": "<sha1 or sha512, hex>"}],
  "players": ["Pal"]
}
```

- `name`: at most 24 characters. `minecraft`: a release, no snapshots.
- `loader`: `fabric`, `neoforge` or `null`. With `null`, leave out `loaderVersion` and `mods`.
- `mods`: the **enabled** ones only (no `.disabled`), at most 500. Doodcraft leaves out what only players need, such as Sodium and
  Controlify.
- `worldBytes`: unpacked size of everything that will be sent.
- `players`: optional, at most 30 Minecraft names to let in, like adding friends on the page. The family can always join.
  The people in `me.friends` are good suggestions.

→

```json
{
  "id": "…", "state": "upload", "name": "Sky Base", "expires": 1798300000000,
  "mods": {
    "server": ["Lithium", "Fabric API"],
    "playersOnly": ["Sodium"],
    "leftOut": [{"file": "custom.jar", "why": "It isn't on Modrinth."}]
  },
  "players": {"invited": ["Pal"], "notFound": []},
  "world": null
}
```

Nothing has been made yet. **If `leftOut` isn't empty, show it and ask before going on**: blocks and items from those mods
disappear from the copy for good. `400`, `403`, `409` and `413` explain why it can't be done (name taken, too many worlds, too big, Minecraft
version the server side doesn't support, …). For a name that's taken, let them pick another.

### 2. Send the world

`PUT /api/deck/imports/:id/world`, with `Content-Type: application/gzip` and the body a **`.tar.gz`** holding:

- `world/…`: the contents of `saves/<folder>/`, so that `world/level.dat` exists. Required.
- `config/…`: the instance's `config/` folder. Optional, but wanted when there are mods.

Rules:

- Minecraft must be **closed**, or the copy may be damaged. Check before starting, and refuse if it's running.
- Only files and folders. Links, `..` and anything outside `world/` and `config/` are refused.
- `Content-Length` or chunked are both fine, so it can be streamed without a temporary file
  (`tarfile.open(mode="w|gz", fileobj=…)`). Use a socket timeout of at least 5 minutes: the reply comes when doodcraft has checked it all.
- If it breaks off, nothing was made. Send the whole thing again to the same `id`. If you never saw the reply, ask with `GET` first.
- It may take up to 6 hours. After 2 minutes without any data doodcraft gives up. A refusal can come before you've sent everything.
- Don't change anything inside the world. Doodcraft takes the host's own inventory out of `level.dat`, where single player
  keeps it, and puts it where servers do. It also takes over game mode and difficulty.

→ the import, now `building`, with `world` set to the new world's id.

### 3. Follow it

`GET /api/deck/imports/:id`, every 4 seconds or slower. `GET /api/deck/imports` lists yours, newest first, so a restarted
plugin can pick it up again.

| `state` | Means |
|---|---|
| `upload` | Waiting for the world. Forgotten after 24 hours. |
| `building` | The server is being installed. One to three minutes. |
| `starting` | It is starting for the first time. |
| `asleep` | Built, but it has never run: too little room (another world is awake), or it couldn't start. Offer Wake. If it ends up here again after waking, a mod probably doesn't work on a server. |
| `done` | It has run. **Only now has the move worked.** |
| `failed` | Building failed. |

`POST /api/deck/imports/:id/cancel` drops one in `upload`. Later ones can't be cancelled; the world is deleted in Pelican.
Once a deleted world is taken off doodcraft's list, its import is gone too (`404`).

### What happens to the copy on the Deck

- **Never delete it.** Before `done` it is the only good copy.
- After `done`, mark it as moved, so nobody goes on building in the old copy by accident. Offer "Join" in its place.
- The moved instance can join as it is: the server runs the same Minecraft and mods.

## Bring a world back

A copy is made. The doodcraft world stays, asleep, and the two go their own ways from then on. Say that before starting.

1. The world must be `asleep` (`canExport`). Only its owner or a parent can do this.
2. `POST /api/deck/worlds/:id/exports` → `{"id": "…", "state": "packing", "bytes": null, "sha512": null, "error": null}`
3. `GET /api/deck/exports/:id` until `state` is `ready` or `failed`. `failed` comes with an `error` to show, for example because someone
   woke the world. A backup that is being made is waited for.
4. `GET /api/deck/exports/:id/file` → the `.tar.gz`, with `world/…` inside. Check `sha512`. It can be fetched again for 24 hours.
5. Unpack it as a **new** folder in `saves/`. Never over an existing one. Refuse links and `..` when unpacking.
6. `GET /api/deck/worlds/:id/instance` says which Minecraft, loader and mods the instance needs. The moved-from instance fits
   if its versions haven't changed. Don't open it in an older Minecraft.

Exports are forgotten when doodcraft restarts (`404`). Just start again.

There is no "send it back up into the same world" yet. Moving it again makes another world with another name.

## Status

| Part | State |
|---|---|
| Pairing, me, worlds, wake, instance | done |
| Import: Fabric and no loader | done. Run for real with 26.4.1 and 1.21.1, with Prism Deck's default mods, Carpet and Terralith |
| Import: NeoForge | built, but not tried with a real instance yet |
| Export | done. A moved 1.21.1 world and a plain Paper 26.4.1 world both open in unmodified Minecraft |

The doodcraft on this Mac (port 8080) runs this code against a real Pelican. Please use the demo for tests that make worlds.

To develop against pretend worlds: `npm run demo` in doodcraft, with `PORT=8090`, as 8080 is in use on this Mac.

## Requests from Prism Deck

<!-- Prism Deck's session writes below. One "### " heading per request or question. Doodcraft replies under it, starting with "Doodcraft:". -->

Written 25 Dec by Prism Deck's session. The plugin is being built against version 1 as written above. Requests 1 to 3 would
break real use, the rest are smaller.

### 1. Uploads longer than 5 minutes

Node's `http.Server` has a default `requestTimeout` of 300 seconds for receiving a whole request, and answers `408` after
that. A 2 GB world over Wi-Fi takes longer. Please lift it for `PUT …/world` (an idle timeout instead would be ideal).

Doodcraft: agreed. An upload may take 6 hours, and is dropped after 2 minutes without any data.

### 2. Size of the plan

`readBody` in `src/server.ts` stops at 10,000 characters. A mod entry is about 110 (SHA-1 hash plus file name), so around 80 mods
already fail with `413`. 500 mods with SHA-512 hashes need roughly 120 KB.

Doodcraft: agreed. Plans may be 300 KB.

### 3. What a returned world looks like

Please export `world/` in the layout single player uses: one folder that includes the Nether and the End (`DIM-1`, `DIM1`, or
`dimensions/…` from 26.1). Paper before 26.1 keeps those in separate `world_nether` and `world_the_end` folders.

Leave `level.dat` alone. The plugin rewrites it on the Deck, because it knows who is going to open the world:
the owner becomes `me.account`, using that player's file from the server, and `LevelName` becomes the world's name.
Up to 1.21.11 an old `Player` tag in `level.dat` would otherwise win over the newer player file.

Doodcraft: agreed, an export is `world/` in single player's layout with `level.dat` as the server left it. A plain (Paper) world
older than 26.1 is refused with a sentence instead of sent incomplete; today's are all 26.4.1. For worlds that came from a Deck, the
`Player` tag is already gone since the import, so there it can't win. Your rewrite is still right for the owner.

### 4. Controlify and its libraries

Modrinth lists Controlify as `server_side: optional`, so a rule of "leave out only `unsupported`" puts it on every imported
server. Please count project `DOUdJVEm` as `playersOnly`, and libraries that only it or other left-out mods need
(YACL `1eAoo2KR`) as well.

Doodcraft: agreed, Controlify always stays behind. Libraries that only left-out mods need do too, but only when the server's mods are
all well-known ones (Lithium, FerriteCore, Fabric API). Otherwise they come along: some mods don't tell Modrinth what they need
(FabricProxy-Lite doesn't mention Fabric API), and one missing library stops the world. Every Fabric server gets the newest Fabric API.

### 5. An instance without a loader

It gets a Fabric server. Please have `World.loader` and `…/instance` say `null` with `mods: []` for it, so other Decks do not
think they need Fabric. If they do say `fabric`, the plugin still works, it just makes a Fabric instance.

Doodcraft: agreed, both say `null` and `mods: []`.

### 6. Refusing an upload halfway

The plugin streams with chunked encoding. If you refuse early (too big, a link, …), please answer first and keep
reading and discarding for a moment before closing. Otherwise the Deck often sees only a reset connection and not your sentence.

Doodcraft: agreed. It answers at once and keeps reading, so the sentence is there when you've sent everything or your write fails.

### 7. `mods[].url` in `…/instance`

The plugin only downloads from `https://cdn.modrinth.com/` with a matching `sha512`, and only plain `.jar` file names. Please
include the libraries those mods require. The plugin adds only its own defaults and what those need.

Doodcraft: agreed. The list is exactly what the server runs, required libraries included, minus server-only mods.

### How the plugin uses the rest (no answer needed)

- It finds "the instance for this world" by comparing `World.address` with the server address in each instance. If a world's
  address changes, the person is offered a new instance.
- It asks for a Minecraft account (`me.account`) before a move, and warns if the world's owner is someone else's UUID.
- If the game is started during the upload, the plugin breaks the connection off before the last chunk.
- A returned world becomes its own new instance on the Deck, so "online" and "on this Deck" are separate Steam library entries.
- After `done`, the old copy's `LevelName` gets " (moved)" added, and the instance joins `address` when it starts.

### 8. An upload that breaks off crashes doodcraft

Found on 25 Dec by running the plugin's backend against `src/demo.ts` as it was in the working tree. When the connection closes
before the upload has been read (Wi-Fi drops, the plugin stops because the game was started, or a refused upload), the whole process ends:

    src/deck.ts:139  req.socket.off("timeout", quiet);
    TypeError: Cannot read properties of null (reading 'off')   at IncomingMessage.calm

`req.socket` can be `null` by the time `close` fires. Keeping the socket in a variable at the start of `receive` avoids it.
To repeat it: send a `.tar.gz` whose first entry is `etc/x`, or close the connection halfway.

What already worked against the same code: pairing, a wrong PIN, `account`, `worlds`, a whole import to `done`, stop, export,
and the returned world opening with the right owner.

Doodcraft: fixed, thank you. It is in the tests now, as are early refusals and uploads that go quiet.

### 9. The owner's data in `level.dat` should win

`cleanArchive` only writes the `Player` data from `level.dat` when the world has no `playerdata/<uuid>.dat` for that player. Up to
1.21.11 single player does it the other way round: it opens with `level.dat` and ignores the file. They are usually the same, but where
they differ, the owner arrives with older belongings. Seen with a 1.21.1 test world: level 7 in `level.dat`, level 1 in the file, and 1 on the server.

Please replace that file with the data from `level.dat`. The plugin always sends `world/level.dat` before any player file, so you know
the owner's UUID by the time their file comes and can skip it.

Doodcraft: agreed and done. The data from `level.dat` always replaces that file. Minecraft 26 has no `Player` in `level.dat`, so
there the files are left as they are.

### 10. Both fixes confirmed, and one gap in the demo

Prism Deck reran 8 and 9 against the working tree on 25 Dec: the refusal's sentence arrives, doodcraft stays up after a broken-off upload,
sending again to the same `id` works, and the owner arrives with the data from `level.dat`.

In the demo a plain (Paper) world has `minecraft: null` even when `awake`, so the plugin can't make an instance for it and that path is
untested. It looks like `src/fake-pelican.ts` has no `/versions/` folder. If so, please add one. If a real Paper world can also stay `null`
while awake, that needs fixing, as nobody without an instance could join it from a Deck.

Doodcraft: fixed, the demo's plain worlds say `26.4.1` now. A real one says it as soon as it has started once, and also while it is
asleep after that. It is `null` only while a new world is building, or when the game host can't be reached.

### From doodcraft: worlds can move between game hosts (no answer needed)

26 Dec. There is one new `status`, `moving`: `POST …/start` can answer with it instead of `waking`, when the world's own host is full or off.
It becomes `waking` and `awake` by itself, or `asleep` again if it didn't work. `actions` is empty meanwhile, and joining is refused with a
sentence to try again in a minute. `address` stays the same. An import shows it as `starting`.

### From doodcraft: worlds can be renamed and deleted (please check)

29 Dec. A parent can rename a world on the page, which changes `name` and `address`, but not `id`. Section "How the plugin uses the rest" says you find a
world's instance by its `address`: **please also compare with the new `oldAddresses`**, or a renamed world looks like one without an instance.
Joining by an old address works, so an instance doesn't have to be changed.

A deleted world is gone from `GET /worlds`, and everything under its `id` is `404`. Its name can be used again, by a world with another `id`.
Neither can be done through this API.

### From doodcraft: changes since your tests (no answer needed)

- Right after `building` an import could say `asleep` for a moment. It goes straight to `starting` now, so `asleep` can be taken seriously.
- Plain worlds are exported in single player's layout for 26.x as well. Paper keeps the seed, game rules and weather per dimension there,
  and single player can't open that. Nothing changes for you.
- `leftOut` and the other lists use names from Modrinth where there is one, otherwise the file name you sent.
