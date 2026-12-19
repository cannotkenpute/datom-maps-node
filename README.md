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
 ██║  ██║██╔══██║   ██║   ██║   ██║██║╚██╔╝██║   ██║╚██╔╝██║██╔══██║██╔══██╗╚════██║
 ██████╔╝██║  ██║   ██║   ╚██████╔╝██║ ╚═╝ ██║   ██║ ╚═╝ ██║██║  ██║██║  ██║███████║
 ╚═════╝ ╚═╝  ╚═╝   ╚═╝    ╚═════╝ ╚═╝     ╚═╝   ╚═╝     ╚═╝╚═╝  ╚═╝╚═╝  ╚═╝╚══════╝
                         ███╗   ██╗ ██████╗ ██████╗ ███████╗
                         ████╗  ██║██╔═══██╗██╔══██╗██╔════╝
                         ██╔██╗ ██║██║   ██║██║  ██║█████╗
                         ██║╚██╗██║██║   ██║██║  ██║██╔══╝
                         ██║ ╚████║╚██████╔╝██████╔╝███████╗
                         ╚═╝  ╚═══╝ ╚═════╝ ╚═════╝ ╚══════╝
```

## Quick start

```bash
git clone https://github.com/cannotkenpute/datom-maps-node.git
cd datom-maps-node
./install.sh               # symlinks into ~/.local/bin (datom-maps-node, datom-maps)
datom-maps-node            # first run starts the onboarding wizard
```

| Requirement | Version | Why |
|---|---|---|
| **Node.js** | **18+** | built-in `fetch` (the node script itself) |
| **Node.js for the DHT bridge** | **22+** | `dao.jing.dht` `require()`s an ESM module |

There is no dual-install chore: the node picks a suitable runtime on its own
(`nodeBin()` prefers the current runtime when it is ≥ 22, else `DATOM_NODE_BIN`,
else a Node ≥ 22 it finds under `/opt`, `nvm`, etc.). Nothing else to install.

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
  S  storage · how much disk the node may use (affects contribution)
  p  ping
  P  peers  · DHT peers: ip:port, node id, state
  u  update · check the hub for a new version
  g  changelog · what changed (changelog [version])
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
datom-maps-node name [label]  rename this node
datom-maps-node configure     hub URL, heartbeat, dht peers, storage cap (--storage 2GB; flags ok)
datom-maps-node ping          hub + node + dht reachability
datom-maps-node peers         DHT peers: ip:port, node id, label, state
datom-maps-node bundle        sync the node bundle from the hub
datom-maps-node update        self-update from the hub (shows the new version's notes)
datom-maps-node changelog [v] what changed — all versions, or one version's notes
datom-maps-node version       print the version
```

With no command: the interactive menu — or onboarding on a fresh install.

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

## Environment variables

| Variable | Effect |
|---|---|
| `DATOM_NODE_HOME` | Override the node home dir (default `~/.datom`) — where `config.json`, `node.key`, `node.json`, `node.pid`, `node.log` live. |
| `DATOM_DHT_PEERS` | DHT bootstrap peers (`host:port,host:port`), used only when `dht_peers` is not set in `config.json`. |
| `DATOM_NODE_BIN` | Explicit Node binary to run the DHT bridge with (must be Node ≥ 22). |
| `NVM_DIR` | `nvm` install dir searched for a Node ≥ 22 (in addition to `~/.nvm`). |
| `DATOM_SYNC_LIMIT` | Passed as `--limit` to `datom-sync.mjs` during a copy download (cap the sync). |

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

## Storage cap (contribution)

You choose how much disk the node may take for its replica: `storage_mb`
in `config.json`, `datom-maps-node configure --storage 2GB`, the menu's
`S`, or the onboarding wizard (`0` / blank = unlimited).

```
datom-maps-node configure --storage 2GB      # or 500MB, 0 = unlimited
datom-maps-node status                       # storage  2.0 GB cap · replica 164.1 MB on disk
```

