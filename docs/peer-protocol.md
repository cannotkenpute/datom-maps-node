# datom-maps-node — v1.0 Peer Transport & Gossip Wire Protocol

Authoritative wire specification for v1.0 network sync: the **TCP/HTTP "datom
endpoint"** that lets peer nodes move segment bytes directly, the **copy
manifest v2** content address they exchange, and the **gossip/pull loop** that
turns "one node holds a segment" into "all nodes hold it".

Source of truth: `docs/v1-sync-swarm-plan.md` (binding spec for the 15-agent
swarm) and the live content-addressing facts in `dht.mjs` / `vendor/jing.js`.
Where this document and `docs/sync-protocol.md` (the DHT-layer spec) touch the
same content-addressing, they must agree; this document owns the *new* v1.0
transport described by the plan's architecture section.

---

## 0. Terminology

| Term | Meaning |
|---|---|
| **content address** | `blake3-` + 64 lowercase hex chars (BLAKE3-256 of the segment bytes). |
| **content hash** | the bare 64-hex digest, no `blake3-` prefix. `blake3-<hash>` is the wire form; `<hash>` is the on-disk filename form (`segments/<hash>.json`). |
| **segment** | one whole d5 file, content-addressed, served as raw JSON bytes. |
| **datom endpoint** | the new TCP/HTTP listener (default port **8790**) that serves segment bytes to peers. |
| **copy manifest** | the stable, timestamp-free document describing a node's entire replica. |
| **peer** | another node identified by `node_id` and a list of dialable `peer_addrs`. |

---

## 1. The decisive fact — dao.jing.dht is address-only

**The DHT bridge does NOT move value bytes between nodes.** This is empirically
proven and is not to be relitigated: in a controlled loopback test (two nodes,
mutually peered, stable binds, 15s of sustained `dht_step`), the receiver's
store stayed **0 bytes** after the announcer `materialize`d and announced a
probe.

Why, precisely:

- `get_value(handle, addr, fallback)` reads **LOCALLY only** — it returns bytes
  previously written into *this node's own* store, never fetching from a peer. It
  issues no network lookup.
- `dht_announce(handle, addr)` registers an address **locally only**.
- The vendored `vendor/jing.js` bridge contains `replicate`/`gap` keywords
  internally, but they are **not wired** to cross-peer byte movement.

Consequence: v1.0 full sync **cannot** use the DHT bridge as a data plane. It
needs a new transport that actually serves bytes. The DHT bridge remains useful
only as:

1. a **content addresser** (`materialize` / `segment_key` / `content_hash` for
   verification), and
2. a **rendezvous/announce board** ("who announces what").

A node that "holds" a segment knows its bytes only locally; to give those bytes
to a peer it must *serve them itself*. Hence:

> **v1.0 adds a TCP/HTTP "datom endpoint"** — a small built-in HTTP server on
> each node (using `node:http`, zero new dependencies) that serves segment bytes
> and a copy manifest to peers, and advertises reachability. The DHT keeps
> answering *where*, the endpoint answers *deliver*.

---

## 2. Transport summary

| Property | Value |
|---|---|
| Protocol | HTTP/1.1 over TCP |
| Module | `node:http` (built-in; **zero new runtime deps**) |
| Default port | **8790** TCP (`peer_port`) |
| Bind host | `peer_host` (default outbound-friendly) |
| Enabled | `peer_enabled` — **default `false`** (outbound-only preserved) |
| Media type | `application/json` for manifest/segments/health; segments may be served as raw JSON bytes |

Because the default is **off**, an existing outbound-only node keeps working
with **zero config change**: `peer_enabled=false` → no listener, no gossip
egress (except hub HTTP, exactly as today). Enabling the endpoint is strictly
additive.

---

## 3. REST surface

Four endpoints. All are read-only GETs; the server never accepts bodies.

### Route table (exact)

| Method | Path | Purpose | Success | Missing | Oversize | Bad token | Error |
|---|---|---|---|---|---|---|---|
| GET | `/health` | liveness + id + version | `200` | — | — | `401` | `500` |
| GET | `/manifest` | the node's copy manifest v2 | `200` | — | — | `401` | `500` |
| GET | `/segments` | list of held segment hashes (gossip diff) | `200` | — | — | `401` | `500` |
| GET | `/segment/<hex>` | serve one segment's raw JSON bytes | `200` | `404` | `413` | `401` | `500` |

