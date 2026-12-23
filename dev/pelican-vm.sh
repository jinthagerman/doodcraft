#!/bin/bash
# Set up a throwaway Pelican host in a Lima VM and point doodcraft's .env at it. Safe to run again.
# Remove it all with: limactl delete --force pelican
set -euo pipefail
cd "$(dirname "$0")/.."

VM=pelican
VERSION=v1.0.0
PANEL_PORT=8000
WINGS_PORT=8081 # 8080 is doodcraft's
FIRST_PORT=25570
LAST_PORT=25599

vm() { limactl shell --workdir / "$VM" -- sudo "$@"; }
panel() { vm docker exec -i panel "$@"; }

if ! limactl list -q | grep -qx "$VM"; then
  limactl start --yes --name="$VM" --cpus=4 --memory=8 --disk=40 --mount-none --containerd=none template:ubuntu-24.04
elif [ "$(limactl list "$VM" --format '{{.Status}}')" != Running ]; then
  limactl start --yes "$VM"
fi

echo "== Docker and Wings"
vm bash -s "$VERSION" <<'INSIDE'
set -euo pipefail
if ! command -v docker >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq && apt-get install -y -qq docker.io >/dev/null
fi
if ! [ -x /usr/local/bin/wings ]; then
  arch=$(dpkg --print-architecture)
  cd "$(mktemp -d)"
  base=https://github.com/pelican/wings/releases/download/$1
  curl -fsSLO "$base/wings_linux_$arch"
  curl -fsSLO "$base/checksums.txt"
  sha256sum --check --ignore-missing --strict checksums.txt
  install -m 755 "wings_linux_$arch" /usr/local/bin/wings
fi
mkdir -p /etc/pelican
cat > /etc/systemd/system/wings.service <<'UNIT'
[Unit]
Description=Pelican Wings
After=docker.service
Requires=docker.service

[Service]
ExecStart=/usr/local/bin/wings
Restart=on-failure
RestartSec=5
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
INSIDE

echo "== Panel"
if ! vm docker inspect panel >/dev/null 2>&1; then
  vm docker run -d --name panel --restart unless-stopped -p "$PANEL_PORT:$PANEL_PORT" \
    -e APP_URL="http://localhost:$PANEL_PORT" -e APP_ENV=production -e XDG_DATA_HOME=/pelican-data \
    -e DB_CONNECTION=sqlite -e MAIL_MAILER=log \
    -v pelican-data:/pelican-data -v pelican-logs:/var/www/html/storage/logs \
    "ghcr.io/pelican/panel:$VERSION" >/dev/null
fi
wait_for_panel() {
  for _ in $(seq 45); do
    curl -fsSL -o /dev/null -m 3 "http://localhost:$PANEL_PORT/up" 2>/dev/null && return
    sleep 1
  done
  echo "The panel did not start:" >&2
  vm docker logs --tail 40 panel >&2
  exit 1
}
wait_for_panel
if panel grep -q '^APP_INSTALLED=false' /pelican-data/.env; then
  panel php artisan migrate --force --seed >/dev/null
  panel sed -i 's/^APP_INSTALLED=false/APP_INSTALLED=true/' /pelican-data/.env
  vm docker restart panel >/dev/null
  wait_for_panel
fi

echo "== Node, egg and keys"
IP=$(vm hostname -I | awk '{print $1}')
RESULT=$(panel sh -c 'cat > /tmp/setup.php && php /tmp/setup.php "$@"; rm -f /tmp/setup.php' - \
  "$IP" "$FIRST_PORT" "$LAST_PORT" "$WINGS_PORT" < dev/pelican.php)
get() { node -p 'JSON.parse(process.argv[1])[process.argv[2]] ?? ""' "$RESULT" "$1"; }
panel php artisan p:node:configuration "$(get node)" | vm sh -c 'umask 077; cat > /etc/pelican/config.yml'
vm systemctl enable wings >/dev/null 2>&1
vm systemctl restart wings

touch .env && chmod 600 .env
setting() { # replace or add one line, without showing it
  node -e '
    const fs = require("fs"), [key, value] = process.argv.slice(1);
    const lines = fs.readFileSync(".env", "utf8").split("\n").filter((l) => l && !l.startsWith(key + "="));
    fs.writeFileSync(".env", [...lines, `${key}=${value}`, ""].join("\n"));' "$1" "$2"
}
setting PELICAN_URL "http://localhost:$PANEL_PORT"
setting PELICAN_APP_KEY "$(get app_key)"
setting PELICAN_CLIENT_KEY "$(get client_key)"
setting PELICAN_OWNER_ID "$(get owner)"
setting PORT_RANGE "$FIRST_PORT-$LAST_PORT"
setting JOIN_HOST localhost
setting MAX_AWAKE_MEMORY_MB 6144 # two worlds fit in the VM
[ -z "$(get password)" ] || setting PELICAN_TEST_PASSWORD "$(get password)"

echo "Done. Panel: http://localhost:$PANEL_PORT, user doodcraft, password in .env as PELICAN_TEST_PASSWORD."