The cap is reported to the hub in hello/heartbeat (`storage_mb`) and **weights
the shard scheduler**: the ring repeats a node's id once per GB of declared cap
(min 1, max 8), so a 4 GB node holds about four times the active shards of an
unlimited/1 GB node (equal weights = the plain round-robin). That is the
contribution: a bigger declared cap earns a bigger share of the active map
data. `/nodes` shows a **Storage** column (cap · weight · used) and the menu
header shows the cap vs the replica's disk use.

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

## Network sync (P2P over the DHT)

Beyond the hub's HTTP data plane, the node can synchronize its **whole
replica** peer-to-peer over `dao.jing.dht`. The hub stays the registry and
scheduler (labels, online state, the shard ring); the *data* moves directly
between nodes as content-addressed segments. Because a segment file's name IS
its `blake3-…` hash, "announce" means "I hold these bytes" and a peer that
replicated the announcement can serve them back on demand.

- **`datom-maps-node sync`** — prints the copy summary, builds a **copy
  manifest** describing the entire replica (`head`, datom count, and the
  `segment → shard` map), then materializes + announces that single root over
  the DHT. It reports the manifest's **`blake3-…` root** so any peer holding
  the announcement can reconstruct the full topology from one address.

- **Discovery + pull** — on shard takeover (a peer going down), the daemon
  reads a peer's copy manifest to learn its topology, then **pulls only the
  missing segments** from peers instead of re-downloading the chain from the
  hub. Every pulled segment is **content-addressed and hash-verified** — an
  address that does not match its `blake3` checksum is refused.

- **Fail-safe fallback** — when the DHT bridge is absent (Node < 22) or the
  node is solo (no `dht_peers`), sync falls back to **hub HTTP exactly as
  before**. The existing hub path is never broken by P2P sync.

New config keys (all defaulted):

| Key | Default | Meaning |
|---|---|---|
| `sync_enabled` | `true` | Enable P2P sync over the DHT. |
| `sync_pull_from_peers` | `true` | Pull missing segments from peers on shard takeover. |
| `sync_peers_limit` | `16` | Maximum peers to sync from at once. |
| `sync_pull_batch` | `4` | Segments pulled in each batch from a peer. |

```bash
datom-maps-node sync     # summary + published manifest → blake3-… root
```

The DHT bridge still needs **Node.js ≥ 22** (`dao.jing.dht` `require()`s an
ESM module); the node keeps finding a suitable runtime on its own, and sync
degrades gracefully to the hub path when it cannot.

## Network sync (P2P over the datom endpoint)

The DHT bridge routes content *addresses* but does not move segment *bytes*
between nodes; for full peer-to-peer sync the node adds a **TCP/HTTP datom
endpoint** that serves segment bytes directly. It is **outbound-friendly by
default**: `peer_enabled` is OFF, so an outbound-only node keeps working with
zero config change — no listener, no gossip egress. Enabling it turns the node
into a peer that other nodes can pull missing segments from.

- **The datom endpoint** — a small TCP/HTTP server on each enabled peer, built
  on `node:http`. It serves a coherent REST surface:
  - `GET /segment/<blake3-hex>` — one segment's raw JSON bytes (from `segments/`
    or `active/`), verified by content hash, else `404`.
  - `GET /manifest` — the node's copy manifest (stable, timestamp-free).
  - `GET /segments` — the list of segment hashes this node holds (for gossip
    diff).
  - `GET /health` — liveness + node id + version.

- **Gossip + pull loop** — on a timer (`sync_gossip_ms`, default 30 s), for each
  peer the node fetches the peer's `/manifest`, diffs its own copy against it
  (missing hashes only), then `GET /segment/<hash>` for each missing one,
  **verifies the content hash**, writes it to `segments/<hash>.json`, and
  `reconcile`s. This is how fragments appear on every node automatically.
  Content verification is mandatory on every inbound segment — unverified bytes
  are never written.

- **Copy manifest v2** — a stable, timestamp-free form (`datom-maps-copy/2`)
  whose root `blake3-<hex>` is a stable address, so one address reconstructs the
  full topology. Fields: `format`, `version`, `head`, `count`, `segments`
  (`hash → shard`), `node_id`, `peer_addrs`.

