#!/bin/bash
# Build doodcraft's plugin and run Velocity with it. Used by install.sh and dev/velocity-vm.sh. Safe to run again.
# Usage: PROXY_TOKEN=... VELOCITY_SECRET=... DOODCRAFT_URL=... velocity.sh <folder with the plugin's source>
set -euo pipefail

VELOCITY=velocity-4.4.1-1.jar
SHA256=b42e65870c967e066c4ec464fcebfa115658facb676e0cce6077116b094e0b78
JAVA=ghcr.io/pelican-eggs/yolks:java_25

SOURCE=$(realpath "$1")
mkdir -p /opt/velocity/plugins
cd /opt/velocity
if ! echo "$SHA256  velocity.jar" | sha256sum --check --status 2>/dev/null; then
  curl -fsSL -A doodcraft/0.1 -o velocity.new "https://fill-data.papermc.io/v1/objects/$SHA256/$VELOCITY"
  echo "$SHA256  velocity.new" | sha256sum --check --quiet
  mv velocity.new velocity.jar
fi
rm -rf src out
cp -R "$SOURCE" src
cp src/velocity.toml velocity.toml
(umask 077; printf %s "$VELOCITY_SECRET" > forwarding.secret
 printf 'PROXY_TOKEN=%s\nDOODCRAFT_URL=%s\n' "$PROXY_TOKEN" "$DOODCRAFT_URL" > /opt/velocity.env)
docker pull -q "$JAVA" >/dev/null
docker run --rm --user 0 -v "$PWD:/v" -w /v/src --entrypoint sh "$JAVA" -c '
  javac -proc:none -cp ../velocity.jar -d ../out DoodcraftPlugin.java &&
  jar cf ../plugins/doodcraft.jar -C ../out . -C . velocity-plugin.json'
chown -R 1001:1001 .
docker rm -f velocity >/dev/null 2>&1 || true
docker run -d --name velocity --restart unless-stopped --network host --user 1001:1001 --memory 768m \
  --env-file /opt/velocity.env -v "$PWD:/v" -w /v --entrypoint java "$JAVA" -Xmx512M -jar velocity.jar >/dev/null
for _ in $(seq 30); do
  if docker logs velocity 2>&1 | grep -q 'Done ('; then ready=1; break; fi
  sleep 1
done
docker logs velocity 2>&1 | grep -iE 'doodcraft|warn|error|exception|Done \(' || true
[ -n "${ready:-}" ] || { echo "Velocity did not start." >&2; exit 1; }
