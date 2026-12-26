#!/bin/bash
# Make this machine run the worlds: Wings, Velocity, and world backups on the NAS. Safe to run again.
# The NAS puts this file in a folder together with everything it needs. Run it there: sudo bash install.sh
set -euo pipefail
export NEEDRESTART_SUSPEND=1
cd "$(dirname "$0")"
fail() { echo; echo "PROBLEM: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "run this with sudo"
command -v apt-get >/dev/null && [ -d /run/systemd/system ] || fail "this needs Ubuntu or Debian"
[ -f settings ] && [ -f wings.yml ] || fail "copy the whole to-game-host/doodcraft folder from the NAS, then run install.sh in it"
chmod 700 .
get() { sed -n "s/^$1=//p" settings; }
NAS_IP=$(get NAS_IP)
GAME_HOST_IP=$(get GAME_HOST_IP)
FOLDER=$(get NAS_BACKUP_FOLDER)
MOUNT=/mnt/doodcraft-backups

echo "== Checking the network"
hostname -I | tr ' ' '\n' | grep -qxF "$GAME_HOST_IP" ||
  fail "this machine's address is $(hostname -I | cut -d' ' -f1), but the NAS expects $GAME_HOST_IP. Change GAME_HOST_IP on the NAS, build the project again and copy the folder again."
command -v curl >/dev/null || { apt-get update -qq; apt-get install -y -qq curl >/dev/null; }
for url in "http://$NAS_IP:8000/up" "http://$NAS_IP:8080/"; do
  # It may still be starting.
  curl -fs -m 10 --retry 12 --retry-delay 5 --retry-all-errors --retry-max-time 60 -o /dev/null "$url" || fail "can't reach $url. Is the project running on the NAS?"
done

echo "== Docker and Wings"
bash ./wings.sh v1.0.0

BACKUPS=/var/lib/pelican/backups
UNIT=$(systemd-escape --path "$MOUNT")
if [ -n "$FOLDER" ]; then
  echo "== Backup folder on the NAS"
  command -v mount.nfs >/dev/null || { apt-get update -qq; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nfs-common >/dev/null; }
  mkdir -p "$MOUNT"
  # Mounted when needed. If the NAS is off, backups fail, and never quietly land on this machine's own disk.
  cat > "/etc/systemd/system/$UNIT.mount" <<END
[Unit]
Description=World backups on the NAS

[Mount]
What=$NAS_IP:$FOLDER
Where=$MOUNT
Type=nfs
Options=soft,timeo=100,retrans=3,noatime,nosuid,nodev,noexec
TimeoutSec=30
END
  cat > "/etc/systemd/system/$UNIT.automount" <<END
[Unit]
Description=World backups on the NAS, mounted when needed

[Automount]
Where=$MOUNT

[Install]
WantedBy=multi-user.target
END
  systemctl daemon-reload
  systemctl stop wings 2>/dev/null || true
  systemctl stop "$UNIT.automount" "$UNIT.mount" 2>/dev/null || true
  systemctl enable -q "$UNIT.automount"
  systemctl start "$UNIT.automount"
  test="$MOUNT/.doodcraft-test"
  { echo works > "$test" && [ "$(cat "$test")" = works ] && rm "$test"; } ||
    fail "can't write to $FOLDER on the NAS. Check that NFS is on and that the folder allows $GAME_HOST_IP to read and write."
  BACKUPS=$MOUNT/worlds
elif [ -f "/etc/systemd/system/$UNIT.automount" ]; then
  systemctl disable -q --now "$UNIT.automount" || true
fi

echo "== Connecting to Pelican"
(umask 077; sed "s|^system:\$|system:\n  backup_directory: $BACKUPS|" wings.yml > /etc/pelican/config.yml)
grep -qxF "  backup_directory: $BACKUPS" /etc/pelican/config.yml || fail "Pelican's settings for Wings look different than expected"
systemctl enable -q wings
systemctl restart wings
for _ in $(seq 60); do
  # Wings refuses this without its token, but only answers at all once it has reached the panel.
  if [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' "http://$GAME_HOST_IP:8081/api/system")" = 401 ]; then ready=1; break; fi
  sleep 1
done
[ -n "${ready:-}" ] || { journalctl -u wings -n 20 --no-pager >&2; fail "Wings did not start"; }

if [ "$(get PROXY)" = no ]; then
  # Players connect to the first game host, which reaches the worlds here over the home network.
  echo
  echo "Ready. Worlds will use this machine when there is more room here, or when another one is off."
  echo "Forward nothing on your router to it. This folder holds keys and is no longer needed. Delete it here and on the NAS: rm -r '$PWD'"
  exit 0
fi

echo "== Velocity"
PROXY_TOKEN=$(get PROXY_TOKEN) VELOCITY_SECRET=$(get VELOCITY_SECRET) DOODCRAFT_URL=http://$NAS_IP:8080 bash ./velocity.sh ./proxy
code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' \
  -H @<(echo "Authorization: Bearer $(get PROXY_TOKEN)") "http://$NAS_IP:8080/api/proxy/join")
[ "$code" = 403 ] || fail "doodcraft did not accept Velocity's token (answer $code). Copy the folder from the NAS again."

if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
  echo "NOTE: the ufw firewall is on. Allow 25565/tcp for players, and 8081/tcp from your home network for Pelican."
fi
echo
echo "Ready. This machine has $(awk '/MemTotal/ {printf "%.0f", $2/1048576}' /proc/meminfo) GB of memory; MAX_AWAKE_MEMORY_MB on the NAS decides how much of it worlds may use."
echo "Forward only TCP port 25565 on your router, to $GAME_HOST_IP."
echo "This folder holds keys and is no longer needed. Delete it here and on the NAS: rm -r '$PWD'"
