#!/bin/sh
# build-repo.sh — build + sign the datom-maps apt repository (flat repo at /apt).
#
#   packaging/apt/build-repo.sh <repo-dir> <deb-file>...
#
# Layout (served at https://map.datom.world/apt):
#
#   pool/main/d/datom-maps-node/datom-maps-node_<ver>_all.deb
#   dists/stable/Release            (unsigned list of hashes)
#   dists/stable/InRelease          (signed, inline clearsign — apt prefers this)
#   dists/stable/Release.gpg        (detached signature)
#   dists/stable/main/binary-amd64/Packages
#   dists/stable/main/binary-amd64/Packages.gz
#   datom-maps.gpg                  (public signing key, for signed-by=)
#
# Signing: GPG key from $GNUPGHOME (default ~/.datom-apt/gpg); the key id is
# read from $APT_KEY_ID or from the first secret key in that keyring.
set -eu

REPO=${1:?usage: build-repo.sh <repo-dir> <deb>...}
shift
[ $# -gt 0 ] || { echo "no .deb files given" >&2; exit 1; }

export GNUPGHOME=${GNUPGHOME:-$HOME/.datom-apt/gpg}
SUITE=stable
COMP=main
ARCH=amd64

DIST="$REPO/dists/$SUITE"
POOL="$REPO/pool/main/d/datom-maps-node"
mkdir -p "$POOL" "$DIST/$COMP/binary-$ARCH"

# 1. pool: copy the .debs in
for d in "$@"; do
  cp -f "$d" "$POOL/"
done
# drop stale versions from the pool (keep only the ones passed in)
for f in "$POOL"/*.deb; do
  [ -e "$f" ] || continue
  keep=0
  for d in "$@"; do [ "$(basename "$d")" = "$(basename "$f")" ] && keep=1; done
  [ "$keep" = 1 ] || rm -f "$f"
done

# 2. Packages (per component/arch)
cd "$REPO"
apt-ftparchive packages pool > "$DIST/$COMP/binary-$ARCH/Packages"
gzip -9 -c "$DIST/$COMP/binary-$ARCH/Packages" > "$DIST/$COMP/binary-$ARCH/Packages.gz"

# 3. Release (hashes of the Packages files)
cat > "$DIST/Release" <<EOF
Origin: datom.maps
Label: datom.maps
Suite: $SUITE
Codename: $SUITE
Architectures: $ARCH
Components: $COMP
Description: datom.maps node packages
Date: $(date -Ru)
EOF
cat >> "$DIST/Release" <<EOF
MD5Sum:
$(cd "$REPO/dists/$SUITE" && for f in $COMP/binary-$ARCH/Packages $COMP/binary-$ARCH/Packages.gz; do printf ' %s %s %s\n' "$(md5sum "$f" | cut -d' ' -f1)" "$(stat -c %s "$f")" "$f"; done)
SHA256:
$(cd "$REPO/dists/$SUITE" && for f in $COMP/binary-$ARCH/Packages $COMP/binary-$ARCH/Packages.gz; do printf ' %s %s %s\n' "$(sha256sum "$f" | cut -d' ' -f1)" "$(stat -c %s "$f")" "$f"; done)
EOF

# 4. sign (InRelease = clearsign, Release.gpg = detached over Release)
KEY_ID=${APT_KEY_ID:-$(gpg --list-secret-keys --with-colons 2>/dev/null | awk -F: '/^sec/{print $5; exit}')}
[ -n "$KEY_ID" ] || { echo "no signing key in $GNUPGHOME (run gpg --gen-key there)" >&2; exit 1; }
rm -f "$DIST/InRelease" "$DIST/Release.gpg"
gpg --batch --yes --pinentry-mode loopback --passphrase '' \
    --local-user "$KEY_ID" --digest-algo SHA256 \
    --clearsign -o "$DIST/InRelease" "$DIST/Release"
gpg --batch --yes --pinentry-mode loopback --passphrase '' \
    --local-user "$KEY_ID" --digest-algo SHA256 \
    --armor --detach-sign -o "$DIST/Release.gpg" "$DIST/Release"

# 5. publish the public key next to the repo so a user can add it with curl
gpg --batch --yes --armor --export "$KEY_ID" > "$REPO/datom-maps.gpg"

echo "repo built: $REPO"
echo "  key: $KEY_ID"
ls -l "$POOL" "$DIST" "$DIST/$COMP/binary-$ARCH"
