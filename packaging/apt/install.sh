#!/bin/sh
# install.sh — add the datom.maps apt repository and install datom-maps-node.
# Served at https://map.datom.world/apt/install.sh
#
#   curl -fsSL https://map.datom.world/apt/install.sh | sudo sh
#
# Safe to re-run (idempotent): rewrites the keyring + sources list, then
# updates and installs the package.
set -eu

BASE="${DATOM_APT_BASE:-https://map.datom.world/apt}"
KEYRING=/usr/share/keyrings/datom-maps.gpg
LIST=/etc/apt/sources.list.d/datom-maps.list

if [ "$(id -u)" != 0 ]; then
  echo "run as root (sudo)" >&2; exit 1
fi

echo "== keyring $KEYRING"
curl -fsSL "$BASE/datom-maps.gpg" | gpg --dearmor --yes -o "$KEYRING"
chmod 0644 "$KEYRING"

echo "== source $LIST"
echo "deb [signed-by=$KEYRING] $BASE stable main" > "$LIST"

echo "== apt update"
apt-get update

echo "== apt install datom-maps-node"
apt-get install -y datom-maps-node

echo
echo "installed: $(command -v datom-maps-node || echo /usr/bin/datom-maps-node)"
echo "next: datom-maps-node   (onboarding wizard)  or  datom-maps-node onboard"
