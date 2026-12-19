# Changelog

All notable changes to `datom-maps-node` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [1.1.0] — 2026-12-19

### Added
- **`ledger.mjs`**: encode/decode d5 `sync` facts, append to the local ledger
  (`~/.datom/ledger.d5.jsonl`), read/tail it, and batch-post events to the hub.
- **`blob.mjs`**: content-addressed 5 MB junk-file chunker — deterministic junk
  bytes split into 16 KiB fragments with a `blake3` manifest root.
- **`send`** (`send --junk 5MB` / `send <file>`) and **`ledger`** commands.
- **Sync-event hub route** (`POST /api/nodes/sync-event`) and a `?type=sync`
  (and `?since=`) filter on the events endpoint.
- **datom.world-native streaming tail**: the shared ledger tail is streamed as
  `:http/chunk` d5 effects — no SSE/WSS.
- **`watch.html`** live dashboard: a tuple-interpreter that tails
  `/api/nodes/events?type=sync` and draws the distribution tree
  (`from_node → to_node`) as chunks arrive.

## [1.0.0] — 2026-12-19

### Added
- **TCP/HTTP datom endpoint** (`peer-server.mjs`): serves `GET /health`,
  `/segments`, `/manifest`, and `/segment` (with a hex hash path param).
  Defaults to **OFF**, so outbound-only behavior is preserved.
- **Peer client + gossip** (`peer-client.mjs` + `gossip.mjs`): fetch a peer's
  manifest, diff it against the local replica, pull missing segments, and
  verify pulled content against its content address.
- **Stable copy-manifest/2**: drops timestamps in favor of `node_id` +
  `peer_addrs`.
- **`manifest` command**.
- **Config keys**: `peer_enabled`, `peer_host`, `peer_port`, `peer_addrs`,
  `sync_gossip_ms`.

### Changed
- **`dht.mjs`** gains `advertiseManifest`: the DHT now handles discovery and
  announcement only; bytes move over the peer endpoint, not the bridge.

## [0.9.0] — 2026-12-19

### Added
- **`sync` command** (`datom-maps-node sync`): publishes a copy summary plus a
  content-addressed copy manifest over dao.jing.dht, announcing the replica
  as a single root so peers can discover the whole topology.
- **P2P segment pull**: when a node takes over a shard, it fetches missing
  segments from peers over the DHT (blake3-verified) instead of re-downloading
  the whole chain from the hub.
- **Copy-manifest module** (`sync-manifest.mjs`): describes the entire replica
  (`format`, `version`, `head`, `count`, `generated_at`, and a `segments`
  hash-to-shard map) as one announceable root.
- **Sync config keys**: `sync_enabled`, `sync_pull_from_peers`,
  `sync_peers_limit`, `sync_pull_batch`.

### Changed
- **`status` / `metrics`** now surface sync and missing-segment state alongside
  the existing replica and DHT stats.
- **`dht.mjs` `get()`** verifies the returned content against its content
  address before accepting it.

## [0.8.0] — 2026-12-19

### Added
- **`metrics` command** (`datom-maps-node metrics`, menu **m**): a compact,
  local-only snapshot of this node's state — node id + label, process
  running/stopped, datom count / segments / bytes, the replica's active and
  inactive shards with their datom and byte counts, the storage cap vs what
  is actually used on disk (with an over/under readout), and the DHT node id
  / announced count / peers. Read entirely from local state (no network
  calls).

### Changed
- **Resilient reconciliation** (`replica.mjs`): a single corrupt or unreadable
  segment no longer aborts the whole reconcile loop — it is logged and
  skipped, and the rest of the batch proceeds. `inactive_datoms` is now
  reported in the replica stats (it was computed but never surfaced).
- **Safer process control**: `pidAlive`/`cmdStop` now verify a PID actually
  owns a `--daemon` node process (via `/proc/<pid>/cmdline` on Linux) before
  signalling it, so a stale or reused PID can no longer kill an unrelated
  process.
- **DHT hygiene** (`dht.mjs`): peer entries with an invalid port are skipped
  instead of reaching the bridge; non-hash segment filenames are rejected
  early; announce `seen` bookkeeping is consistent so segments are not
  re-hashed every scan; `open()` captures failures and returns `null` rather
  than throwing.
- **Sync report fixes** (`datom-sync.mjs`): removed a dead stats expression;
  the final byte tally is non-fatal, so a partial sync still prints its
  summary and exits 1 only on real segment failures.

### Fixed
- **Onboarding `storage_mb` drop**: the wizard's return value now carries
  `storage_mb`, so a fresh node keeps its storage cap after onboarding.
  Prompt hints also write to the configured output stream (fixes piped/SSH
  stdin).

### Security
- **`hub()` request timeout** (20 s default): a hung hub endpoint no longer
  blocks heartbeat/hello indefinitely.
- **Bundle path-traversal guard**: `syncBundle` now resolves and verifies
  every destination stays within the install directory (catches backslash and
  percent-encoded `..`), rejects size mismatches, and warns when a manifest
  omits `sha256`.
- **Bounded geo lookup**: `ownCountry` caps the upstream response size.

### Docs
- **README**: dual Node 18/22 requirements table, a sourced Troubleshooting
  section, an environment-variables table, and menu/CLI listings corrected to
  the current dispatch.
