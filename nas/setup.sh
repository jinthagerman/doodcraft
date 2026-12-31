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
[ -z "${BACKUP_IP:-}" ] || is_ip "$BACKUP_IP" || fail "BACKUP_IP in .env must be an address, like 192.168.1.11, or empty"
[ -n "${JOIN_DOMAIN:-}" ] || fail "set JOIN_DOMAIN in .env, like mc.example.com"
[ "${ACCEPT_MINECRAFT_EULA:-}" = true ] || fail "read https://aka.ms/MinecraftEULA, then set ACCEPT_MINECRAFT_EULA=true in .env"
is_mb() { echo "$1" | grep -qE '^[1-9][0-9]*$'; }
is_mb "${MAX_AWAKE_MEMORY_MB:-}" || fail "set MAX_AWAKE_MEMORY_MB in .env to a number, like 4096"
seen=" $NAS_IP $GAME_HOST_IP game-host "
for host in ${MORE_GAME_HOSTS:-}; do
  name=${host%%=*} rest=${host#*=}
  ip=${rest%%=*} memory=${rest#*=}
  echo "$name" | grep -qE '^[a-z0-9-]+$' && is_ip "$ip" && is_mb "$memory" ||
    fail "MORE_GAME_HOSTS in .env must look like mini=192.168.1.21=8192, with a space before the next one"
  case "$seen" in *" $name "*|*" $ip "*) fail "MORE_GAME_HOSTS in .env has a name or address that is used already: $host" ;; esac
  seen="$seen$name $ip "
done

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
cp /setup/php-small.conf /pelican-data/php-small.conf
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
# Players connect to Velocity, so it gets these two and none of Pelican's keys. It runs as user 1001.
(umask 077; printf 'PROXY_TOKEN=%s\nVELOCITY_FORWARDING_SECRET=%s\n' "$(saved PROXY_TOKEN)" "$(saved VELOCITY_SECRET)" > /proxy-config/proxy.env)
chown -R 1001:1001 /proxy-config
chmod 700 /proxy-config
# The doodcraft container runs as this user.
mkdir -p /doodcraft-data
chown -R 1000:1000 /doodcraft-data /config/doodcraft.env
chmod 700 /doodcraft-data

echo "== Folders for the game hosts"
rm -rf /to-game-host/doodcraft /to-game-host/doodcraft-*
folder() { # everything one host needs: folder name, Pelican's number, address
  to=/to-game-host/$1
  mkdir -p "$to"
  cp -R /game-host/. "$to/"
  panel artisan p:node:configuration "$2" > "$to/wings.yml"
  grep -q '^token: .' "$to/wings.yml" || fail "Pelican gave no settings for Wings"
  {
    echo "NAS_IP=$NAS_IP"
    echo "DOODCRAFT_PORT=${DOODCRAFT_PORT:-8080}"
    echo "GAME_HOST_IP=$3"
    echo "NAS_BACKUP_FOLDER=${NAS_BACKUP_FOLDER:-}"
    echo "BACKUP_IP=${BACKUP_IP:-$NAS_IP}"
  } > "$to/settings"
}
folder doodcraft "$node" "$GAME_HOST_IP"
hosts="$node,game-host,http://$GAME_HOST_IP:8081,$MAX_AWAKE_MEMORY_MB"
for host in ${MORE_GAME_HOSTS:-}; do
  name=${host%%=*} rest=${host#*=}
  ip=${rest%%=*} memory=${rest#*=}
  result=$(panel /setup/pelican.php "$name" "$ip" "$ip" 25570 25599 8081 keep)
  node=$(get node)
  [ -n "$node" ] || fail "Pelican did not answer as expected"
  folder "doodcraft-$name" "$node" "$ip"
  hosts="$hosts $node,$name,http://$ip:8081,$memory"
done
setting GAME_HOSTS "$hosts"
chown 1000:1000 /config/doodcraft.env
chmod 600 /config/doodcraft.env
echo "Done. Copy each folder in to-game-host to its game host and run install.sh there."
