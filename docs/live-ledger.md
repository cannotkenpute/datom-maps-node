# Live ledger + datom.world-native streaming

The live distribution ledger records, on every node, when and from whom a
fragment was acquired — and streams that history to the network as a **live**
view. It is an evolution of the project's own philosophy applied to
observability: *everything is data, streams are the universal I/O boundary,
semantics emerge from interpreters over immutable tuples.*

## datom.world philosophy (binding)

- Canonical facts are immutable **`d5` datoms** — `[entity attribute value tx
  metadata]` — in an **append-only log** that is never rewritten.
- **Streams are the universal I/O boundary.** HTTP is a `dao.stream.http`
  boundary: `:http/head` / `:http/chunk` / `:http/end` effect tuples stream a
  body. There is **no bespoke protocol** — no SSE, no WSS.
- The stream **IS** the ledger tail: delivered as `:http/chunk` effects of raw
  d5 JSONL lines, then `:http/end`. A client is a **pure interpreter** over
  those tuples — the same data a historical read returns, streamed live.
- Semantics (the distribution tree, the dashboard) emerge from the interpreter,
  not from a custom wire format.

## The sync event schema

Each line in a ledger is one JSON array of 5-tuples describing **one fragment
acquisition**, matching the existing `nodes-events.d5.jsonl` convention. The
entity is `event:e<ts>-<seq>`; every tuple carries the
`{"protocol":"datom.world/d5"}` metadata:

```json
[
 ["event:e<ts>-<seq>", "event/type",     "sync",           <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "event/ts",       <ts>,             <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "event/node",     "<node_id>",      <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/segment",   "blake3-<64hex>", <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/file",      "<blob-root>",    <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/from_node", "<peer_id>",      <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/from_addr", "host:port",      <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/size",      <int>,            <ts>, {"protocol":"datom.world/d5"}],
 ["event:e<ts>-<seq>", "sync/verified",  true,             <ts>, {"protocol":"datom.world/d5"}]
]
```

- `sync/segment` — the fragment's content address (`blake3-<hex>`).
- `sync/file` — the manifest root, tying fragments to the one blob/file.
- `sync/from_node` — who served the fragment — **the distribution edge**.

## Distribution flow

1. **`send`** — `send --junk 5MB` (or `send <file>`) generates a deterministic
   5 MB junk file (or loads an existing one), content-addresses it into 16 KiB
   fragments with a `blake3` manifest root, and pushes it into the DHT ready
   for peers to pull.
2. **materialize** — fragments are materialized into the DHT store so their
   `blake3-…` addresses can be announced and served on demand.
3. **gossip pull** — peers discover the manifest, diff it against their local
   copy, and pull only the missing fragments (each content-addressed and
   hash-verified before it is written).
4. **sync fact** — after a verified fetch, the node encodes a `sync/*` event
   and appends it to its **local ledger** (`~/.datom/ledger.d5.jsonl`) *and*
   batch-posts it to the hub's shared ledger (`POST /api/nodes/sync-event`).
   Ledger writes are observability only — they never throw and are never a hard
   dependency of the data path.
5. **tree** — the hub filters its event log by `?type=sync` and streams the
   tail as `:http/chunk` d5 lines; the browser interprets `sync/from_node →
   event/node` edges into the living distribution tree.

## The watch.html interpreter

`watch.html` is a **pure interpreter over tuples**. It opens
`GET /api/nodes/events?type=sync` and consumes the `:http/chunk` stream of raw
d5 JSONL lines (the datom.world-native **`:http/chunk` effects**, not SSE):

- It folds each `sync/*` event into a map of nodes and directed edges. An edge
  is formed from `sync/from_node` (source) to `event/node` (destination) for
  each `sync/segment` acquired.
- The display is rendered purely from that folded state — the distribution tree
  grows as chunks arrive, and the *same* interpreter over the *historical* read
  would draw the identical, already-complete tree (live-ness is a property of
  the stream, not of a separate code path).
- No bespoke client protocol: the browser speaks `:http/chunk`, reads d5 tuples,
  and derives all meaning locally.