- **Tests**: a zero-dependency `node:test` suite (`test/node.test.mjs`)
  covering shard determinism, reconcile idempotency, storage parsing, peer
  parsing, and graceful degradation when the DHT bridge is unavailable.

## [0.7.6] — 2026-12-19

### Added
- **Storage cap** (`storage_mb`, `--storage 2GB`, menu **S**, asked in
  onboarding): how much disk the node may use for its replica (0 = unlimited).
  Reported to the hub in hello/heartbeat; the hub weights shard assignment by
  it — a node offering more storage holds a bigger share of the active
  shards (weight 1…8, one slot per GB of declared cap). `status` and the menu
  header show the cap and the replica's disk use, with a warning when over.
  The hub `/nodes` page has a Storage column (cap · weight · used).

## [0.7.5] — 2026-12-19

### Added
- **`peers` command** (`datom-maps-node peers`, menu **P**): lists the DHT
  peers this node is configured with — `ip:port`, the peer's node id and
  label (resolved from the hub's registry via the node's reported
  `dht_addr` / peer list), and whether it is online — plus the node's own
  DHT address. Heartbeats now report `dht_addr` and `dht_peers_list`.

## [0.7.4] — 2026-12-19

### Added
- **Changelog command**: `datom-maps-node changelog [version]` prints the
  changelog (from the installed `CHANGELOG.md`, or the hub's `/api/version/changelog`
  when not present locally); `datom-maps-node update` now shows the notes of
  the new version before/after updating; the interactive menu has `g changelog`.
- `CHANGELOG.md` ships in the node bundle and is served by the hub
  (`/api/version/changelog`, `/api/version/changelog/<version>`).

## [0.7.3] — 2026-12-19

### Fixed
- The ASCII banner spelled **DATOM MARS** — the R glyph in the second word is
  now a P: it reads **DATOM MAPS** / NODE. (README art fixed too.)

## [0.7.2] — 2026-12-19

### Added
- **Place → node attribution**: the node's places index now carries the d5
  `segment` hash per place; the hub maps segment → shard → node and adds
  `served_by` (node id + label) to `/api/datoms/query` places.

## [0.7.1] — 2026-12-19

### Added
- **Packaging**: `.deb` + signed apt repository at `https://map.datom.world/apt`
  (`apt install datom-maps-node`) and a Homebrew tap
  (`brew install cannotkenpute/tap/datom-maps-node`); `packaging/release.sh`
  cuts a release end-to-end (deb, tarball, formula, apt repo, tap, tag).

### Fixed
- `nodeBin()` also finds Node ≥ 22 at `/opt/node` and in nvm, so the dao.jing
  bridge loads on hosts whose default `node` is older (sol was running v18).

## [0.7.0] — 2026-12-19

### Added
- **Onboarding** (`onboarding.mjs`): first-run wizard — hub URL, **name the
  node** (the label shown on `/nodes`), the datom copy directory with an
  optional **download of the map copy**, then hello + start. Runs on a fresh
  install with no arguments, or via `datom-maps-node onboard`.
- `name [label]` command to rename a node; config gains `onboarded`.
- **Redesigned interactive menu**: header with name · id · state and copy
  summary; letters grouped run / data / node.

### Fixed
- `SELF` resolves the install symlink (`fs.realpathSync`) so bundle, datoms
  and sync helpers are found from `~/.local/bin/datom-maps-node`.
- Shared prompter so piped stdin never hangs (`datoms` menu).

## [0.6.2] — 2026-12-19

### Fixed
- **dao.jing.dht actually distributes segments**: the store-message bound is
  raised (`dht_max_message_bytes`, default 16 MiB) so all d5 segments
  materialize (they were skipped above 64 KiB); the bridge's UDP socket is
  bound (it was never bound) and peer announcements replicate.

### Added
- `dht_max_message_bytes` config/flag; DHT node id / announced / peers in
  status and heartbeat.

## [0.6.1] — 2026-12-19

### Added
- **Self-update bundle**: after self-update the node pulls the rest of the
  bundle (`dht.mjs`, `onboarding.mjs`, `replica.mjs`, `datom-sync.mjs`,
  `vendor/`) from the hub's `/api/version/bundle` (sha256-verified).
- `dht.mjs` is a dynamic import so a node that only fetched the main script
  still runs; `bundle` command.

## [0.6.0] — 2026-12-19

### Added
- **dao.jing.dht** (`dht.mjs` + vendored bridge): content-addressed segment
  distribution — DHT store, announce of every segment address, step loop,
  peers via `dht_peers`, DHT identity in heartbeat/status.

## [0.5.0] — 2026-12-19

### Added
- **Replica**: active/inactive datoms — shard plan, active shards inflated,
  inactive gzip-compressed, inflate on failover; the daemon follows the hub's
  active plan and reports active stats.

## [0.4.0] — 2026-12-19

### Added
- Origin country (2-letter code, cached, no IP ever sent) in hello.

## [0.3.0] — 2026-12-19

### Added
- Self-update: `update` / `version` commands, menu option, daemon hourly
  auto-update from `/api/version` (sha256 verified).

## [0.2.0] — 2026-12-19

### Added
- Interactive menu, daemon with heartbeat + places offer, `configure` UI,
  `~` expansion in paths, non-interactive flags.

## [0.1.0] — 2026-12-19

### Added
- Initial release: outbound-only node CLI with ASCII art, static node id from
  an ed25519 key (calls hello to the hub), ping, datom management.
