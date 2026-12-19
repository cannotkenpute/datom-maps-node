#!/bin/sh
# release.sh — cut a datom-maps-node release and publish both package channels.
#
#   packaging/release.sh [--dry-run]
#
# Steps (idempotent — re-run after bumping VERSION in datom-maps-node.mjs):
#   1. read VERSION, refuse a dirty tree
#   2. build the .deb (packaging/deb/build-deb.sh) and the brew tarball (git archive)
#   3. upload the .deb, the tarball and the formula to sol (map.datom.world)
#   4. rebuild + sign the apt repository on sol (packaging/apt/build-repo.sh)
#   5. rewrite the brew formula (url/sha256/version) and push it to the tap
#      (cannotkenpute/homebrew-tap, Formula/datom-maps-node.rb)
#   6. tag the node repo v<version> and push
#
# Requires: ssh to sol (root), gh (authed), dpkg-deb, gpg on sol.
# The apt signing key lives on sol in /root/.datom-apt/gpg.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1

VERSION=$(sed -n "s/^const VERSION = '\([^']*\)';.*/\1/p" datom-maps-node.mjs | head -1)
[ -n "$VERSION" ] || { echo "no VERSION in datom-maps-node.mjs" >&2; exit 1; }
echo "== datom-maps-node $VERSION"
if [ -n "$(git status --porcelain)" ]; then
  echo "working tree is dirty — commit first" >&2; git status --short >&2; exit 1
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# 1. build
echo "== build deb + tarball"
packaging/deb/build-deb.sh "$TMP" >/dev/null
DEB="$TMP/datom-maps-node_${VERSION}_all.deb"
git archive --format=tar.gz --prefix="datom-maps-node-${VERSION}/" "HEAD" -o "$TMP/datom-maps-node-${VERSION}.tar.gz"
SHA=$(sha256sum "$TMP/datom-maps-node-${VERSION}.tar.gz" | cut -d' ' -f1)
echo "   deb: $(ls -l "$DEB" | awk '{print $5}') bytes, tarball sha256 $SHA"

# 2. formula from the template
FORMULA="$TMP/datom-maps-node.rb"
sed -e "s|https://map.datom.world/brew/datom-maps-node-[0-9.]*\.tar\.gz|https://map.datom.world/brew/datom-maps-node-${VERSION}.tar.gz|" \
    -e "s|sha256 \"[0-9a-f]\{64\}\"|sha256 \"$SHA\"|" \
    packaging/brew/datom-maps-node.rb > "$FORMULA"
grep -q "$SHA" "$FORMULA" || { echo "formula sha not substituted" >&2; exit 1; }

if [ "$DRY" = 1 ]; then
  echo "== dry run: would upload"
  echo "   $DEB -> sol:/root/"
  echo "   tarball -> sol:/var/www/datom-maps/brew/"
  echo "   formula -> sol:/var/www/datom-maps/brew/ + tap repo"
  exit 0
fi

# 3. upload to sol
echo "== upload to sol"
scp -o ConnectTimeout=15 "$DEB" sol:/root/
scp -o ConnectTimeout=15 "$TMP/datom-maps-node-${VERSION}.tar.gz" "$FORMULA" sol:/var/www/datom-maps/brew/
scp -o ConnectTimeout=15 packaging/apt/build-repo.sh sol:/root/build-repo.sh

# 4. rebuild the apt repo on sol (pool keeps only the current deb)
echo "== rebuild apt repo on sol"
ssh -o ConnectTimeout=15 sol "chmod +x /root/build-repo.sh && GNUPGHOME=/root/.datom-apt/gpg /root/build-repo.sh /var/www/datom-maps/apt /root/$(basename "$DEB")" | tail -3

# 5. push the formula to the tap
echo "== push brew formula to tap"
TAP=$(mktemp -d)
if gh repo clone cannotkenpute/homebrew-tap "$TAP" >/dev/null 2>&1; then
  mkdir -p "$TAP/Formula"
  cp "$FORMULA" "$TAP/Formula/datom-maps-node.rb"
  ( cd "$TAP" && git add -A && git -c user.name="cannotkenpute" -c user.email="24555464+cannotkenpute@users.noreply.github.com" \
      commit -q -m "datom-maps-node $VERSION" && git push -q origin HEAD ) && echo "   tap updated"
else
  echo "   tap clone failed — skipped" >&2
fi
rm -rf "$TAP"

# 6. tag
echo "== tag"
git tag -f "v$VERSION" && git push -q -f origin "v$VERSION" && echo "   v$VERSION pushed"

echo "done: apt install datom-maps-node / brew install cannotkenpute/tap/datom-maps-node"
