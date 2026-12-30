#!/usr/bin/env python3
"""Send a world from an old Minecraft server to doodcraft, which makes a new world of it. The archive is only read.

    python3 dev/send-world.py http://NAS_IP:8080 "World name" server.tar.gz

The archive holds the server's folder, with world/ in it. Stop the old server before making it. Mods are not sent; the
world runs on a Fabric server without any, which plain Minecraft can join.
"""
import getpass, gzip, http.client, json, re, sys, tarfile, tempfile, time, urllib.parse


def stop(text):
    sys.exit(f"\nPROBLEM: {text}")


def call(method, path, body=None, size=None):
    headers = {"Content-Type": "application/json"}
    if size is not None:
        headers = {"Content-Type": "application/gzip", "Content-Length": str(size)}
    elif method != "GET":
        body = json.dumps(body or {})
    if token:
        headers["Authorization"] = f"Bearer {token}"
    # Longer for the world itself, as the answer only comes once doodcraft has checked all of it.
    connection = http.client.HTTPConnection(address.hostname, address.port or 80, timeout=60 if size is None else 1800)
    try:
        connection.request(method, "/api/deck" + path, body, headers)
        reply = connection.getresponse()
        data = json.loads(reply.read())
    except (OSError, ValueError, http.client.HTTPException) as error:
        stop(f"no proper answer from {sys.argv[1]}: {error or type(error).__name__}")
    finally:
        connection.close()
    if reply.status != 200:
        stop(data.get("error", reply.status))
    return data


def ask(question):
    return input(f"{question} [y/n] ").strip().lower() in ("y", "yes")


if len(sys.argv) != 4:
    sys.exit(__doc__)
address, name, archive = urllib.parse.urlsplit(sys.argv[1]), sys.argv[2], sys.argv[3]
token = None
if address.scheme != "http" or not address.hostname:
    stop("the address must look like http://192.168.1.10:8080")

print("Reading the archive...")
packed = tempfile.TemporaryFile()
world_bytes, level, players, mods = 0, None, [], []
settings = set()
try:
    with tarfile.open(archive) as old, tarfile.open(fileobj=packed, mode="w:gz", compresslevel=1) as new:
        for member in old:
            path = member.name.removeprefix("./")
            if path == "whitelist.json" and member.isfile():
                players = [p["name"] for p in json.load(old.extractfile(member))]
            elif re.fullmatch(r"mods/[^/]+\.jar", path):
                mods.append(path[5:])
            if not (path == "world" or path.startswith("world/")) or path == "world/session.lock":
                continue
            if not (member.isfile() or member.isdir()):
                stop(f"{path} is a link, which doodcraft doesn't take")
            if path.endswith("/data/minecraft/world_gen_settings.dat"):
                settings.add(path)
            if path == "world/level.dat":
                level = gzip.decompress(old.extractfile(member).read())
            member.name = path
            new.addfile(member, old.extractfile(member) if member.isfile() else None)
            world_bytes += member.size
except (OSError, tarfile.TarError, ValueError) as error:
    stop(f"can't read {archive}: {error}")
if level is None:
    stop("there is no world/level.dat in the archive")
if settings and "world/data/minecraft/world_gen_settings.dat" not in settings:
    stop("this world is from a Paper server, which keeps it in a way that others can't open. This script can't send those yet")
# In level.dat: Version { Name: "26.4.1" }, as a tag of type 8, its name, and a text with its length in front.
found = re.search(rb"\x08\x00\x04Name\x00.([0-9]+(?:\.[0-9]+)+)", level, re.S)
if not found:
    stop("can't tell which Minecraft version the world is from")
minecraft = found[1].decode()
print(f"  Minecraft {minecraft}, {world_bytes / 1e6:.0f} MB")
if mods:
    print(f"  Not sent: {', '.join(mods)}. Blocks and items that came from a mod disappear from the new world.")
    if not ask("  Go on?"):
        sys.exit("Nothing was sent.")
invite = players if players and ask(f"Let these players in? {', '.join(players)}") else []

people = call("GET", "")["people"]
who = input(f"Who are you? ({', '.join(p['name'] for p in people)}) ").strip().lower()
user = next((p["id"] for p in people if p["name"].lower() == who), None)
if user is None:
    stop("nobody has that name")
token = call("POST", "/pair", {"user": user, "pin": getpass.getpass("PIN (not shown): "), "device": "send-world"})["token"]
try:
    plan = call("POST", "/imports", {"name": name, "minecraft": minecraft, "loader": None, "worldBytes": world_bytes, "players": invite})
    if plan["players"]["notFound"]:
        print("  Not found, add them on the page:", ", ".join(plan["players"]["notFound"]))
    size = packed.tell()
    packed.seek(0)
    print(f"Sending {size / 1e6:.0f} MB...")
    state = call("PUT", f"/imports/{plan['id']}/world", packed, size)
    said = None
    while True:
        if state["state"] != said:
            said = state["state"]
            if said in ("building", "starting"):
                print({"building": "Making the server. This can take a few minutes...", "starting": "Starting it for the first time..."}[said])
        if said in ("done", "asleep", "failed"):
            break
        time.sleep(4)
        state = call("GET", f"/imports/{plan['id']}")
    if said == "failed":
        stop("the server could not be made. Look at it in Pelican.")
    world = call("GET", f"/worlds/{state['world']}")
    if said == "asleep":
        print("\nThe world is there, but has not run yet. Wake it on the page.")
    else:
        print("\nDone. The world is running.")
    print(f"Join at {world['address']} with Minecraft {minecraft}. Keep the archive until you have looked around in it.")
    if not call("GET", "/me")["account"]:
        print("You have no Minecraft name in doodcraft yet. Add it on the page, or you can't join.")
finally:
    call("POST", "/unpair")