- **Reachability (tailnet vs public)** — `peer_addrs` lists *all* dialable
  addresses per node, tailnet first then public, so a peer can try the nearest
  private address before falling back to a public one. On tailnet, peers dial
  `100.x.x.x:8790`; `sol`/`luna` can additionally expose their public IP
  (`:8790`) to off-tailnet nodes. The mechanism is identical either way — only
  the addresses differ. (Opening the public ports is a deployment step; the
  node ships the code + config to support it.)

- **`datom-maps-node manifest`** — builds and prints the copy manifest v2 for
  the local replica (head, count, and the `segment → shard` map), reporting its
  stable `blake3-…` root.

New config keys (all defaulted):

| Key | Default | Meaning |
|---|---|---|
| `peer_enabled` | `false` | Enable the datom endpoint (listener + gossip egress). OFF keeps the node outbound-only. |
| `peer_host` | — | Interface the datom endpoint binds to. |
| `peer_port` | `8790` | TCP port the datom endpoint listens on. |
| `peer_addrs` | — | All dialable addresses for this node (`host:port`, tailnet first then public). |
| `sync_gossip_ms` | `30000` | Gossip + pull loop interval, in milliseconds. |

```bash
datom-maps-node manifest     # build + print copy manifest v2 → blake3-… root
```

The hub remains the registry, scheduler and datom source of last resort: nodes
pull from **peers first**, hub fallback second. The endpoint is hardened
against path traversal and unbounded reads (segment size cap ~7 MB).

## Live distribution ledger

Every fragment a node acquires is recorded as a **d5 sync fact** — an
append-only `sync/*` event the node writes to its local ledger and posts to the
hub's shared ledger. The hub streams that ledger tail as native
`:http/chunk` effects, and a browser dashboard interprets the tuples to draw
the live distribution tree. No bespoke protocol: the stream is the same d5
data a historical read returns, just delivered live.

- **`send`** — `datom-maps-node send --junk 5MB` (or `send <file>`) generates a
  5 MB junk file (or loads an existing one), content-addresses it (16 KiB
  fragments + a `blake3` manifest root), and pushes it into the DHT so peers
  pull it. Each fragment a node acquires produces a `sync/*` fact.

- **Local ledger** — each node appends the `sync` facts to
  `~/.datom/ledger.d5.jsonl` (one JSONL line = one event's 5-tuples). The same
  facts are batched to the hub's shared ledger via `POST /api/nodes/sync-event`.

- **`ledger`** — `datom-maps-node ledger` reads the local ledger back
  (optionally filtered by `type` / `since`) and prints the sync facts.

- **Live dashboard** — `watch.html` tails `GET /api/nodes/events?type=sync` and
  renders the distribution tree (`from_node → to_node`) as chunks arrive. The
  stream is the **`:http/chunk` datom.world-native** effect (`:http/head` →
  `:http/chunk` raw d5 JSONL lines → `:http/end`), **not SSE/WSS**.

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

## Troubleshooting

- **`⚠ hub not reachable (…)` on start** — the hub could not be reached at
  start time; the daemon keeps retrying its heartbeat in the background, so
  this usually clears on its own. Check your connection or `configure` a
  different hub.
- **`dht bridge unavailable` / `Node … is too old for the dao.jing bridge`** —
  the DHT bridge needs Node ≥ 22. The node normally finds one on its own
  (`nodeBin()`); if it cannot, set `DATOM_NODE_BIN` to a Node ≥ 22 binary, or
  install Node 22.
- **`datom-sync.mjs not found next to this install`** — only the main script
  was fetched (an in-place update from an older version), so the copy-download
  helper is missing. Pull the rest with `datom-maps-node bundle`.
- **`storage over cap: … used > … cap`** — the replica uses more disk than
  `storage_mb` allows. Either raise the cap (`datom-maps-node configure
  --storage 2GB` / menu `S`) or clear the copy (`datom-maps-node datoms` →
  clear).
- **`dht bind refused` / `dht_refusal`** — the DHT bind port is already in use
  (another process, or a second node). Change `dht_bind_port` (default `8794`)
  via `configure` (`--dht-port`) or in `config.json`.

## License

Public domain — [The Unlicense](LICENSE).
