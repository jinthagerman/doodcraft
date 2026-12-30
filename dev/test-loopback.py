#!/usr/bin/env python3
"""See whether devices at home can reach the NAS through your public address. Run it at home, with any VPN off.

    python3 dev/test-loopback.py NAS_IP [sky-base.mc.example.com]
"""
import json, socket, struct, sys, urllib.request


def number(n):
    out = b""
    while True:
        out += bytes([n & 127 | (128 if n > 127 else 0)])
        n >>= 7
        if not n:
            return out


def read_number(stream):
    value = 0
    for shift in range(0, 35, 7):
        byte = stream.read(1)
        if not byte:
            raise OSError("closed without an answer")
        value |= (byte[0] & 127) << shift
        if byte[0] < 128:
            return value
    raise ValueError("not Minecraft")


def ping(address):
    """What the Minecraft server list would show for this address, or the reason there is nothing."""
    try:
        with socket.create_connection((address, 25565), timeout=5) as s:
            host = address.encode()
            hello = b"\0" + number(767) + number(len(host)) + host + struct.pack(">H", 25565) + b"\1"
            s.sendall(number(len(hello)) + hello + b"\1\0")
            stream = s.makefile("rb")
            read_number(stream), read_number(stream)
            return True, json.dumps(json.loads(stream.read(read_number(stream)))["description"], ensure_ascii=False)
    except (OSError, ValueError, KeyError) as error:
        return False, str(error) or type(error).__name__


def show(label, address):
    ok, said = ping(address)
    print(f"{'OK  ' if ok else 'FAIL'}  {label} ({address}): {said}")
    return ok, said


if len(sys.argv) not in (2, 3):
    sys.exit(__doc__)
nas_ok, nas = show("NAS directly", sys.argv[1])
if not nas_ok:
    sys.exit("\nThe front door isn't answering on the NAS. Is doodcraft-velocity running?")
public = urllib.request.urlopen("https://api.ipify.org", timeout=10).read().decode()
public_ok, answer = show("Public address", public)
if len(sys.argv) == 3:
    try:
        found = socket.gethostbyname(sys.argv[2])
        where = {public: "your public address", sys.argv[1]: "the NAS directly"}.get(found, "NEITHER your public address NOR the NAS. Is Cloudflare's proxy on?")
        print(f"      {sys.argv[2]} points to {found}: {where}")
        show("By name", sys.argv[2])
    except OSError:
        print(f"FAIL  {sys.argv[2]} has no DNS record yet")
if public_ok and answer == nas:
    print("\nLoopback works.")
elif public_ok:
    print("\nSomething else answers on your public address. Check where port 25565 is forwarded to.")
else:
    print("\nNot reachable through the public address from here. Either port 25565 isn't forwarded to the NAS yet, or loopback doesn't work."
          "\nTo tell which, run this on a phone's hotspot:  nc -vz -G 5", public, "25565")
