#!/bin/bash
# Put Velocity and doodcraft's plugin in the VM made by pelican-vm.sh. Safe to run again, e.g. after changing proxy/.
set -euo pipefail
cd "$(dirname "$0")/.."

VM=pelican
VELOCITY=velocity-4.4.1-1.jar
SHA256=b42e65870c967e066c4ec464fcebfa115658facb676e0cce6077116b094e0b78
JAVA=ghcr.io/pelican-eggs/yolks:java_25

vm() { limactl shell --workdir / "$VM" -- sudo "$@"; }

touch .env && chmod 600 .env
default() { # add a line unless the setting is there already
  grep -q "^$1=" .env || printf '%s=%s\n' "$1" "$2" >> .env
}
default JOIN_DOMAIN mc.localhost
default PROXY_TOKEN "$(openssl rand -hex 32)"
default VELOCITY_SECRET "$(openssl rand -hex 32)"
get() { sed -n "s/^$1=//p" .env; }

vm mkdir -p /opt/velocity/src /opt/velocity/plugins
COPYFILE_DISABLE=1 tar cf - --no-xattrs -C proxy . | vm tar xf - -C /opt/velocity/src
get VELOCITY_SECRET | tr -d '\n' | vm sh -c 'umask 077; cat > /opt/velocity/forwarding.secret'
printf 'PROXY_TOKEN=%s\nDOODCRAFT_URL=http://host.lima.internal:8080\n' "$(get PROXY_TOKEN)" |
  vm sh -c 'umask 077; cat > /opt/velocity.env'

vm bash -s "$VELOCITY" "$SHA256" "$JAVA" <<'INSIDE'
set -euo pipefail
cd /opt/velocity
if ! echo "$2  velocity.jar" | sha256sum --check --status 2>/dev/null; then
  curl -fsSL -A doodcraft/0.1 -o velocity.new "https://fill-data.papermc.io/v1/objects/$2/$1"
  echo "$2  velocity.new" | sha256sum --check --quiet
  mv velocity.new velocity.jar
fi
cp src/velocity.toml velocity.toml
rm -rf out
docker run --rm --user 0 -v "$PWD:/v" -w /v/src --entrypoint sh "$3" -c '
  javac -proc:none -cp ../velocity.jar -d ../out DoodcraftPlugin.java &&
  jar cf ../plugins/doodcraft.jar -C ../out . -C . velocity-plugin.json'
chown -R 1001:1001 .
docker rm -f velocity >/dev/null 2>&1 || true
docker run -d --name velocity --restart unless-stopped --network host --memory 768m --env-file /opt/velocity.env \
  -v "$PWD:/v" -w /v --entrypoint java "$3" -Xmx512M -jar velocity.jar >/dev/null
for _ in $(seq 30); do
  if docker logs velocity 2>&1 | grep -q 'Done ('; then ready=1; break; fi
  sleep 1
done
docker logs velocity 2>&1 | grep -iE 'doodcraft|warn|error|exception|Done \(' || true
[ -n "${ready:-}" ] || { echo "Velocity did not start." >&2; exit 1; }
INSIDE
echo "Done. Restart doodcraft, then join <world>.$(get JOIN_DOMAIN) from this Mac."
