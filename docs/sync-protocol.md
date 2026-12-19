# datom-maps-node — P2P Sync Wire Protocol

Authoritative specification of the peer-to-peer synchronization protocol for
`datom-maps-node`. This document binds the *wire format, address format, byte
flow, topology, and failure behavior* that peer nodes must agree on to
synchronize a replica without the hub's HTTP data plane.

Source of truth: `docs/sync-swarm-plan.md` and the live code (`dht.mjs`,
`replica.mjs`, `sync-manifest.mjs`, `datom-maps-node.mjs`, `vendor/jing.js`).

---

## 1. Content addressing

Every datom segment is **content-addressed**. The address of a segment is a
strict `blake3-` prefix followed by exactly **64 lowercase hex characters**
(BLAKE3-256, 32 bytes, hex-encoded).

```
address  = "blake3-" <64 lower-hex chars>
example  = "blake3-3f9c6a21b8d4e05f7a1c2b3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c"
```

Rules (all verified against `dht.mjs` and the bridge):

- **`materialize(handle, str) -> "blake3-<64hex>"`** — stores the *bytes* into
  the local DHT store AND returns the content address. Critically, this stores
  the body, not just the address: after `materialize`, the bytes are available
  to be served and replicated.
- **`segment_key(str) -> "blake3-<hex>"`** — computes the same address **without
  storing** the bytes.
- **`content_hash(str) -> "<64hex>"`** — the bare hash, **no `blake3-` prefix**.
- **`segment_matches(addr, str) -> bool`** — `true` iff `content_hash(str)`
  equals the hex portion of `addr`.
- **A segment file NAME is its content hash.** A segment stored on disk at
  `segments/<hash>.json` is addressed as `blake3-<hash>`. Any filename that is
  not `/^[0-9a-f]{64}$/` (after stripping the `.json[.gz]` suffix) is **not a
  valid address** and is rejected early (`segmentAddressOfFile`).

The 64-hex content hash is the canonical form on disk; the `blake3-`-prefixed
form is the canonical wire/address form. They are interchangeable by adding or
stripping the 7-character prefix. No BLAKE3 keyed hashing, no truncation, no
salt — plain unkeyed BLAKE3-256 over the exact segment bytes.

---

## 2. Announce / read handshake

The DHT is a **content-addressed announce/read** layer (Kademlia-style,
vendored `dao.jing.dht` bridge). A node that *holds* a segment advertises its
address; peers that replicate the announcement hold the bytes and can serve
them on demand.

### Bridge functions (exact, 14 total — verified)

```
make_dht_store(path, {ne: peers, pe: publish, de: bindHost, ee: bindPort, mb: maxMessageBytes})
make_file_store(path)         make_mem_store()
materialize(handle, str) -> "blake3-<64hex>"     (store bytes + return content address)
segment_key(str) -> "blake3-<hex>"               (same address, no store)
content_hash(str) -> "<64hex>"                   (bare hex, no prefix)
segment_matches(addr, str) -> bool
dht_announce(handle, addr) -> bool               (advertise to routing table / peers)
dht_step(handle, now)                            (drain UDP traffic, advance work; ~10x/sec)
dht_node_id(handle) -> "<64hex>"
dht_ack_peers(handle)                            dht_refusal(handle)
get_value(handle, addr, fallback) -> str|null    (LOCAL store lookup only)
close_store(handle)
```

### Read handshake (verified experiment — decisive)

`get_value(handle, addr, fallback)` is a **local store lookup only**: it reads
the body previously stored into this node's own store (by its own
`materialize` or by a replicated announcement from a peer). It **does not issue
a network lookup**. The mechanism by which a peer's bytes reach your local
store is announcement replication driven by `dht_step`.

Verified result: under Node ≥ 22, after stepping, `get_value` returns **20/20**
announced segment **bodies** (not just addresses). The handshake is therefore:

1. **Holder** — `materialize(handle, body)` stores the bytes; `dht_announce(handle, addr)`
   advertises the address.
2. **Stepping** — both sides call `dht_step(handle, now)` at **~10 Hz**
   (`setInterval(dhtStep, 100)`; i.e. every 100 ms), which replicates announced
   addresses and bodies between peers' routing tables/stores.
3. **Reader** — after the announcement has replicated, calls
   `get_value(handle, addr, null)` to read the bytes back from its **local**
   store, then **verifies**: `content_hash(value) === <hex of address>`. A
   mismatch is refused.

The verified-read invariant is mandatory on every read:

```
accept(value, addr)  ⇔  content_hash(value) === addr_hex
```

---

## 3. Copy manifest (single root over the whole replica)

A node describes its **entire replica** with one document — the **copy
manifest** — and advertises that single root once (`materialize` + announce).
Any peer that replicates the manifest announcement can reconstruct the full
topology from that one address.