### 3.1 `GET /health`

Liveness plus enough identity to log/route against.

```json
{
  "ok": true,
  "node_id": "64-hex node id",
  "version": "1.0.0",
  "format": "datom-maps-copy/2"
}
```

| Status | Condition |
|---|---|
| `200` | endpoint up |
| `401` | token required and absent/invalid (§7) |
| `500` | internal error |

### 3.2 `GET /manifest`

Returns the node's **copy manifest v2** (§5) verbatim (the canonical JSON, no
wrapper). `200` on success; `401` when a token is required and bad; `500` on
error. No `404` — a node always has a manifest (possibly an empty `segments`
map) once the endpoint is enabled.

### 3.3 `GET /segments`

A lightweight list of the **64-hex content hashes** this node holds, for gossip
diff before pulling. Shape:

```json
{
  "count": 2,
  "hashes": [
    "3f9c6a21b8d4e05f7a1c2b3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c",
    "9e0d4b7c6a21f05e8d4e5f60718293b4c6d7e8f9a0b1c2d3e4f5a6b7c3f9c6a21"
  ]
}
```

`hashes` entries are the bare content hashes — the same strings used as
`segments/<hash>.json` filenames and as the `blake3-`-less key of the manifest
`segments` map. The bridge exposes **no store enumeration primitive**, so the
server derives this list by scanning segment filenames (which *are* their
content hashes), never by fabricating a store `keys()`.

### 3.4 `GET /segment/<hex>`

Serves **one segment's raw JSON bytes** from `segments/` or `active/`.

Path parameter is the **64-hex content hash** (see §6 for validation). Example:

```
GET /segment/3f9c6a21b8d4e05f7a1c2b3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c HTTP/1.1
Host: 100.120.222.117:8790
```

| Status | Condition |
|---|---|
| `200` | segment found; body is the raw JSON bytes |
| `404` | no segment with that content hash held |
| `413` | segment exists but exceeds the size cap (§7) — never sent |
| `401` | token required and absent/invalid |
| `500` | internal error |

**Content-verification rule (mandatory, applies to the *server* and *client*
alike):**

```
accept(body, pathHash)  ⇔  blake3(body) == pathHash
```

- The server refuses to serve bytes whose BLAKE3 does **not** equal the hash in
  the path (a corrupt/renamed file must yield `404`/`500`, never bad bytes).
- The client **must** re-verify the received body against the requested hash
  before writing it to disk — `fetchSegment(addr, hash)` returns
  `{text, verified:false}`→ `null` on mismatch. **Never write unverified bytes.**
- `blake3` here is unkeyed BLAKE3-256 over the exact body, matching
  `content_hash(str)` in the bridge. No salt, no key, no truncation.

---

## 4. Capability / auth (v1.0, optional)

The endpoint is **open by default** (peers are trusted within the tailnet).
When a node is configured to require a capability, it sends/expects a header:

```
X-Peer-Token: <capability>
```

The token is the node's own id signed (its own signature over its `node_id`),
conceptually "I am node X, and I prove it." Handling rules:

- If the server requires a token and the header is absent or fails verification:
  **`401`** on every endpoint.
- If no token is required, the header is ignored.
- The token is a **capability, not a shared secret for content**: it gates who
  may *read* the endpoint, never whether bytes are *encrypted*. The content is
  already content-addressed and self-verifying (§3.4).

---

## 5. Copy manifest v2 — stable content address

The manifest is the single document that describes a node's **entire replica**,
and its own root is a **stable content address**. v2 drops the v1
`generated_at`/`created_at` timestamp — a timestamp in the document would change
the bytes, change the BLAKE3, and change the manifest's address every build,
which would defeat single-root content addressing. **No timestamp ⇒ stable
address.**

### Schema (exact)

```json
{
  "format": "datom-maps-copy/2",
  "version": 2,
  "head": "0001-3f9c6a21b8d4e05f7a1c2b3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c",
  "count": 546,
  "node_id": "64-hex node id",
  "peer_addrs": ["100.120.222.117:8790", "68.183.229.229:8790"],
  "segments": {
    "3f9c6a21b8d4e05f7a1c2b3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c": 2,
    "9e0d4b7c6a21f05e8d4e5f60718293b4c6d7e8f9a0b1c2d3e4f5a6b7c3f9c6a21": 7
  }
}
```

