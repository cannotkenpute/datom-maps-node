# Changelog

All notable changes to `datom-maps-node` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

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
