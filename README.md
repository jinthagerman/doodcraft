# Doodcraft

A web page where kids create and run their own Minecraft worlds. It sits in front of a
[Pelican](https://pelican.dev) panel and keeps the panel's admin key away from the kids' devices.

- **Kids** pick Survival or Creative, name the world and press Create. They can wake any world, and stop or restart their own.
- **Parents** can stop or restart every world. Deleting a world is only possible in Pelican.
- **Friends** are added by Minecraft name, for one world or all of a kid's worlds. Their skin is shown to check it's the
  right person. Someone who tried to join without an invitation shows up on the page, and only a parent can let them in.
- **Family members** add their own Minecraft account once and can then join every world.
- **Limits** cap how many worlds each kid has and how much memory all awake worlds use together.
- **Empty worlds** go to sleep after 15 minutes. `IDLE_MINUTES` changes that. If a world can't say how many people are
  playing, it is left alone.

## Try it

Needs Node 22.18 or newer. Nothing else has to be installed.

    npm run demo

This runs the real app against a pretend Pelican. No Minecraft runs, and nothing is saved.

## Run it for real

1. Install Pelican and Wings on a Linux host.
2. In Pelican, import the [Paper egg](https://github.com/pelican-eggs/minecraft/tree/main/java/paper) and create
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
on only accepts players from the proxy. `dev/velocity-vm.sh` shows how to build the plugin and run Velocity with it.

Doodcraft writes each world's whitelist itself, so changes made with Minecraft's `/whitelist` command are lost.

## Test against a real Pelican

On a Mac with [Lima](https://lima-vm.io) (`brew install lima`):

    ./dev/pelican-vm.sh

This sets up Pelican and Wings in a throwaway Linux VM and writes the keys to `.env`. Worlds are reachable from this Mac
only. Then set `ACCEPT_MINECRAFT_EULA`, add someone and run `npm start` as above. `./dev/velocity-vm.sh` adds the proxy. `limactl stop pelican` frees its memory,
and `limactl delete --force pelican` removes it with every world in it.

## Development

Names and skins are looked up at Mojang. `npm test` runs everything against the pretend Pelican in `src/fake-pelican.ts`. `npm install` is only needed for
`npm run typecheck`. New kinds of world go in `src/templates.ts`.
