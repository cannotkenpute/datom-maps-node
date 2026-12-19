# Hub Participation in P2P Sync — Optional Integration Notes

> **Advisory spec. Not part of the 0.9.0 build.** This is agent #14's
> (hub-integration) deliverable: a written proposal for how the hub
> (`map.datom.world`, Clojure at `/opt/datom-maps/app`) *could* assist the
> P2P data plane, without ever touching a segment byte. No hub Clojure on
> any host is edited by this task. The hub code in `nodes.clj` was read
> **read-only** only to ground the field names below in real behavior.

Status quo (from `sync-swarm-plan.md`): the hub is already the **registry +
scheduler + datom source of truth**, and it already knows more about each
online node than it uses for the data plane. Nothing here changes that.
The data plane (announce/read of segment bodies) stays peer-to-peer over
`dao.jing.dht`. The hub's job is to make the *handoff* cheaper, not to carry
bytes.

---

## 1. What the hub already knows (no new work needed today)

Every heartbeat (`POST /api/nodes/heartbeat`) already records, on each node
record, the node's DHT identity and topology — verified against
`nodes.clj` `heartbeat!`:

| Field in `active` map (node-reported) | Stored as `:key` on the node record | Meaning |
|---|---|---|
| `dht_node_id` | `:dht_node_id` | the node's DHT identity (64-hex) |
| `dht_addr` | `:dht_addr` | the node's own address (`host:port`, trimmed to 80 chars) |
| `dht_peers_list` | `:dht_peers_list` | up to 32 peer `host:port` strings |
| `dht_announced` | `:dht_announced` | count of announced content addresses |
| `dht_peers` | `:dht_peers` | numeric peer count |
| `storage_mb` / `active_shards` / `active_N` / `active_datoms` / `active_bytes` / `inactive_bytes` | as named | replication/space telemetry |

So the hub **already has a live map of every online node's `dht_addr` and
`dht_peers_list`**, stamped at last heartbeat. That is exactly the seed a
peer needs to begin a DHT pull. Consequence for the integration below: the
hub can hand a node its *preferred source* without the node having to learn
the peer topology first via broadcast.

The shard scheduler already computes the plan hub-side: `assign-shards`
(storage-weighted round-robin), `holders-by-shard` (shard → `[node-id …]`),
`shard-of` (identical math to `replica.mjs` `shardOf`), and `active-plan`
(which builds the `/api/nodes/active` response). Nothing in this spec asks
the hub to compute anything it doesn't already compute.

---

## 2. Proposed new field the node reports: `copy_manifest`

**Goal:** let the hub list each node's *advertised copy root* on `/nodes`
(/`/api/nodes`) so any peer can discover "who holds a complete replica, and
what that replica says it contains" — without the hub ever seeing or
serving a single segment body.

A node already builds a **copy manifest** (agent #4,
`sync-manifest.mjs`): `{format, version, head, count, generated_at,
segments:{hash:shard}}`. That manifest is `materialize`d + `dht_announce`d,
yielding a single **root address** (`blake3-<64hex>`). The delta is simply:
the node reports that root to the hub.

**New heartbeat field** (inside the existing `active` body, alongside
`dht_addr` / `dht_peers_list`):

```json
{
  "node_id": "n1_UOGDHKDXNM",
  "head": "blake3-…",
  "datoms": 18432,
  "dht_addr": "100.92.111.60:8794",
  "dht_peers_list": ["100.127.14.47:8794"],
  "copy_manifest": "blake3-8ea1…f3c2"
}
```

`copy_manifest` is a single `blake3-` + 64 lowercase hex string (the same
strict content-address format the DHT layer uses). It is **not** the
manifest JSON — it is the *content address* under which the manifest was
announced. Who wants the manifest pulls that address from the DHT; the hub
only carries the 68-character root.

**Hub-side storage (proposed, trivial):** in `heartbeat!`, add one
`cond->` arm mirroring the `dht_addr` arm:

```clojure
(and (string? (get active "copy_manifest"))
     (re-matches #"blake3-[0-9a-f]{64}" (str (get active "copy_manifest"))))
(assoc :copy_manifest (str (get active "copy_manifest")))
```

and surface `:copy_manifest` in `node-view`/`list-nodes` (so it appears in
`/api/nodes` and the HTML table) exactly as `:dht_addr` is surfaced today.
**No bytes flow through the hub** — it stores a 68-char pointer, not a
manifest, not a segment.

**Why this is enough:** a peer that wants to know what a candidate source
actually holds resolves `copy_manifest` over the DHT (`pullSegment` on the
manifest root), fetches the manifest JSON, and gets the full
`segments:{hash:shard}` map. The hub's 68-char pointer is the bootstrap
that makes that peer-to-peer, not a data-plane shortcut.

---

## 3. Proposed "preferred source" hint in `/api/nodes/active`

**Goal:** when a node learns it must take over shards (via the existing
`active-plan`), it currently has to learn *from whom* it can pull the
missing segments — otherwise it falls back to a DHT broadcast, or worse,
re-downloads the whole chain from the hub. The hub is in the unique
position of already knowing the full `holders` plan, so it can name the
best candidate inline.

`/api/nodes/active` already returns `active-plan`, whose `holders` is
`shard → [node-id]`:

```json
{
  "ok": true,
  "N": 16,
  "node_id": "n1_UOGDHKDXNM",
  "shards": [2, 7],
  "holders": { "2": ["n1_ABCDEFGHIJ"], "7": ["n1_ABCDEFGHIJ"] },
  "online": ["n1_UOGDHKDXNM", "n1_ABCDEFGHIJ"],
  "min_holders": 1
}
```

