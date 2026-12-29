#!/bin/bash
# Make doodcraft-nas.zip: all a NAS needs. Synology doesn't make missing folders by itself, so the empty ones are in it.
set -euo pipefail
cd "$(dirname "$0")/.."
to=$(mktemp -d)
mkdir -p "$to"/doodcraft/{data/{pelican,doodcraft,config,proxy,no-backups},database-copies,to-game-host}
cp compose.yaml nas.env.example INSTALL.md LICENSE "$to/doodcraft/"
out=$PWD/doodcraft-nas.zip
rm -f "$out"
(cd "$to" && zip -qr "$out" doodcraft)
rm -r "$to"
