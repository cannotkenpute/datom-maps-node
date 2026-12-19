# Live Ledger + datom.world-native streaming — build spec (10-agent swarm)

## Philosophy (binding — from the project's own README)
- "everything is data, streams are the universal I/O boundary, semantics emerge
  from interpreters over immutable tuples."
- Canonical facts = immutable `d5` datoms `[entity attribute value tx metadata]`.
  Append-only log, never rewritten.
- HTTP is a `dao.stream.http` boundary: `:http/head` / `:http/chunk` / `:http/end`
  effect tuples stream a body. NO bespoke protocol (no SSE/WSS).
- The stream IS the ledger tail, delivered as `:http/chunk` effects of raw d5
  JSONL lines, then `:http/end`. The client is a pure interpreter over tuples.

## What we build
1. A 5 MB junk **file** → content-addressed d5 segment (16 KiB fragments + a
   blake3 manifest root).
2. Nodes record each fragment acquisition as a d5 `sync/*` fact: to their LOCAL
   ledger (`~/.datom/ledger.d5.jsonl`) AND to the hub's shared
   `nodes-events.d5.jsonl` (batched POST `/api/nodes/sync-event`).
3. The hub streams the shared ledger tail as `:http/chunk` d5 lines (the
   datom.world "live" view — same data as a historical read, streamed).
4. A browser dashboard is a pure interpreter over those tuples — it draws the
   distribution tree (from_node → to_node) as chunks arrive.

## The `sync` event (d5 datom group per acquired fragment)
Each line in the ledger is one JSON array of 5-tuples for ONE event, matching the
existing `nodes-events.d5.jsonl` convention:
```json
[
 ["event:e<ts>-<seq>", "event/type", "sync", <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "event/ts", <ts>, <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "event/node", "<node_id>", <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/segment", "blake3-<64hex>", <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/file", "<blob-root>", <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/from_node", "<peer_id>", <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/from_addr", "host:port", <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/size", <int>, <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/verified", true, <ts>, {"protocol":"datom.world/d5"}]
]
```
- `sync/segment` = the fragment content address; `sync/file` = the manifest root
  (ties fragments to the one 5 MB file); `sync/from_node` = who served it (the
  distribution edge).

## File ownership (10 agents, NO overlaps)
| # | Agent | Owns |
|---|-------|------|
| 1 | ledger-core | NEW ledger.mjs — encode/decode d5 sync facts, local append, read/tail |
| 2 | blob-chunker | NEW blob.mjs — 5MB junk file → 16KiB fragments + blake3 manifest root |
| 3 | sync-emit | gossip.mjs — emit sync facts on fragment pull (calls ledger-core) |
| 4 | hub-route | (sol) nodes.clj — add POST /api/nodes/sync-event + ?type=sync filter |
| 5 | hub-stream | (sol) http_server.clj / nodes.clj — :http/chunk streaming tail endpoint |
| 6 | node-cli | datom-maps-node.mjs — `send <file>` + `ledger` commands (cli region only) |
| 7 | dashboard | NEW watch.html — tuple-interpreter live distribution view |
| 8 | tests | NEW test/ledger.test.mjs — ledger/blob/emit unit + integration |
| 9 | docs | README + docs/live-ledger.md + CHANGELOG |
| 10 | integrator | read-only end-to-end verification |

## Contracts (exact)
ledger.mjs:
```
export function encodeSyncEvent({nodeId, segment, file, fromNode, fromAddr, size, verified, ts}) -> [d5Tuple...]
export function appendLedger(dir, tuples) -> void          // append one JSONL line, mkdir -p
export function readLedger(dir, {since=0, type}) -> {lines, datoms}
export async function postSyncEvent(cfg, tuples) -> bool    // batched POST to hub, never throws
```
blob.mjs:
```
export function makeJunk(sizeBytes=5*1024*1024) -> Buffer   // deterministic LCG bytes
export async function chunkBlob(buf, chunkBytes=16384) -> {fragments:[{key,base64,size}], root, manifest:{protocol:'datom.world/d5', entity:'blob:<root>', datoms, head}}
export function blake3Hex(buf) -> string                    // via vendored bridge content_hash, fallback sha256-hex
```
gossip.mjs (agent 3 adds, keeps existing exports):
```
// inside gossipOnce, after a verified fetchSegment write: append + batch-post a sync fact
```
nodes.clj (agent 4/5): POST /api/nodes/sync-event (validates + log-event! type "sync");
GET /api/nodes/events gains `?type=` filter + `?since=`; stream endpoint emits chunked tail.

## Hard constraints
- NO SSE/WSS. Streaming = :http/chunk effects (datom.world native) on the hub.
- Append-only, d5 5-tuples only. Never rewrite the ledger.
- Nodes stay outbound-only (peer ledger POST is outbound; no new listener).
- Zero new runtime deps on the node (node:crypto/fs/http only). Hub uses existing
  clojure deps (data.json already vendored).
- Every network op never-throws; ledger is observability, not a hard dependency.
- Tests runtime-aware (bridge null on Node 18).

## Verification standard
- node --check clean; hub clj loads via `clojure -M -e "(require ...)"` or a syntax
  check on sol; `node --test test/ledger.test.mjs` green; 43 existing tests still pass.
