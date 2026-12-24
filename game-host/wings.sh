#!/bin/bash
# Install Docker and Wings, Pelican's agent. Used by install.sh and dev/pelican-vm.sh. Safe to run again.
# Usage: wings.sh <version, like v1.0.0>
set -euo pipefail
export NEEDRESTART_SUSPEND=1

export DEBIAN_FRONTEND=noninteractive
command -v docker >/dev/null || { apt-get update -qq && apt-get install -y -qq docker.io >/dev/null; }
if ! /usr/local/bin/wings version 2>/dev/null | grep -qF "${1#v}"; then
  arch=$(dpkg --print-architecture)
  folder=$(mktemp -d)
  cd "$folder"
  base=https://github.com/pelican/wings/releases/download/$1
  curl -fsSLO "$base/wings_linux_$arch"
  curl -fsSLO "$base/checksums.txt"
  sha256sum --check --ignore-missing --strict checksums.txt
  install -m 755 "wings_linux_$arch" /usr/local/bin/wings
  rm -r "$folder"
fi
mkdir -p /etc/pelican
cat > /etc/systemd/system/wings.service <<'UNIT'
[Unit]
Description=Pelican Wings
After=docker.service network-online.target
Wants=network-online.target
Requires=docker.service
# After a power cut the panel may take a while to come back. Never give up on it.
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/local/bin/wings
Restart=on-failure
RestartSec=5
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
