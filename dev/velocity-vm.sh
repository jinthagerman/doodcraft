#!/bin/bash
# Put Velocity and doodcraft's plugin in the VM made by pelican-vm.sh. Safe to run again, e.g. after changing proxy/.
set -euo pipefail
cd "$(dirname "$0")/.."

VM=pelican

vm() { limactl shell --workdir / "$VM" -- sudo "$@"; }

touch .env && chmod 600 .env
default() { # add a line unless the setting is there already
  grep -q "^$1=" .env || printf '%s=%s\n' "$1" "$2" >> .env
}
default JOIN_DOMAIN mc.localhost
default PROXY_TOKEN "$(openssl rand -hex 32)"
default VELOCITY_SECRET "$(openssl rand -hex 32)"
get() { sed -n "s/^$1=//p" .env; }

# The settings go in through a file, so they never show up in a list of running programs.
COPYFILE_DISABLE=1 tar cf - --no-xattrs proxy | vm sh -c 'rm -rf /opt/doodcraft && mkdir /opt/doodcraft && tar xf - -C /opt/doodcraft'
printf 'PROXY_TOKEN=%s\nVELOCITY_FORWARDING_SECRET=%s\nDOODCRAFT_URL=http://host.lima.internal:8080\n' "$(get PROXY_TOKEN)" "$(get VELOCITY_SECRET)" |
  vm sh -c 'umask 077; cat > /opt/doodcraft/proxy.env'
vm docker build -q -t doodcraft-velocity /opt/doodcraft/proxy
vm sh -c 'docker rm -f velocity >/dev/null 2>&1 || true'
vm docker run -d --name velocity --restart unless-stopped --network host --memory 512m --env-file /opt/doodcraft/proxy.env doodcraft-velocity
echo "Done. Restart doodcraft, then join <world>.$(get JOIN_DOMAIN) from this Mac."