### Schema (exact, from `sync-manifest.mjs`)

```json
{
  "format": "datom-maps-copy/1",
  "version": 1,
  "head": "0001-<hash>",
  "count": 546,
  "generated_at": "2026-12-19T12:00:00.000Z",
  "segments": {
    "3f9c6a21b8d4e05f7a1c2b3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c": 2,
    "9e0d4b7c6a21f05e8d4e5f60718293b4c6d7e8f9a0b1c2d3e4f5a6b7c3f9c6a21": 7
  }
}
```

Field contract:

| Field | Type | Meaning |
|---|---|---|
| `format` | string | fixed literal `"datom-maps-copy/1"`. Any other value ⇒ `parseManifest` throws. |
| `version` | int | fixed `1`. |
| `head` | string | chain head; authoritative in `copy_dir/manifest.json`, falling back to the passed value. |
| `count` | int | datom/segment count (falls back to `segments` map length). |
| `generated_at` | string | ISO-8601 timestamp (`new Date().toISOString()`). |
| `segments` | object | map `{hash: shardId}` — segment content hash → shard id. |

`segments` maps each segment's **64-hex content hash** to its **shard id**
(integer). Keys must match `/^[0-9a-f]+$/` (the content-hash filename); shard
values must be non-negative integers. Every segment address in the replica is
`blake3-` + the map key.

### Publishing

```
buildManifest(copyDir, {head, count, shards})  -> manifest object   (pure, no network)
publishManifest(cfg, dht, manifest)            -> root address      (materialize + announce)
parseManifest(jsonOrObj)                       -> normalized object (validates + throws on error)
```

One `dht_announce(rootAddr)` ⇒ the whole replica is discoverable. This is the
**single-root advertisement**: a peer reads the manifest bytes, gets the full
`segment → shard` map, and knows every address it may need to pull.

---

## 4. Shard model (deterministic, identical on node + hub)

A segment belongs to exactly one shard. The mapping is **deterministic** and
implemented **identically** in the node (`replica.mjs` → `shardOf`) and the hub
(`nodes.clj` → `shard-of`):

```
shardOf(hash, N) = int( sha256(hash)[0:4] big-endian ) % N
N = 16 (default)
```

- `sha256(hash)` is the **SHA-256 of the segment content-hash string** (or of
  the id), not BLAKE3 — it is used only to place the segment on the ring.
- Take the **first 4 bytes** of that digest and interpret them **big-endian**
  into a 32-bit unsigned int (`v = (v*256 + h[i]) >>> 0`), then mod `N`.
- `N` defaults to **16** and comes from the hub's active-slice plan
  (`/api/nodes/active?node_id=..&N=16`), stored as `replica.N`.

The same `hash` always lands in the same shard on every node, so the hub
scheduler and every peer agree on what "taking over shard *k*" means. Because
the high 4 bytes drive the mod, the mapping is stable across a change in `N`
for the common case (any segment on a smaller ring stays put).

### Deterministic failover

The hub assigns active shards **round-robin over online nodes
(storage-weighted)**. A node reconciles its active set with
`replica.reconcile(copyDir, desiredShards)`. On takeover, the node knows the
exact segments it must hold via the shard map — no negotiation, no voting; the
`segment → shard` map plus the network's snapshot of who-holds-what settles it
deterministically.

---

## 5. P2P pull flow

When a node takes over (or is assigned) a shard, it fetches only the segments
it is **missing** from peers, instead of re-downloading the whole chain from
the hub.

### Order of operations (verified in the daemon `syncActive`)

1. **Reconcile** — `replica.reconcile(copyDir, activeInfo.shards)` inflates /
   compresses the local disk to match the hub's active plan.
2. **Enumerate missing** — `replica.missingSegments(copyDir, desiredShards)`
   returns `[{hash, shard}]` for segments assigned to this node whose shard is
   active but which are absent from `segments/`, `active/`, and `inactive/`.
3. **Pull each** — for every missing segment (batched, §5.1):
   - compute `addr = "blake3-" + hash`
   - `pullSegment(handle, addr)`: step the DHT a bounded number of times (40)
     so a peer's announcement has a chance to replicate the bytes into the
     local store, `get_value` the body, then **verify**
     `content_hash(body) === hash`; `null` on any failure (never throws).
   - on success, write the verified JSON to `segments/<hash>.json` (atomic:
     write `.<hash>.json.tmp` then `rename`), and mark the address as announced.
4. **Re-reconcile** — after any pull, run `reconcile(copyDir, desiredShards)`
   again so newly pulled segments are inflated into `active/` per the plan.

### 5.1 Batching and throttling

- `sync_pull_batch` (**default 4**) — the number of missing segments pulled
  from a peer in each batch. The pull loop slices
  `missing.slice(0, batch)`.
