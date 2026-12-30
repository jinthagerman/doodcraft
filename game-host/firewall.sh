#!/bin/bash
# Keep worlds away from everything else at home, in case a mod is malicious. Used by install.sh. Safe to run again.
# Usage: firewall.sh <NAS address> <port of doodcraft's page on it>
set -euo pipefail
NAS_IP=$1
PORT=$2
export NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive
command -v nft >/dev/null || { apt-get update -qq && apt-get install -y -qq nftables >/dev/null; }

mkdir -p /etc/doodcraft
# Tables of our own: Docker leaves them alone, and whatever they drop stays dropped, whatever Docker's own rules say.
# pelican0 is the network Wings puts every world in, and every install.
cat > /etc/doodcraft/firewall.new <<END
table inet doodcraft
delete table inet doodcraft
table bridge doodcraft
delete table bridge doodcraft

table inet doodcraft {
  chain forward {
    type filter hook forward priority filter - 5; policy accept;
    iifname != "pelican0" oifname != "pelican0" accept
    ct state established,related accept
    # Players come through Velocity on the NAS, and doodcraft looks from there how worlds are doing.
    iifname != "pelican0" ip saddr $NAS_IP accept
    iifname != "pelican0" drop
    # Worlds that are moved are fetched from doodcraft.
    ip daddr $NAS_IP tcp dport $PORT accept
    # Everything that isn't the internet. Refused rather than dropped, so that nothing sits waiting for an answer.
    ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3 } reject with icmpx admin-prohibited
    # Devices at home have public addresses in IPv6, so those can't be told apart.
    meta nfproto ipv6 reject with icmpx admin-prohibited
  }
  # This machine itself: SSH, Wings, and the ports of other worlds.
  chain input {
    type filter hook input priority filter - 5; policy accept;
    iifname "pelican0" ct state established,related accept
    iifname "pelican0" reject with icmpx admin-prohibited
  }
}

# From one world straight to another.
table bridge doodcraft {
  chain forward {
    type filter hook forward priority filter; policy accept;
    meta ibrname "pelican0" drop
  }
}
END
nft --check --file /etc/doodcraft/firewall.new
mv /etc/doodcraft/firewall.new /etc/doodcraft/firewall.nft

cat > /etc/systemd/system/doodcraft-firewall.service <<'END'
[Unit]
Description=Keeps Minecraft worlds away from the home network
After=nftables.service ufw.service
Before=docker.service wings.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft --file /etc/doodcraft/firewall.nft
ExecReload=/usr/sbin/nft --file /etc/doodcraft/firewall.nft

[Install]
WantedBy=multi-user.target
END
# No worlds without it.
mkdir -p /etc/systemd/system/wings.service.d
printf '[Unit]\nRequires=doodcraft-firewall.service\nAfter=doodcraft-firewall.service\n' > /etc/systemd/system/wings.service.d/firewall.conf
systemctl daemon-reload
systemctl enable -q doodcraft-firewall
systemctl start doodcraft-firewall
systemctl reload doodcraft-firewall # in case it was running with older rules
