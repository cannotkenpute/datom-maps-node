# datom-maps-node

An **outbound-only node** for the [datom.maps](https://map.datom.world) network.
No ports to open, no build step — just clone and run in any Linux terminal.
On first start it generates an ed25519 key, derives a **static node id**
(`n1_` + 10 base32 chars), sends a hello to the hub, and the hub
authenticates it automatically and lists it at
<https://map.datom.world/nodes>.

```
 ██████╗  █████╗ ████████╗ ██████╗ ███╗   ███╗   ███╗   ███╗ █████╗ ██████╗ ███████╗
 ██╔══██╗██╔══██╗╚══██╔══╝██╔═══██╗████╗ ████║   ████╗ ████║██╔══██╗██╔══██╗██╔════╝
 ██║  ██║███████║   ██║   ██║   ██║██╔████╔██║   ██╔████╔██║███████║██████╔╝███████╗
 ██║  ██║██╔══██║   ██║   ██║   ██║██║╚██╔╝██║   ██║╚██╔╝██║██╔══██║██╔═══╝ ╚════██║
 ██████╔╝██║  ██║   ██║   ╚██████╔╝██║ ╚═╝ ██║   ██║ ╚═╝ ██║██║  ██║██║     ███████║
 ╚═════╝ ╚═╝  ╚═╝   ╚═╝    ╚═════╝ ╚═╝     ╚═╝   ╚═╝     ╚═╝╚═╝  ╚═╝╚═╝     ╚══════╝
                         ███╗   ██╗ ██████╗ ██████╗ ███████╗
                         ████╗  ██║██╔═══██╗██╔══██╗██╔════╝
                         ██╔██╗ ██║██║   ██║██║  ██║█████╗
                         ██║╚██╗██║██║   ██║██║  ██║██╔══╝
                         ██║ ╚████║╚██████╔╝██████╔╝███████╗
                         ╚═╝  ╚═══╝ ╚═════╝ ╚═════╝ ╚══════╝
```

## Install

**apt** (Debian/Ubuntu):

```bash
curl -fsSL https://map.datom.world/apt/install.sh | sudo sh
sudo apt install datom-maps-node
```

or by hand:

```bash
curl -fsSL https://map.datom.world/apt/datom-maps.gpg | sudo gpg --dearmor -o /usr/share/keyrings/datom-maps.gpg
echo "deb [signed-by=/usr/share/keyrings/datom-maps.gpg] https://map.datom.world/apt stable main" | sudo tee /etc/apt/sources.list.d/datom-maps.list
sudo apt update && sudo apt install datom-maps-node
```

**brew** (macOS / Linuxbrew):

```bash
brew tap cannotkenpute/tap
brew install datom-maps-node
# or one line:
brew install cannotkenpute/tap/datom-maps-node
```

**from source**:

```bash
git clone https://github.com/cannotkenpute/datom-maps-node.git
cd datom-maps-node
./install.sh               # symlinks into ~/.local/bin (datom-maps-node, datom-maps)
```

Then run it — a fresh install starts the onboarding wizard:

```bash
datom-maps-node
```

Requires **Node.js 18+** (built-in `fetch`); the DHT bridge needs **Node 22+**
(the node picks a suitable runtime on its own). Nothing else.

The node is **outbound-only**: it never listens on a port. It dials the hub
(`https://map.datom.world`) and keeps a presence heartbeat.

## Onboarding (first run)

A fresh node — no `~/.datom/config.json` yet — walks through three steps when
you start it with no command (`datom-maps-node`, or choose `w setup` in the menu):

1. **Hub** — defaults to `https://map.datom.world`; press enter.
2. **Name this node** — whatever you want it called; this is the `label` the
   hub shows on <https://map.datom.world/nodes>. (Default: your hostname.)
   The node id `n1_…` is derived from the key and does not change.
3. **Datom copy** — the directory where the map data lives. If it is empty, it
   offers to **download a copy** right there (`datom-sync.mjs`: verified,
   resumable d5 segments, 546 segments / ~127 MB), or you can skip and fetch
   it later.

It then saves `config.json`, pings the hub, and offers to **start the node**
(the daemon registers via `/api/nodes/hello` and appears on `/nodes`).

Re-run it any time with `datom-maps-node onboard` (or menu `w`). Rename later
with `datom-maps-node name <label>`.

## Menu

```
 node  box1 · n1_6IQIXSR4VK · running
 copy  53462 datoms (546 segments, 127.0 MB) · head blake3-5871…

 run
  s  start               x  stop               r  restart
 data
  d  datoms · download / offer / clear the map copy
  h  dht    · dao.jing.dht status
  b  bundle · sync the node bundle from the hub
 node
  n  name   · rename this node
  w  setup  · re-run onboarding
  c  config · hub, key settings
  p  ping
  u  update · check the hub for a new version
  i  info   · status + last log lines
  q  quit
```

The header always shows the node name, id and running state, plus the copy
summary. The **`datom-maps`** symlink opens the **configuration UI** directly.

## CLI

```
datom-maps-node onboard       first-run wizard: name, copy, register
datom-maps-node start         start the daemon
datom-maps-node stop          stop it
datom-maps-node restart       stop + start
datom-maps-node status        node, copy and dht status
datom-maps-node logs          last log lines
datom-maps-node datoms        download / offer / clear the local map copy
datom-maps-node dht           dao.jing.dht status (dht get <address>)
datom-maps-node peers         DHT peers: ip:port, node id, label, state
datom-maps-node name [label]  rename this node
datom-maps-node configure     hub URL, heartbeat, dht peers (flags ok)
datom-maps-node bundle        sync the node bundle from the hub
datom-maps-node update        self-update from the hub (shows the new version's notes)
datom-maps-node changelog [v] what changed — all versions, or one version's notes
datom-maps-node version       print the version
```

With no command: the interactive menu — or onboarding on a fresh install.

## Changelog

`datom-maps-node changelog` prints `CHANGELOG.md` (shipped with the node, or
fetched from `https://map.datom.world/api/version/changelog`).
`datom-maps-node changelog 0.7.2` shows one version's notes; `latest` /
`current` work too. `update` prints the new version's notes when an update is
available, and the menu has `g changelog`.

## How registration is automatic

1. On first run the node creates `~/.datom/node.key` (ed25519 seed, mode 600).
2. It derives its **static node id**: `n1_` + `base32(sha256(pubkey))[0:10]`.
   Restarting keeps the same id (the key is the truth).
3. It sends `POST /api/nodes/hello` to the hub — sol authenticates it
   automatically (no token, no signup) and the node appears on
   <https://map.datom.world/nodes>.
4. Every `heartbeat_ms` it `POST /api/nodes/heartbeat` with `{head, datoms}` —
   the hub shows the node's **datom count** on `/nodes`.

## Datoms

If `copy_dir` points at a local verified copy (the output of `datom-sync.mjs`,
e.g. from `Manage datoms → download`), the node:

- reports the **number of datoms it stores** in every heartbeat, and
- offers its **places index** to the hub as a read fallback
  (`POST /api/nodes/offer`, chunked).

When the primary datom source is unreachable, `/api/datoms/query` falls back
to this node-offered index — slower, but the map keeps working.

## State

Everything lives under `~/.datom/` (override with `DATOM_NODE_HOME`):

| file | purpose |
|---|---|
| `config.json` | hub, label, copy_dir, heartbeat |
| `node.key` | ed25519 seed → static node id |
| `node.json` | node id, label, created_at |
| `node.pid` | daemon pid |
| `node.log` | daemon log |

## Install (optional)

```bash
./install.sh     # symlinks datom-maps-node and datom-maps into ~/.local/bin
```

## Replication (active / inactive datoms)

The network holds the whole datom set across many nodes. Each node keeps the
**replicated copy** on disk, but only a share of it **active** (inflated,
ready to serve); the rest is **inactive** (gzip-compressed, ~12% of size).

- Shards: a segment belongs to `sha256(hash) % N` (default `N = 16`, `shards` in config).
- The hub schedules active shards round-robin over the **online** nodes
  (`GET /api/nodes/active?node_id=…&N=16`): the more nodes, the smaller each
  node's active share (2 nodes → 8 shards each, 16 nodes → 1 each).
- When a node goes down, the remaining ones take over its shards: the daemon
  re-syncs every 60 s and **inflates** (gunzip) the missing shards.
- When nodes rejoin, holders **re-compress** their excess shards.

```
copy_dir/
  segments/<hash>.json       replicated copy (source of truth, never deleted)
  active/<hash>.json         active (inflated) — serves reads
  inactive/<hash>.json.gz    inactive (compressed)
  replica.json               shard map + active set + stats
```

The heartbeat reports `active_shards`, `active_N`, `active_datoms`,
`active_bytes`, `inactive_bytes`; `/nodes` shows **Active datoms** and
**Inactive (compressed)** per node.

## dao.jing.dht (content-addressed segment distribution)

The node speaks **`dao.jing.dht`** — the datom.world content-addressed
segment layer. A DHT routes **strict content addresses** (`blake3-<hex>`) to
the bytes; the node's datom segments are already content-addressed (a segment
file's name IS its blake3 hash), so a reader holding an address can find the
segment on any node that holds it.

- **Store**: `dht_store` (default `~/.datom/dht/store.jing`) — a `dao.jing`
  file store, opened with `make_dht_store`.
- **Identity**: `dht_node_id` — 64 hex chars, derived from the store.
- **Publish**: the daemon materializes each **active** segment into the DHT
  store and announces its `blake3-…` address (`dht_announce`). Re-announced
  every 30 s; previously announced addresses are remembered.
- **Step**: the DHT interpreter is stepped every 100 ms (`dht_step(handle,
  Date.now())`), the same cadence the hive-luna daemon uses.
- **Peers**: `dht_peers` (e.g. `1.2.3.4:8794,5.6.7.8:8794`) bootstraps the
  routing table; empty = solo.
- **Bind**: `dht_bind_host` / `dht_bind_port` (default `0.0.0.0:8794`).
  A bind refusal is reported (`dht_refusal`) in the log and status.
- **Message bound**: `dht_max_message_bytes` (default 16 MiB) — the
  store-message ceiling. A segment is one whole d5 file (up to ~7 MB), so the
  bridge's 64 KiB default would refuse most of them; the node raises it so
  every segment can be materialized + announced.
- **Heartbeat**: `dht_node_id`, `dht_announced`, `dht_peers`, `dht_refusal`
  and the `dht` capability are reported to the hub.
- **CLI**: `datom-maps-node dht` (status) · `datom-maps-node dht get <address>`
  (read a segment's bytes from the local DHT store).

Config keys (all defaulted):

```json
{ "dht_enabled": true, "dht_store": "", "dht_peers": "",
  "dht_publish": true, "dht_bind_host": "0.0.0.0", "dht_bind_port": 8794 }
```

The compiled `dao.jing` bridge is vendored at `vendor/jing.js` (shadow-cljs
`hive.jing_bridge`) with its `@noble/hashes` dependency; it needs **Node.js
22+** (it `require()`s an ESM module). `dht.mjs` is the node-side driver.

## Updates (no git needed)

The hub publishes the current node script; the node can update itself:

```
GET  /api/version           -> { ok, version, sha256, size, script_url, bundle_url }
GET  /api/version/script    -> the raw datom-maps-node.mjs
GET  /api/version/bundle    -> { ok, version, files: [{ path, sha256, size, url }] }
GET  /api/version/file/<p>  -> one bundle file (dht.mjs, replica.mjs, datom-sync.mjs, vendor/…)
```

A node is more than its main script: **`dht.mjs`, `replica.mjs` and `vendor/`
(the dao.jing bridge) ride along as the *bundle***. `update` replaces the
script (sha256 verified) and then syncs whatever bundle file differs. A node
updated from an older version that only fetched the script still starts —
`dht.mjs` is loaded dynamically and stays unavailable until the bundle is
pulled (`bundle` command, or automatically on the daemon's next start).

```bash
./datom-maps-node.mjs update      # check + self-replace (sha256 verified), sync the bundle, restart
./datom-maps-node.mjs bundle      # pull the bundle files only (dht.mjs, onboarding.mjs, replica.mjs, vendor/…)
./datom-maps-node.mjs version     # print local version
```

The interactive menu also has **u · update**. The background daemon
checks hourly and re-execs itself after updating, so a running node stays
current without `git pull`.

## License

Public domain — [The Unlicense](LICENSE).
