# Doodcraft

A web page where kids create and run their own Minecraft worlds. It sits in front of a
[Pelican](https://pelican.dev) panel and keeps the panel's admin key away from the kids' devices.

**A family hobby project, not a finished product.** It has been tested with real Pelican and Minecraft servers in virtual machines, but
not yet on a real NAS, or with a real Steam Machine. There is no warranty, so keep your own copies of worlds you care about.

- **Kids** pick Survival, Creative or Cobblemon, name the world and press Create. They can wake any world, and stop or restart their own.
- **Parents** can stop or restart every world, rename it, and delete it with all its backups. A renamed world can still be joined at its old address.
- **Friends** are added by Minecraft name, for one world or all of a kid's worlds. Their skin is shown to check it's the
  right person. Someone who tried to join without an invitation shows up on the page, and only a parent can let them in.
- **Family members** add their own Minecraft account once and can then join every world.
- **Limits** cap how many worlds each kid has and how much memory all awake worlds use together.
- **Several hosts:** a sleeping world moves by itself when its own host is full or off. See [below](#several-hosts).
- **Memory** follows what is installed: 2 GB for a plain world, 4 GB with a `.jar` in its `plugins` or `mods` folder. That is
  checked at every start and restart. A size set by hand in Pelican, for example for something big, is kept.
- **Empty worlds** go to sleep after 15 minutes. `IDLE_MINUTES` changes that. If a world can't say how many people are
  playing, it is left alone.
- **Backups** are made whenever a world goes to sleep after being used, and every 6 hours while it stays awake. Parents can
  put a world back from the page.

## Try it

Needs Node 22.18 or newer. Nothing else has to be installed.

    npm run demo

This runs the real app against a pretend Pelican. No Minecraft runs, and nothing is saved.

## Run it for real

**[INSTALL.md](INSTALL.md) sets up everything** on a NAS and a game host. To add doodcraft to a Pelican you already have:

1. Install Pelican and Wings on a Linux host.
2. In Pelican, import `nas/modpack-egg.yaml`, `nas/move-egg.yaml` and the [Paper egg](https://github.com/pelican-eggs/minecraft/tree/main/java/paper) and create
   allocations on the node for the ports in `PORT_RANGE`. Use the host's home network address, or give them an alias.
3. Make a Pelican user to own the worlds, plus an application key and a client key. `.env.example` says what they need.
4. Copy `.env.example` to `.env` and fill it in.
5. Add everyone, then start it:

       npm run user -- Sam kid
       npm run user -- Dana parent
       npm start

Run the `user` command again to change someone's PIN.

**Keep it on the home network for now.** The page uses plain HTTP and short PINs. Never forward its port, Pelican's or the
worlds' ports to the internet.

## Join by name and wake on connect

Optional. `proxy/` holds a small plugin for a [Velocity](https://papermc.io/software/velocity) proxy, so players join
`<world>.<JOIN_DOMAIN>` on one port. Once Microsoft has confirmed who a player is, the plugin asks doodcraft, which checks
the world's guest list, wakes the world if it sleeps, and says where it is. The player waits at "Logging in" meanwhile.
Anyone who isn't on it is refused and wakes nothing. If doodcraft can't be reached, nobody gets in.

Set `JOIN_DOMAIN`, `PROXY_TOKEN` and `VELOCITY_SECRET`. Each world is switched over the next time it starts, and from then
on only accepts players from the proxy. `proxy/Dockerfile` builds the plugin and runs Velocity with it.

Doodcraft writes each world's whitelist itself, so changes made with Minecraft's `/whitelist` command are lost.

## Prism Deck

[Prism Deck](https://github.com/jinthagerman/prism-deck) can show worlds on a Steam Machine, wake them, move a single-player
world here with its mods, and bring a copy back. **[docs/deck-api.md](docs/deck-api.md)** is the agreement between the two.

- Set `DOODCRAFT_URL` to where the game host reaches doodcraft. Without it, worlds can't be moved here. INSTALL.md's setup does this.
- Moved worlds run on Fabric or NeoForge. Mods are not uploaded: the server gets them from Modrinth, checked by SHA-512. Others are left out.
- Fabric API, Lithium and FerriteCore don't count as mods for memory, so such a world gets 2 GB.
- A device is paired with someone's PIN and only gets to `/api/deck/`. A new PIN unpairs all of that person's devices.

## Modpacks

Cobblemon worlds are made from the official NeoForge modpack on Modrinth. Everyone who joins needs that same pack, which
Prism can install: Add Instance, then Modrinth. Each world's card names the pack and version. Cobblemon alone is not enough,
because some of the pack's other mods turn players away who don't have them.

- `nas/modpack-egg.yaml` teaches Pelican to install any `.mrpack` file and checks each download against its SHA-512.
- `src/modpacks.ts` holds the packs and what each mod loader needs to sit behind the proxy.
- **Another NeoForge pack:** add it to `src/modpacks.ts` and give it an entry in `src/templates.ts`.
- **A Fabric pack** works the same way, once `LOADERS.fabric` has a `proxyMod` for its Minecraft version.
- **A newer version** only counts for new worlds. There is no button yet to update an existing one.

A modded world wakes in about 25 seconds, close to the 30 after which Minecraft gives up. On a slower machine players are
told to try again in a few seconds. Its backups are about 400 MB, because they include the mods.

## Bring in a world from another server

`dev/send-world.py` makes a new world out of an archive of an old server's folder. It asks for a PIN, and leaves the archive as it is.

## Several hosts

With `GAME_HOSTS` set, new worlds are made on the host with the most free memory. Worlds run from the disk of the host they are on.
When someone wakes a world and its host is full or off, doodcraft puts its latest backup into a server on another host, checks that
it arrived whole, and only then switches over. If anything goes wrong the world stays where it was.

- The old server stays in Pelican as "(old copy)" and is used again if the world comes back. If it starts by itself, for example after a
  power cut, doodcraft stops it and backs up what it held.
- What isn't in a backup is never left behind by itself. A parent has to choose that, and it can be brought back once that host is on again.
- `nas/move-egg.yaml` does the copying. The address it fetches from works for one move only.

## Backups

Pelican makes and stores the backups; doodcraft decides when, and keeps the last 3, one a day for 7 days and one a week for
4 weeks. Backups made by hand in Pelican are never deleted. A backup of a new world is about 120 MB, mostly Minecraft itself.

Going back replaces all of a world's files. The world has to be asleep, and is backed up as it is first, so it can be undone.
If Pelican says it failed, the world can't be started until going back to some backup works. Otherwise Minecraft might fill
the gaps with new, empty land.

**These backups do not survive a broken disk.** By default they are on the same disk as the worlds, and deleting a server in
Pelican deletes its backups too. Point `backup_directory` in Wings' `config.yml` at another disk, or add S3 storage in Pelican.
Doodcraft's own people and guest lists, in `DATABASE`, are not included. INSTALL.md's setup takes care of all three.

## Test against a real Pelican

On a Mac with [Lima](https://lima-vm.io) (`brew install lima`):

    ./dev/pelican-vm.sh

This sets up Pelican and Wings in a throwaway Linux VM and writes the keys to `.env`. Worlds are reachable from this Mac
only. Then set `ACCEPT_MINECRAFT_EULA`, add someone and run `npm start` as above. `./dev/velocity-vm.sh` adds the proxy. `limactl stop pelican` frees its memory,
and `limactl delete --force pelican` removes it with every world in it.

## Development

Names and skins are looked up at Mojang. `npm test` runs everything against the pretend Pelican in `src/fake-pelican.ts`. `npm install` is only needed for
`npm run typecheck`. New kinds of world go in `src/templates.ts`.

`compose.build.yaml` builds the NAS's images from this folder. To release, set the new version in `package.json` and `compose.yaml`,
and push a tag such as `v0.1.0`. GitHub then runs the tests and publishes the images and `doodcraft-nas.zip`.

## License

[BSD 3-Clause](LICENSE). Pelican, Minecraft, Paper, Velocity and mods are downloaded during setup or when a world is made, and have their own licenses.
Not affiliated with Mojang or Microsoft.
