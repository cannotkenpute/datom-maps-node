# datom-maps-node — Network-Wide Synchronization Implementation Plan

Ground truth for the 15-agent swarm. Every agent MUST read this before starting.

## Architecture facts (verified against live code)

The node syncs over two layers today:
1. **Hub HTTP** (`map.datom.world`) — the *registry + scheduler + datom source of truth*.
   - `GET /api/datoms/head`, `GET /api/datoms/segment/<hash>` → the datom chain.
   - `GET /api/nodes/active?node_id=..&N=16` → hub-computed active-shard plan.
   - `POST /api/nodes/hello` / `/heartbeat` → register + report stats.
2. **dao.jing.dht** (vendored bridge `vendor/jing.js`) — a *content-addressed announce/read* layer.

### The bridge (`hive.jing_bridge`, `vendor/jing.js`, Node >= 22)
14 functions, exact:
```
make_dht_store(path, {ne:peers, pe:publish, de:bindHost, ee:bindPort, mb:maxMessageBytes})
make_file_store(path)   make_mem_store()
materialize(handle, str) -> "blake3-<64hex>"      (store bytes + return content address)
segment_key(str) -> "blake3-<hex>" (same address, no store)
content_hash(str) -> "<64hex>" (bare hex, no prefix)
segment_matches(addr, str) -> bool
dht_announce(handle, addr) -> bool   (advertise to routing table / peers)
dht_step(handle, now)                 (drain UDP traffic, advance work; ~10x/sec)
dht_node_id(handle) -> "<64hex>"      dht_ack_peers(handle)  dht_refusal(handle)
get_value(handle, addr, fallback) -> str|null   (LOCAL store lookup only)
close_store(handle)
```
Content addresses are strict `blake3-` + 64 lowercase hex. A segment FILE name IS its
content hash. Peers are `{host, port}` (UDP).

### VERIFIED experiment result (decisive)
Under Node 22, after `dht_step`, `get_value` returns **20/20** announced segment BODIES
from the local store — announced segments are stored as *bodies*, not just addresses.
So a node that holds a segment can SERVE it; a peer that replicated the announcement
holds the bytes. This means **content-addressed pull is viable**: `materialize` on the
holder + announce pushes bytes; `get_value` reads them.

### Current topology (live)
- `mercury` = this box, `100.92.111.60`, node `n1_UOGDHKDXNM` (local dev node)
- `wabbit` = `100.127.14.47` — peered with mercury via `dht_peers`
- `sol` = `100.120.222.117` = the hub host (its node is currently SOLO, peers:"")
- DHT UDP port 8794. Config keys: dht_enabled, dht_store, dht_peers, dht_publish,
  dht_bind_host, dht_bind_port, dht_max_message_bytes (16 MiB).

### Shard model (must stay consistent)
`shardOf(hash, N) = int(sha256(hash)[0:4] big-endian) % N`, N=16 default. IMPLEMENTED
IDENTICALLY in `replica.mjs` (shardOf) and hub `nodes.clj` (shard-of). Hub assigns
active shards round-robin over online nodes (storage-weighted). Node reconciles its
active set via `replica.reconcile(dir, shards)`.

## File ownership map (NO overlaps — agents edit ONLY their assigned files/regions)