### Field contract

| Field | Type | Required | Meaning |
|---|---|---|---|
| `format` | string | yes | fixed literal `"datom-maps-copy/2"`. Any other value ⇒ parse **throws**. |
| `version` | int | yes | fixed `2`. |
| `head` | string | yes | chain head; authoritative in `copy_dir/manifest.json`, fallback to the passed value. |
| `count` | int | yes | segment count (falls back to `segments` map length). |
| `node_id` | string | yes | this node's 64-hex id (who this manifest belongs to). |
| `peer_addrs` | array[string] | yes | all dialable `host:port` addresses of this node, ordered tailnet-first (§6.3). |
| `segments` | object | yes | map `{contentHash: shardId}` — each 64-hex segment hash → non-negative integer shard id. |

### Parsing rules (`parseManifestV2`)

- `format` must equal `"datom-maps-copy/2"`; `version` must equal `2`; else **throw**.
- `segments` must be an object; every key must match `/^[0-9a-f]+$/` (a valid
  content-hash filename), else **throw**; every value must be a non-negative
  integer, else **throw**.
- v2 is **separate** from v1 (`parseManifestV2` does not accept a v1 doc; v1's
  `parseManifest` is kept intact alongside).

### Stability guarantee

Two nodes that hold the *same* content build byte-identical manifests (same
`segments` map, same `count`, same `peer_addrs` order for the same network
position, no clock-dependent fields), so `blake3(manifest)` is identical on both.
This is what makes the manifest a shareable, cacheable root — the "single-root
advertisement" over the DHT, and the document a peer fetches over `/manifest`.

---

## 6. Reachability and addressing

### 6.1 Address forms

| Wire form | Example |
|---|---|
| Content address | `blake3-3f9c6a21b8d4e05f7…a6b7c` |
| Content hash | `3f9c6a21b8d4e05f7…a6b7c` (64 lowercase hex) |
| Path param (this doc) | `/segment/3f9c6a21b8d4e05f7…a6b7c` |

### 6.2 Network transports

- **Tailnet** — peers dial `100.x.x.x:8790` (Tailscale `100.64.0.0/10` CGNAT).
  Works today.
- **Public internet** — `sol` and `luna` expose their public IPs on **8790** to
  off-tailnet nodes:

| Node | Tailnet (working) | Public (code/config only, not tested this cycle) |
|---|---|---|
| `sol` | `100.120.222.117:8790` | `68.183.229.229:8790` |
| `luna` | (tailscale IP) | `157.245.158.189:8790` |

The ports are opened by the user; the swarm only builds the code + config to
support public reachability. It is **not tested** this cycle.

### 6.3 `peer_addrs` ordering and `peerAddrs(cfg)`

`peer_addrs` lists **ALL** dialable addresses for a node so a peer can try each
until one answers. Ordering is **tailnet-first, public-second** (nearest/private
preferred):

```json
"peer_addrs": ["100.120.222.117:8790", "68.183.229.229:8790"]
```

`peerAddrs(cfg) -> [addr]` returns the same tailnet-first order; a client walks
the list left-to-right and uses the first endpoint that responds.

### 6.4 Outbound-only default

`peer_enabled` defaults to **`false`**. An outbound-only node:

- opens **no listener**,
- publishes **no `peer_addrs`** of its own (it cannot be dialed),
- performs **no gossip egress** beyond its existing hub HTTP,

…yet can still be a **client**: it dials out to peers' endpoints, fetches their
`/manifest`, and pulls segments. The endpoint is what a node *adds* to also be a
**server**; it is not required to participate as a puller.

---

## 7. Security model