**Proposed addition:** a `preferred_source` hint — for the shards this node
*doesn't* itself currently hold (the ones it is taking over), name the peer
that already holds them, plus that peer's reachable DHT address lifted from
its own `dht_addr`. This lets the takeover node go straight to a peer with
the bytes before any broadcast.

Concretely, extend the `active-plan` response with a per-shard source map:

```json
{
  "ok": true,
  "N": 16,
  "node_id": "n1_QRSTUVWXYZ",
  "shards": [2, 7],
  "holders": { "2": ["n1_ABCDEFGHIJ"], "7": ["n1_MNOPQRSTUV"] },
  "online": ["n1_QRSTUVWXYZ", "n1_ABCDEFGHIJ", "n1_MNOPQRSTUV"],
  "min_holders": 1,
  "preferred_source": {
    "2": { "node_id": "n1_ABCDEFGHIJ", "dht_addr": "100.127.14.47:8794",
           "copy_manifest": "blake3-8ea1…f3c2" },
    "7": { "node_id": "n1_MNOPQRSTUV", "dht_addr": "100.120.222.117:8794",
           "copy_manifest": null }
  }
}
```

Notes on the shape:

- `preferred_source` only covers shards the calling node is *taking over*
  (i.e. shards in its `shards` set whose current `holders` list does not
  already include `node_id`). Shards the node already holds have no
  take-over to perform and are omitted.
- Each entry is `{node_id, dht_addr, copy_manifest?}` — all fields the hub
  **already stores** on the peer's record (from §1 and §2). `dht_addr` and
  `copy_manifest` come straight from the peer's heartbeat; no new data
  plane, no bytes. `copy_manifest` is `null` when the source has not
  reported one (older node, or manifest disabled).
- The hint is **advisory**: `node_id` is authoritative (the peer already in
  the plan); `dht_addr`/`copy_manifest` are conveniences that save a
  round-trip/lookup. A node ignores the hint and does a DHT broadcast if
  the named source is unreachable.
- Multiple holders per shard are possible in general (`holders` is a
  vector); `preferred_source` names the **first** (the round-robin primary).
  If that source is unreachable, the node re-reads `holders` / broadcasts.

**Hub-side cost:** negligible — it is a projection over already-computed
`holders-by-shard` + already-stored `dht_addr`/`copy_manifest`. It can be
built inside `active-plan` (or a small sibling function) without touching
`assign-shards`, `shard-of`, or the scheduler's correctness.

---

## 4. Why the hub stays out of the data plane

The hub's registry/scheduler role is cheap *because* it is a control plane
only:

- **Bandwidth.** Segment bodies are the bulk of the traffic. If a takeover
  node re-downloads missing segments from the hub, every shard handoff
  becomes a hub-bandwidth event (N nodes × shard bytes × churn). Keeping
  pulls peer-to-peer means the hub's egress scales with *registry churn*
  (small metadata), not with *data churn* (segment bytes).
- **Latency / locality.** The DHT pull can come from the nearest/fastest
  holder; a hub-centered pull is a single choke point regardless of where
  the data already lives in the swarm.
- **Failure independence.** The hub can be briefly down and the data plane
  keeps working (peers already hold the bytes and each other's addrs in
  `dht_peers_list`); conversely a busy hub never stalls a pull.
- **Trust / simplicity.** The hub's contract stays legible — "registry +
  scheduler + datom source of truth." It never has to reason about segment
  integrity, dedupe, or propagation, because those are the DHT layer's job
  (content-addressed, `blake3`-verified at the edges).

So the two hints above are *exactly* the useful surface: the hub advertises
**who holds what** (a pointer) and **who to ask first** (an address), and
the peers move the bytes. The hub is a phone book, not a courier.

---

## 5. Explicit NON-goal: the hub does not replicate segment bytes

Neither `copy_manifest` (§2) nor `preferred_source` (§3) — nor any part of
this proposal — has the hub:

- store a segment body, a manifest JSON, or any datom content beyond its
  existing datom source-of-truth role;
- proxy, cache, or re-serve segment bytes on behalf of a node;
- accept a segment upload or a "replicate this hash" request;
- become a DHT peer / announce address itself (keep registry-only; no
  bytes, no announcement data-plane participation).

`copy_manifest` carries a **68-character content address**, not content.
`preferred_source` carries a **peer reference + address**, not content. A
reader of this doc who wants the actual manifest or segment must ask the
*peer named by the address* over the DHT — never the hub.

---

## Summary of proposed changes (all advisory, all additive)

| Surface | Change | Data moved by hub |
|---|---|---|
| `POST /api/nodes/heartbeat` | accept optional `copy_manifest` (blake3 root) in `active` | none — 68-char pointer |
| `GET /api/nodes(/:id)` + `/nodes` HTML | surface `:copy_manifest` like `:dht_addr` | none — pointer display |
| `GET /api/nodes/active` | add advisory `preferred_source` for take-over shards | none — peer ref + addr already stored |

Each change reuses fields the hub already captures (`dht_addr`,
`dht_peers_list`, `holders`) or a trivial new 68-char field. None requires
the hub to carry or understand segment bytes, and none alters the existing
registry/scheduler behavior — a node that omits `copy_manifest`, or reads a
hub that hasn't implemented these hints, falls back to the current DHT
broadcast / hub-HTTP path unchanged (design decision #4 in the plan).