| # | Agent | Owns | Task |
|---|-------|------|------|
| 1 | dht-driver | dht.mjs (new funcs only) | pull/replicate/get/serve primitives |
| 2 | replica-sync | replica.mjs (new funcs) | acquire-missing-segments + reconcile hook |
| 3 | sync-daemon | datom-maps-node.mjs: daemonLoop + syncActive | wire P2P pull into heartbeat/shard loop |
| 4 | manifest | NEW sync-manifest.mjs | copy manifest (materialize+announce root) |
| 5 | cli-sync | datom-maps-node.mjs: entry dispatch + help + menu | `sync` command + keys |
| 6 | config | datom-maps-node.mjs: defaultConfig + loadConfig + cmdConfigure + onboarding flags | new dht/sync config keys |
| 7 | status | datom-maps-node.mjs: cmdStatus + cmdMetrics + dhtStatusLine | show sync/P2P stats |
| 8 | sync-test | NEW test/sync.test.mjs | unit tests for manifest + pull + shard math |
| 9 | replica-fix | replica.mjs: reconcile (existing region) | harden + thread error code for missing |
| 10 | dht-fix | dht.mjs: existing announceSegments/get (existing region) | harden verify + skip logic |
| 11 | protocol-doc | NEW docs/sync-protocol.md | write the wire protocol spec |
| 12 | readme-sync | README.md (sync section only) | document P2P sync to users |
| 13 | changelog | CHANGELOG.md | add 0.9.0 entry (sync) |
| 14 | hub-integration | NEW hub-sync-notes.md (DO NOT edit hub clj) | spec hub endpoint for P2P handoff |
| 15 | e2e-verifier | runs everything (read-mostly, adds verbatim test) | final integration + verification |

### Non-overlap rules for datom-maps-node.mjs (5 agents share it)
- #3 (daemon): OWN daemonLoop + syncActive + beat + any helper they add near them.
- #5 (cli): OWN the entry `else if` dispatch chain + menu display + `help` text.
- #6 (config): OWN defaultConfig(), loadConfig(), cmdConfigure(), and the `--` flags.
- #7 (status): OWN cmdStatus(), cmdMetrics(), dhtStatusLine(), ownDhtAddr().
Each agent re-reads the file before patching and treats the file as live.

## Contract (new functions, agreed signatures)

In `dht.mjs` (agent #1, #10):
```js
export function get(handle, address)                    // EXISTS; keep
export function pullSegment(handle, address)            // NEW: step + get + verify hash, return str|null
export function serveSegment(handle, jsonText)          // NEW: materialize + announce, return addr
export function listLocalAddresses(handle)              // NEW: enumerate announced segment addrs
```

In `replica.mjs` (agent #2, #9):
```js
export function missingSegments(dir, desiredShards)     // NEW: {hash, shard} for assigned-but-absent segments
// reconcile() gains an onMissing callback (agent #9), signature unchanged otherwise.
```

New `sync-manifest.mjs` (agent #4):
```js
export function buildManifest(copyDir, {head, count, shards}) // -> object
export async function publishManifest(cfg, dht, manifest)     // materialize + announce root, return root addr
export function parseManifest(json)                            // validate + normalize
```

New `test/sync.test.mjs` (agent #8): node:test, zero deps, mirrors existing test style.

## Design decisions (binding)

1. **Content-addressed, not log-replicated.** Segments ARE the unit of sync. A
   `blake3-<hash>` address == the segment. Announce == "I hold this"; get_value ==
   "give me the bytes I already replicated."
2. **The hub stays the registry + scheduler** (labels, online state, shard ring). The
   DATA plane moves P2P: a node taking over a shard pulls missing segments from peers
   via the DHT instead of re-downloading the whole chain from the hub.
3. **Copy manifest** (single root) describes the whole replica: `{format, version, head,
   count, generated_at, segments:{hash:shard}}`. One announce → the whole topology.
4. **Fail-fast + graceful**: bridge absent (Node <22) or solo (no peers) → node falls
   back to hub HTTP exactly as today. Never break the existing hub path.
5. **Every new path is additive.** Existing public behavior, exports, and hub API calls
   are unchanged. New CLI: `datom-maps-node sync` + menu key + status lines.

## Verification standard (every agent)

- `node --check <file>` clean.
- Import/exports unchanged where owned by others.
- Any new function has a matching test in test/ (agent #8 integrates; others provide
  the pure functions with exact signatures).
- No network side effects during tests; all tests local (temp dirs, mem store).
- Version: leave VERSION alone (merge owner bumps to 0.9.0 at the end).

## Model + concurrency

- All 15 agents: model deepseek-flash (inherited; no override needed).
- max_concurrent_children = 15 (verified set in config).
- Agents may NOT call delegate_task (flat, one level).
- Each agent reports: files changed, `node --check` result, list of bugs/gaps found.