| Rule | Detail |
|---|---|
| **64-hex validation** | The `/segment/` path param must match `/^[0-9a-f]{64}$/`; the full address form `/^blake3-[0-9a-f]{64}$/`. Anything else ⇒ `404` (rejected before any filesystem access). |
| **No path traversal** | The hash is the *only* thing that becomes a filename: on-disk name is exactly `"<hash>.json"` under `copy_dir/segments/` (or `active/`). No address can inject a path component. |
| **Size cap** | A segment body must not be served over ~**7 MB** (the d5 file size); the endpoint enforces a hard ceiling and returns **`413`** for oversize. (DHT store-message bound is `dht_max_message_bytes`, default **16 MiB**, a separate ceiling — the endpoint's segment cap is the ~7 MB segment size.) |
| **`Cache-Control: no-store`** | Peer responses are marked `no-store` so no intermediary caches copy content; bytes are already content-addressed and verified, and caching would serve no purpose and risk staleness. |
| **Optional capability** | `X-Peer-Token` (§4) gates *reads* when a node requires it; else the endpoint is open. |
| **Content verification** | Every inbound segment and the `/segment/` response must satisfy `blake3(body) == hash` before acceptance (§3.4). **Never write unverified bytes.** |

---

## 8. Gossip + pull loop (the sync engine)

A timer-driven loop turns a peer's manifest into local segments. Each node runs,
every `sync_gossip_ms` (default **30s**), against each peer:

```
for each peer (up to sync_peers_limit):
    1. fetch   peer /manifest            (peer-client.fetchManifest)
    2. diff    mine vs theirs            (diffManifests → [{hash, shard}])
    3. pull    missing, in batches       (peer-client.fetchSegment per hash)
    4. verify  blake3(body) == hash      (content-verification rule)
    5. write   segments/<hash>.json      (atomic: .tmp then rename)
    6. replace manifest, reconcile       (replica.reconcile to desired shards)
```

Step detail:

1. **`fetchManifest(addr)`** — `GET /manifest` on the peer. Returns the parsed
   v2 manifest object or `null`.
2. **`diffManifests(mine, theirs)`** — compute `segmentsMissingFrom(theirs)`,
   i.e. the segments in the peer's manifest that this node lacks in
   `segments/`, `active/`, or `inactive/`. Returns `[{hash, shard}]`.
3. **Pull in batches** — slice the missing list with `sync_pull_batch` (default
   **4**) and, for each hash, `GET /segment/<hash>`.
4. **Verify** — `/segment/` must hash to the requested hash, or the result is
   discarded (treated as a miss).
5. **Write** — the verified JSON is written atomically to `segments/<hash>.json`
   (write `.<hash>.json.tmp`, then `rename`).
6. **Reconcile** — after a pull, `replica.reconcile(copyDir, desiredShards)`
   inflates freshly-pulled segments into `active/` per the shard plan, so the
   bytes become readable.

The result counter `gossipOnce(...) -> {pulled, missing, errors}` reports how
many were pulled, how many remain missing, and how many failed. This is the
"fragments appear on all nodes automatically" mechanic — the mechanism is
**identical over tailnet and public internet; only the addresses differ**.

### Knobs (exact)

| Key | Default | Meaning |
|---|---|---|
| `sync_gossip_ms` | `30000` | gossip-loop period (ms). |
| `sync_peers_limit` | `16` | max peers to sync from at once. |
| `sync_pull_batch` | `4` | segments pulled per batch from a peer. |
| `peer_enabled` | `false` | enable the datom endpoint (listener + gossip egress). |
| `peer_host` / `peer_port` | (host) / `8790` | endpoint bind host / TCP port. |

---

## 9. Failure and fallback

The peer path is strictly **additive**; it never breaks the hub path.

- **Endpoint disabled** (`peer_enabled=false`) → no listener, no egress; the
  node continues as a hub-HTTP client exactly as before.
- **Peer unreachable** → `fetchManifest`/`fetchSegment` return `null`; the loop
  records an `errors` count and continues. The hub remains the **registry +
  scheduler + datom source of last resort**; nodes pull from **peers first,
  hub fallback second**.
- **Verification failure** → bytes discarded, counted as not-pulled; never
  written (the invariants are the same as the DHT layer: content hash must match
  before anything touches disk).
- The hub is never a data plane for these bytes (§1): the endpoint moves them;
  the hub stays a phone book, not a courier.

---

## 10. Config surface (all defaulted, additive)

| Key | Default | Purpose |
|---|---|---|
| `peer_enabled` | `false` | start the datom endpoint + engage gossip egress. |
| `peer_host` | (bind host) | endpoint listen host. |
| `peer_port` | `8790` | endpoint TCP port. |
| `sync_gossip_ms` | `30000` | gossip period. |
| `sync_peers_limit` | `16` | max concurrent peers. |
| `sync_pull_batch` | `4` | batch size. |
| `peer_token` | (unset) | when set, require `X-Peer-Token` (§4). |

No existing export, CLI flag, or hub API call changes. The newer transport is
entirely additive.
