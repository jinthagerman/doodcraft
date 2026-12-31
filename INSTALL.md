# Installing doodcraft

Two machines, both on your home network:

- **NAS**, always on: Pelican, the doodcraft page, the backups, and Velocity, which players connect to. Needs Docker and about
  1.5 GB of available memory.
- **Game host**: the worlds. Ubuntu Server 24.04, connected by cable.

The steps are for a Synology with DSM 7.2 or newer. Menus may be named slightly differently in your version.

## 1. Addresses

In your router, give both machines a fixed address. Write them down: they are `NAS_IP` and `GAME_HOST_IP` below.

## 2. Check that the NAS can run it

Do this before anything else, as Synology's Linux is older than what this was tested on.

1. Install **Container Manager** from Package Center. It makes a shared folder named `docker`.
2. Download [doodcraft-nas.zip](https://github.com/jinthagerman/doodcraft/releases/latest/download/doodcraft-nas.zip). In File
   Station, put it in `docker` and choose **Extract here**, so that `docker/doodcraft/compose.yaml` exists.
3. In that folder, copy `nas.env.example` to `.env` and fill it in with a text editor. If something on the NAS already uses
   port 8080, such as UniFi, change `DOODCRAFT_PORT` and use that port below.
4. **Control Panel > Shared Folder**: create `doodcraft-backups`. The project needs it to start.
5. In Container Manager choose **Project > Create**. Name it `doodcraft`, pick the folder, use the existing `compose.yaml`,
   and let it build. It downloads about 500 MB the first time.

After a minute or two `doodcraft`, `doodcraft-panel` and `doodcraft-velocity` should be healthy, and `http://NAS_IP:8080` should show "Who's playing?".
`doodcraft-setup` is meant to have stopped. If it stopped with an error, the last line of its log says what to fix. Then
choose **Action > Build** again.

If the containers don't run on your NAS, stop here. Everything can run on the game host instead.

## 3. Folder for world backups

1. **Control Panel > File Services > NFS**: turn NFS on, and allow NFSv4.
2. **Control Panel > Shared Folder**: edit `doodcraft-backups`, and under **NFS Permissions** add a rule: the game host's address,
   Read/Write, and squash "Map all users to admin".
3. The rule's window shows the mount path, usually `/volume1/doodcraft-backups`. If yours differs, change `NAS_BACKUP_FOLDER`
   in `.env` and build the project again.

## 4. Game host

1. Install Ubuntu Server 24.04 with OpenSSH. In the BIOS, let it turn on again after a power cut.
2. Building the project filled `docker/doodcraft/to-game-host/doodcraft` on the NAS. Copy that folder to the game host. From a
   Mac with the NAS's `docker` folder open:

       scp -r /Volumes/docker/doodcraft/to-game-host/doodcraft you@GAME_HOST_IP:

3. On the game host:

       cd doodcraft && sudo bash install.sh

   It checks each step and says what to fix. It can be run again. It also adds a firewall, in case someone's mod is malicious:
   worlds can reach the internet and the doodcraft page, but nothing else at home, not the backups, and not each other. Only
   the NAS can reach the worlds.
4. The folder holds keys. Delete it from the game host and from the NAS when you are done.

## 5. People

In Container Manager, open the `doodcraft` container's terminal, create one running `sh`, and add everyone:

    npm run user -- Sam kid
    npm run user -- Dana parent

Then create a world at `http://NAS_IP:8080`, and add your own Minecraft name under Friends.
To join a Cobblemon world, install the pack named on its card in Prism.

## 6. Joining

- **DNS:** `*.JOIN_DOMAIN` has to point to your public address, without a proxy such as Cloudflare's in between.
- **Router:** forward TCP port **25565 to the NAS, and nothing else**. Never forward 8000, 8080, 8081, 2022 or
  25570-25599, nor DSM's own ports 5000 and 5001.
- **At home,** the same names have to work. If they don't, your router can't reach its own public address. Point
  `*.JOIN_DOMAIN` to `NAS_IP` in your home DNS.

Test from outside too, for example with a laptop on a phone's hotspot.

## More game hosts

A sleeping world moves by itself to another host when its own is full or off, and stays there until it has to move again. Its
name, address and backups stay the same. This takes a minute or two, and whoever tries to join meanwhile is told so.

1. Install Ubuntu Server 24.04 on the new machine and give it a fixed address.
2. Add it to `MORE_GAME_HOSTS` in `.env`, for example `mini=192.168.1.21=8192`, and add its address to the NFS rule in step 3.
3. Build the project again. Copy `to-game-host/doodcraft-mini` to the new machine and run `sudo bash install.sh` in it.

- **Players always connect to the NAS**, wherever the worlds are. Any game host can be off, as long as another has room.
- **If a host breaks off in the middle of a game,** its world is not moved by itself, because what was built since the last backup is
  only there. A parent can turn the host back on, or press **Go on from the last backup**.
- **Old copies** stay behind in Pelican, marked "(old copy)", with their backups. They take disk space, but are never started.
  Deleting a world on the page deletes those too.

## When the NAS has too little memory

Pelican, the page and Velocity can run on another always-on machine or VM with Docker, while the backups stay on the NAS. Set
`NAS_IP` to that machine's address and `BACKUP_IP` to the NAS's. Use a different machine or VM than the game host, because the
firewall keeps the two apart. Worlds can then only move to another game host while their own is on.

## Looking after it

- **More memory in the game host:** raise `MAX_AWAKE_MEMORY_MB` in `.env` and build the project again.
- **Pelican's login** is in `data/config/pelican-login.txt`.
- **Updating:** replace `compose.yaml` with the one in the newest `doodcraft-nas.zip` and build the project again, which
  disconnects players. If the release notes say so, also copy the new `to-game-host/doodcraft` over and run `install.sh` again.
- **A changed address:** change it in `.env`, build the project again, copy the new `to-game-host/doodcraft` over and run
  `install.sh` again.
- **If worlds run but nobody can join,** the NAS may reach the game host from another address than `NAS_IP`, such as its second
  network port. The firewall only lets in `NAS_IP`.
- **If the NAS is off or restarts,** everyone is disconnected, nobody can join, and no backups are made. Worlds that are awake
  keep running, and everything continues by itself once it is back.
- **If players lag** while the NAS converts video or unpacks downloads, limit how much those may do at once.
- **If the NAS breaks,** you lose the backups with it. Have Hyper Backup copy `doodcraft-backups` and
  `docker/doodcraft/database-copies` somewhere else.

### Putting back the databases

`database-copies` holds a copy from each of the last 14 nights: people, friends, the list of worlds, and Pelican's settings.

1. Stop the project and rename `data` to `data-old`.
2. Make a new `data` folder, and copy everything inside `database-copies/<date>` into it, including the hidden `pelican/.env`.
   Add empty folders named `proxy` and `no-backups`.
3. Build the project again.

The worlds themselves are on the game host and aren't touched by this. Worlds made after that night will be missing from the page.