- Announcing (the reverse direction) is also batched: `dhtAnnounceActive(4)`
  every 500 ms for incremental announces, and a full re-scan of 16 every 30 s,
  to keep the event loop responsive.
- `dht_step` runs at 100 ms cadence regardless of load — the interpreter is
  stepped a bounded number of times inside each `pullSegment` instead of
  blocking.

---

## 6. Peer bootstrap and topology

- **Bootstrap** — `dht_peers` config is a `host:port` list
  (`"100.127.14.47:8794,100.120.222.117:8794"`), parsed into `[{host, port}]`
  and passed as `ne` to `make_dht_store`. Empty `dht_peers` ⇒ **solo** node.
- **Transport** — UDP, port **8794** (`dht_bind_port`), bound on
  `dht_bind_host` (default `0.0.0.0`). Peers are `{host, port}` (UDP).
- **Network** — peers live on the **Tailscale** `100.64.0.0/10` CGNAT range.
  The live topology: `mercury` `100.92.111.60` (`n1_UOGDHKDXNM`),
  `wabbit` `100.127.14.47`, `sol` `100.120.222.117` (the hub host, currently
  solo with `peers:""`).
- **Identity** — `dht_node_id(handle)` → 64 hex chars, derived from the store.
  `dht_ack_peers(handle)` lists acknowledged peers; `dht_refusal(handle)`
  reports a bind refusal.
- **Caution** — `dht_ack_peers` reflects peers that have acknowledged at the
  DHT layer; it is **not** a live-connectivity guarantee. Treat the live-peer
  count (heartbeat `dht_peers` length) and ack peers as *hints*, not a
  synchronous "is reachable" signal.

### Message bound

`dht_max_message_bytes` (default **16 MiB**) is the store-message ceiling. It
must be raised from the bridge's 64 KiB default because a segment is one whole
d5 file (up to ~7 MB). A segment larger than the bound **cannot** be
`materialize`d/announced and is explicitly **skipped** (counted as `skipped`,
added to `seen`) rather than failing the scan.

---

## 7. Failure and fallback

The P2P path is strictly **additive**; it never breaks the hub path.

- **Bridge absent** (Node < 22, or `require` of the ESM bridge fails) ⇒
  `dht.mjs` `bridge()` returns `null`, `open()` returns `null`, and sync falls
  back to **hub HTTP exactly as before** (`GET /api/datoms/head`,
  `/api/datoms/segment/<hash>`, `/api/nodes/active`).
- **Solo node** (no `dht_peers`) ⇒ nothing to pull from, same hub-HTTP
  fallback.
- Both cases are the **normal, supported** configuration — the hub is always
  the registry + scheduler + datom source of truth; P2P only replaces the
  *bulk data* transfer on shard takeover.

---

## 8. Security

- **Content verification is mandatory.** Every segment accepted from the
  network must satisfy `content_hash(body) === <hex of address>` before it is
  written to disk. An address whose bytes don't match its BLAKE3 checksum is
  refused (`pullSegment` returns `null`; `get()` now verifies too). A segment
  file whose content does not hash to its own name is **skipped**, never
  materialized or announced.
- **Size bound.** No single network message body may exceed
  `dht_max_message_bytes` (default **16 MiB**). Oversized segments are skipped
  on announce and never accepted on pull.
- **No traversal.** Segment content hashes are the *only* thing that becomes a
  filename: a valid address is `/^blake3-[0-9a-f]{64}$/`, and the on-disk name
  is exactly `"<64hex>.json"` under `copy_dir/segments/`. No address can inject
  a path component, so no path traversal is possible. Manifest parsing rejects
  any `segments` key that is not a valid hex content hash.

---

## Config keys (all defaulted)

| Key | Default | Meaning |
|---|---|---|
| `dht_enabled` | `true` | Enable the content-addressed DHT. |
| `dht_store` | `~/.datom/dht/store.jing` | DHT store path. |
| `dht_peers` | `""` | Bootstrap peers, `host:port[,host:port]`. |
| `dht_publish` | `true` | Announce addresses to the routing table. |
| `dht_bind_host` / `dht_bind_port` | `0.0.0.0` / `8794` | UDP bind. |
| `dht_max_message_bytes` | `16777216` (16 MiB) | Store-message ceiling. |
| `sync_enabled` | `true` | Enable P2P sync over the DHT. |
| `sync_pull_from_peers` | `true` | Pull missing segments from peers on takeover. |
| `sync_peers_limit` | `16` | Max peers to sync from at once. |
| `sync_pull_batch` | `4` | Segments pulled per batch from a peer. |

> Note: the daemon pull loop currently reads the pull-batch value as
> `cfg.dht_pull_batch` (`datom-maps-node.mjs` line ~370), though the
> authoritative config key is `sync_pull_batch` (default 4). The effective
> default is 4 either way; the key name is the spec-defined contract.
