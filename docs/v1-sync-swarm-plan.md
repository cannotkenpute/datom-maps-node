# datom-maps-node v1.0 — Full Network Sync (tailnet + public internet)

Binding spec for the 15-agent swarm. Every agent MUST read this before starting.

## THE DECISIVE FACT (empirically proven, do not relitigate)

**dao.jing.dht does NOT replicate value bytes between nodes.** Proven by a
controlled loopback test: two nodes, mutually peered, stable binds, 15s sustained
`dht_step` — the receiver's store stayed 0 bytes after the announcer materialized
+ announced a probe. `get_value` reads LOCALLY only; `dht_announce` registers an
address locally only. The bridge has core `replicate`/`gap` keywords internally
but they are not wired to cross-peer byte movement in the vendored `vendor/jing.js`.

Consequence: v1.0 full sync CANNOT be built on the DHT bridge as a data plane.
It needs a NEW transport. The DHT bridge remains useful only as a **content
addresser** (materialize/segment_key/content_hash for verification) and a
**rendezvous/announce board** (who announces what), NOT for moving bytes.

## v1.0 ARCHITECTURE (what the agents build)

Three layers:

1. **Peer transport (NEW)** — a TCP/HTTP endpoint on each node (the "datom
   endpoint") that serves segment bytes to other nodes and advertises reachability.
   - Listens outbound-friendly: defaults OFF (outbound-only preserved); enabled via
     config `peer_enabled` / `peer_host` / `peer_port` (default 8790 TCP).
   - Endpoints (must all be added — a coherent REST surface):
     - `GET /segment/<blake3-hex>` — serve one segment's raw JSON bytes (from
       segments/ or active/), verified by content hash, else 404.
     - `GET /manifest` — the node's copy manifest (stable, timestamp-free).
     - `GET /segments` — list of segment hashes this node holds (for gossip diff).
     - `GET /health` — liveness + node id + version.
   - Authentication: capability token (node's own id signed) optional in v1.0;
     keep it simple + safe (no path traversal, size caps, only serve what's held).

2. **Copy manifest v2 (stable content address)** — drop `created_at`/timestamps so
   the manifest's `blake3-<hex>` root is a STABLE address. Fields:
   `{format:"datom-maps-copy/2", version, head, count, segments:{hash:shard}, node_id, peer_addrs:[host:port,...]}`.

3. **Gossip + pull loop (the sync engine)** — each node, on a timer (`sync_gossip_ms`,
   default 30s), for each peer:
   - fetch the peer's `/manifest`, diff mine-vs-theirs (`segmentsMissingFrom`),
   - for missing hashes, `GET /segment/<hash>`, verify content hash, write to
     `segments/<hash>.json`, then `reconcile`.
   - This is the "fragments appear on all nodes automatically" mechanic.
   - Works over tailnet (peer_addrs = tailscale IPs) and public internet
     (peer_addrs = public IPs on sol/luna). No change in mechanism, just addresses.

## Reachability (tailnet vs public — NOT tested yet, per user)

- Tailnet: peers dial `100.x.x.x:8790`. Works today (Transport = Tailscale).
- Public: sol/luna expose their public IP (`68.183.229.229` / `157.245.158.189`
  :8790) to off-tailnet nodes. User will open ports; we ONLY build the code + config
  to support it, we do not test public reachability this cycle.
- `peer_addrs` lists ALL dialable addresses per node, so a peer can try tailnet then
  public. Lookup should prefer nearest/private first.

## Hard constraints (binding)

- DEFAULT OFF: outbound-only nodes must keep working with zero config change.
  `peer_enabled=false` → no listener, no gossip egress (except hub HTTP as today).
- The hub stays the registry + scheduler + datom source of last resort. Nodes pull
  from PEERS first, hub fallback second.
- Never break existing exports, CLI, or hub API calls. All additive.
- Content verification is mandatory on every inbound segment (blake3). Never write
  unverified bytes.
- No path traversal, no unbounded reads, size caps (segment ~7MB max).
- Tests must be runtime-aware (bridge null on Node 18). Zero new runtime deps
  (use node:http, node net, node crypto — all built in).

## File ownership map (NO overlaps)

| # | Agent | Owns | Task |
|---|-------|------|------|
| 1 | peer-server | NEW peer-server.mjs | the TCP/HTTP datom endpoint (server side) |
| 2 | peer-client | NEW peer-client.mjs | fetch manifest/segment from a peer |
| 3 | gossip | NEW gossip.mjs | diff + pull loop driver (calls 1+2+manifest) |
| 4 | manifest-v2 | sync-manifest.mjs (add v2, keep v1) | stable copy-manifest/2 shape |
| 5 | daemon-wire | datom-maps-node.mjs daemonLoop/syncActive | start/stop server + gossip timer |
| 6 | config | datom-maps-node.mjs defaultConfig/cmdConfigure | peer_* + sync_gossip_* keys + flags |
| 7 | cli | datom-maps-node.mjs dispatch/menu/help | `sync`, `peers`, `manifest` commands |
| 8 | status | datom-maps-node.mjs cmdStatus/cmdMetrics | surface gossip/peer/transport state |
| 9 | peer-test | NEW test/peer.test.mjs | server+client+gossip+manifest unit tests |
| 10 | dht-advertise | dht.mjs (new func, isolated) | publish/read stable manifest root over DHT |
| 11 | security | peer-server.mjs + peer-client.mjs (hardening) | traversal, caps, auth token, timeouts |
| 12 | protocol-doc | NEW docs/peer-protocol.md | the wire protocol spec |
| 13 | readme | README.md (new "Network sync" section) | document v1.0 sync + config |
| 14 | changelog | CHANGELOG.md | 1.0.0 entry under 0.9.0 |
| 15 | integrator | (read-only verify) | end-to-end verification + report |

Rules for the 5 agents sharing datom-maps-node.mjs: strict regions as above (daemon,
config, cli, status). Re-read before each patch; the file is live.

## Contracts (exact signatures)

peer-server.mjs:
```
export function createServer(cfg, deps) -> http.Server   // deps: {nodeId, head, copyDir, log}
export function startServer(cfg, deps) -> {server, port, addrs}
export function handleSegment(copyDir, hash) -> {body, size} | null
```
peer-client.mjs:
```
export async function fetchManifest(addr) -> obj | null
export async function fetchSegment(addr, hash) -> {text, verified} | null
export async function fetchHealth(addr) -> obj | null
export function peerAddrs(cfg) -> [addr]   // tailnet first, then public
```
gossip.mjs:
```
export async function gossipOnce(cfg, state, log) -> {pulled, missing, errors}
export function diffManifests(mine, theirs) -> [{hash, shard}]
```
sync-manifest.mjs (add, keep v1 exports intact):
```
export function buildManifestV2(copyDir, {head, nodeId, peerAddrs, shards}) -> obj
export function parseManifestV2(jsonOrObj) -> obj   // also accepts v1? no — separate
```

## Verification standard
- `node --check` clean on every edited file.
- `node --test test/*.test.mjs` all green (existing node.test + sync.test + new peer.test).
- New server must start, serve a real segment, and tear down cleanly (no port leak).
- Gossip must actually pull a missing segment from a locally-spun peer in tests.
- Version: bump is the integrator/owner's call at the end (target 1.0.0).
