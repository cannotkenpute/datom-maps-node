#!/bin/sh
# build-deb.sh — build the datom-maps-node Debian package from this repo.
#
#   packaging/deb/build-deb.sh [out-dir]
#
# Produces <out-dir>/datom-maps-node_<version>_all.deb (out-dir defaults to
# ./dist). The package installs the node into /usr/lib/datom-maps-node and
# symlinks datom-maps-node + datom-maps into /usr/bin.
#
# No build deps beyond dpkg-deb (Debian/Ubuntu). The .mjs files are the node
# as-is; Node.js is a runtime dependency (Depends: nodejs).
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${1:-"$ROOT/dist"}
VERSION=$(sed -n "s/^const VERSION = '\([^']*\)';.*/\1/p" "$ROOT/datom-maps-node.mjs" | head -1)
[ -n "$VERSION" ] || { echo "could not read VERSION from datom-maps-node.mjs" >&2; exit 1; }

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

APPDIR="$STAGE/usr/lib/datom-maps-node"
mkdir -p "$APPDIR/vendor" "$STAGE/usr/bin" "$STAGE/DEBIAN"

# the node: entry script + the optional modules it loads dynamically
for f in datom-maps-node.mjs dht.mjs onboarding.mjs replica.mjs datom-sync.mjs README.md CHANGELOG.md LICENSE; do
  install -m 0644 "$ROOT/$f" "$APPDIR/$f"
done
chmod 0755 "$APPDIR/datom-maps-node.mjs"
# vendor: the dao.jing bridge + @noble/hashes
cp -a "$ROOT/vendor/." "$APPDIR/vendor/"
ln -s /usr/lib/datom-maps-node/datom-maps-node.mjs "$STAGE/usr/bin/datom-maps-node"
ln -s /usr/lib/datom-maps-node/datom-maps-node.mjs "$STAGE/usr/bin/datom-maps"

# package metadata
SIZE=$(du -sk "$APPDIR" | cut -f1)
cat > "$STAGE/DEBIAN/control" <<EOF
Package: datom-maps-node
Version: $VERSION
Section: net
Priority: optional
Architecture: all
Depends: nodejs (>= 18)
Recommends: nodejs (>= 22)
Maintainer: datom.maps <nodes@datom.world>
Homepage: https://map.datom.world
Description: outbound-only node for the datom.maps network
 A datom.maps node keeps a verified copy of the map's datom (d5) segments and
 serves them to the network. It is outbound-only: no ports are opened; the
 node dials the hub at https://map.datom.world, announces itself and
 heartbeats.
 .
 Includes the dao.jing.dht content-addressed distribution layer (DHT bridge
 needs Node.js 22 or newer; the node finds a suitable runtime automatically)
 and an onboarding wizard (datom-maps-node onboard).
Installed-Size: $SIZE
EOF

# conffiles: none (config lives in ~/.datom)
mkdir -p "$OUT"
DEB="$OUT/datom-maps-node_${VERSION}_all.deb"
dpkg-deb --root-owner-group --build "$STAGE" "$DEB" >/dev/null
echo "$DEB"
