#!/bin/ash
# Runs once each time the project is built, before anything else: prepares Pelican, makes the keys, and fills
# to-game-host/ with everything the game host needs. Safe to run again.
set -euo pipefail
umask 022
fail() { echo "PROBLEM: $*" >&2; exit 1; }

is_ip() { echo "$1" | grep -qE '^([0-9]{1,3}\.){3}[0-9]{1,3}$'; }
is_ip "${NAS_IP:-}" || fail "set NAS_IP in .env to this NAS's address, like 192.168.1.10"
is_ip "${GAME_HOST_IP:-}" || fail "set GAME_HOST_IP in .env to the game host's address, like 192.168.1.20"
[ "$NAS_IP" != "$GAME_HOST_IP" ] || fail "NAS_IP and GAME_HOST_IP are the same"
[ -n "${JOIN_DOMAIN:-}" ] || fail "set JOIN_DOMAIN in .env, like mc.example.com"
[ "${ACCEPT_MINECRAFT_EULA:-}" = true ] || fail "read https://aka.ms/MinecraftEULA, then set ACCEPT_MINECRAFT_EULA=true in .env"

echo "== Pelican"
if ! [ -s /pelican-data/.env ]; then
  if [ -f /pelican-data/database/database.sqlite ]; then
    fail "data/pelican/.env is missing, but its database is there. Put back the .env that belongs to it."
  fi
  printf 'APP_KEY=base64:%s\nAPP_INSTALLED=true\n' "$(head -c 32 /dev/urandom | base64)" > /pelican-data/.env
fi
mkdir -p /pelican-data/database /pelican-data/plugins \
  /pelican-data/storage/avatars /pelican-data/storage/fonts /pelican-data/storage/icons
touch /pelican-data/database/database.sqlite
chown -R www-data:www-data /pelican-data
chmod 700 /pelican-data
chmod 600 /pelican-data/.env
panel() { su -s /bin/ash www-data -c 'cd /var/www/html && exec php "$@"' -- php "$@"; }
panel artisan migrate --force --seed

keys=keep
grep -q '^PELICAN_CLIENT_KEY=.' /config/doodcraft.env 2>/dev/null || keys=new
result=$(panel /setup/pelican.php game-host "$GAME_HOST_IP" "$GAME_HOST_IP" 25570 25599 8081 "$keys")
get() { php -r 'echo json_decode($argv[1], true, 512, JSON_THROW_ON_ERROR)[$argv[2]] ?? "";' "$result" "$1"; }
node=$(get node)
[ -n "$node" ] || fail "Pelican did not answer as expected"
if [ -n "$(get password)" ]; then
  printf 'Pelican: http://%s:8000\nUser: doodcraft\nPassword: %s\n' "$NAS_IP" "$(get password)" > /config/pelican-login.txt
fi

echo "== Keys"
touch /config/doodcraft.env
random() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
setting() { # replace or add one line
  { grep -v "^$1=" /config/doodcraft.env || true; echo "$1=$2"; } > /config/new.env
  mv /config/new.env /config/doodcraft.env
}
saved() { sed -n "s/^$1=//p" /config/doodcraft.env; }
if [ "$keys" = new ]; then
  setting PELICAN_APP_KEY "$(get app_key)"
  setting PELICAN_CLIENT_KEY "$(get client_key)"
fi
setting PELICAN_OWNER_ID "$(get owner)"
[ -n "$(saved PROXY_TOKEN)" ] || setting PROXY_TOKEN "$(random)"
[ -n "$(saved VELOCITY_SECRET)" ] || setting VELOCITY_SECRET "$(random)"
# The doodcraft container runs as this user.
mkdir -p /doodcraft-data
chown -R 1000:1000 /doodcraft-data /config/doodcraft.env
chmod 700 /doodcraft-data
chmod 600 /config/doodcraft.env

echo "== Folder for the game host"
rm -rf /to-game-host/doodcraft
mkdir -p /to-game-host/doodcraft
cp -R /game-host/. /to-game-host/doodcraft/
cp -R /proxy /to-game-host/doodcraft/proxy
panel artisan p:node:configuration "$node" > /to-game-host/doodcraft/wings.yml
grep -q '^token: .' /to-game-host/doodcraft/wings.yml || fail "Pelican gave no settings for Wings"
{
  echo "NAS_IP=$NAS_IP"
  echo "GAME_HOST_IP=$GAME_HOST_IP"
  echo "NAS_BACKUP_FOLDER=${NAS_BACKUP_FOLDER:-}"
  echo "JOIN_DOMAIN=$JOIN_DOMAIN"
  echo "PROXY_TOKEN=$(saved PROXY_TOKEN)"
  echo "VELOCITY_SECRET=$(saved VELOCITY_SECRET)"
} > /to-game-host/doodcraft/settings
echo "Done. Copy to-game-host/doodcraft to the game host and run install.sh there."
