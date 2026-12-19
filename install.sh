#!/bin/sh
# install.sh — put `datom-maps-node` and the `datom-maps` config-UI symlink
# on PATH (~/.local/bin). No sudo needed.
set -e
DIR=$(cd "$(dirname "$0")" && pwd)
BIN="${PREFIX:-$HOME/.local/bin}"
mkdir -p "$BIN"
ln -sf "$DIR/datom-maps-node.mjs" "$BIN/datom-maps-node"
ln -sf "$DIR/datom-maps-node.mjs" "$BIN/datom-maps"
chmod +x "$DIR/datom-maps-node.mjs"
echo "installed: $BIN/datom-maps-node"
echo "installed: $BIN/datom-maps  (configuration UI)"
case ":$PATH:" in *":$BIN:"*) ;; *) echo "note: $BIN is not on PATH — add it:  export PATH=\"$BIN:\$PATH\"";; esac
