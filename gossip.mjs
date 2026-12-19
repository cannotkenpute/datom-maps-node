// gossip.mjs — diff + pull loop driver for datom-maps-node P2P sync.
//
// The sync engine (docs/v1-sync-swarm-plan.md layer 3): on a timer each node
// fetches its peers' copy manifests, diffs mine-vs-theirs, and GETs the missing
// segments, writing them into copy_dir/segments/<hash>.json. This module owns
// ONLY the orchestration — it calls peer-client (peerAddrs/fetchManifest/
// fetchSegment) and sync-manifest (buildManifestV2) and replica is NOT imported
// here. Siblings own those modules; every import is guarded so a missing or
// broken sibling degrades gracefully to {pulled:0, ...} instead of throwing.
//
// Contracts (matches docs/v1-sync-swarm-plan.md):
//   export function diffManifests(mine, theirs) -> [{hash, shard}]   (pure)
//   export async function gossipOnce(cfg, state, log) -> {pulled, missing, errors}
//
// gossipOnce NEVER throws: every network/disk op is wrapped; errors are logged
// and counted. Zero new runtime deps (node:fs / node:path only).

import fs from 'node:fs';
import path from 'node:path';

// ── lazy, guarded imports of sibling modules ───────────────────────────────
// peer-client.mjs and sync-manifest.mjs are owned by sibling agents and may be
// absent or mid-edit. Import them lazily inside a try/catch so gossip.mjs loads
// and functions on its own even when a sibling is missing.
let peerClient = null;
let syncManifest = null;
let ledger = null;

function loadPeerClient() {
  if (peerClient !== null) return peerClient !== false ? peerClient : null;
  try {
    // Static relative path is fine (ESM top-level would fail-fast otherwise);
    // use a dynamic import resolved from this file so a missing sibling throws
    // at call time, caught below.
    return import('./peer-client.mjs').then((m) => {
      peerClient = m;
      return m;
    }).catch((e) => {
      peerClient = false;
      return null;
    });
  } catch {
    peerClient = false;
    return Promise.resolve(null);
  }
}

function loadSyncManifest() {
  if (syncManifest !== null) return syncManifest !== false ? syncManifest : null;
  try {
    const mod = import('./sync-manifest.mjs').then((m) => {
      syncManifest = m;
      return m;
    }).catch((e) => {
      syncManifest = false;
      return null;
    });
    return mod;
  } catch {
    syncManifest = false;
    return Promise.resolve(null);
  }
}

// ledger.mjs is owned by a sibling agent and may be absent or mid-edit. Import
// it lazily so gossip.mjs still loads/functions (sync emission is observability,
// never a hard dependency) when the sibling is missing.
function loadLedger() {
  if (ledger !== null) return ledger !== false ? ledger : null;
  try {
    const mod = import('./ledger.mjs').then((m) => {
      ledger = m;
      return m;
    }).catch((e) => {
      ledger = false;
      return null;
    });
    return mod;
  } catch {
    ledger = false;
    return Promise.resolve(null);
  }
}

// ── constants ─────────────────────────────────────────────────────────────
const SEGMENT_FILE = /^[0-9a-f]+\.json$/i; // content hash + '.json'

/**
 * Given two manifest objects (each `.segments = {hash: shard}`), return the list
 * of `{hash, shard}` for hashes present in `theirs` but absent from `mine`.
 * Pure: no disk or network access.
 *
 * @param {{segments?: Record<string, number>}} mine
 * @param {{segments?: Record<string, number>}} theirs
 * @returns {{hash: string, shard: number}[]}
 */
export function diffManifests(mine, theirs) {
  const mineSegs = (mine && typeof mine.segments === 'object' && mine.segments) || {};
  const theirSegs = (theirs && typeof theirs.segments === 'object' && theirs.segments) || {};
  // Normalize keys on BOTH sides: local addresses are bare 64-hex, but manifest
  // keys may carry a `blake3-` prefix (buildManifestV2) . Strip the prefix before
  // comparing so a fragment we already hold is NOT re-reported as missing every
  // pass (this was the duplicate-emission + redundant-pull bug).
  const strip = (h) => String(h).replace(/^blake3-/, '');
  const mineNorm = {};
  for (const [h, v] of Object.entries(mineSegs)) mineNorm[strip(h)] = v;
  const out = [];
  for (const [hash, shard] of Object.entries(theirSegs)) {
    const nk = strip(hash);
    if (!SEGMENT_FILE.test(nk + '.json')) continue; // defensive: skip malformed keys
    if (!(nk in mineNorm)) out.push({ hash: nk, shard });
  }
  return out;
}

/**
 * The sync engine: one gossip pass. Builds MY manifest, then for each peer addr
 * (bounded by cfg.sync_peers_limit) fetches the peer manifest, diffs, and pulls
 * the missing segments (bounded by cfg.sync_pull_batch per pass) atomically into
 * copy_dir/segments/<hash>.json. Never throws.
 *
 * @param {object} cfg   Node config (copy_dir, shards, sync_enabled, sync_pull_from_peers, sync_peers_limit, sync_pull_batch, ...).
 * @param {object} state Node state ({head, node_id}).
 * @param {(msg: string) => void} [log]
 * @returns {Promise<{pulled: number, missing: number, errors: number}>}
 */
export async function gossipOnce(cfg, state, log = () => {}) {
  const safeLog = typeof log === 'function' ? log : () => {};
  const result = { pulled: 0, missing: 0, errors: 0 };

  try {
    // Guard the sync switches — default-off is binding (outbound-only nodes
    // keep working unchanged). "not false" means undefined/true both count as on.
    if (!cfg) return result;
    if (cfg.sync_enabled === false) return result;
    if (cfg.sync_pull_from_peers === false) return result;
    if (!cfg.copy_dir || typeof cfg.copy_dir !== 'string') {
      result.errors++;
      safeLog('gossip: no copy_dir configured; skipping');
      return result;
    }

    const stateObj = state || {};
    const shards = Number.isInteger(cfg.shards) && cfg.shards > 0 ? cfg.shards : 16;
    const peersLimit = Number.isInteger(cfg.sync_peers_limit) && cfg.sync_peers_limit >= 0
      ? cfg.sync_peers_limit : 16;
    const pullBatch = Number.isInteger(cfg.sync_pull_batch) && cfg.sync_pull_batch > 0
      ? cfg.sync_pull_batch : 4;

    // Load siblings; a missing peer-client means no peers and no pulls.
    const pc = await loadPeerClient();
    const sm = await loadSyncManifest();
    const lg = await loadLedger();

    // Build MY manifest via sync-manifest's v2 builder. Sibling may not have
    // added buildManifestV2 yet (v1 buildManifest exists) — fall back.
    let mine = null;
    if (sm) {
      const builder = (typeof sm.buildManifestV2 === 'function')
        ? sm.buildManifestV2
        : (typeof sm.buildManifest === 'function')
          ? sm.buildManifest
          : null;
      if (builder) {
        try {
          mine = builder(cfg.copy_dir, {
            head: stateObj.head,
            nodeId: stateObj.node_id,
            peerAddrs: pc && typeof pc.peerAddrs === 'function' ? pc.peerAddrs(cfg) : [],
            shards,
          });
        } catch (e) {
          result.errors++;
          safeLog(`gossip: buildManifestV2 failed: ${e.message}`);
        }
      }
    }
    if (!mine) {
      // Even without sync-manifest, fall back to a minimal local manifest so
      // diffManifests still has a defensible "mine" (empty segments).
      mine = { segments: {} };
    }
    // Normalize mine into a plain {hash:shard} map we can diff against.
    const mineSegs = (mine && typeof mine.segments === 'object' && mine.segments) || {};

    // Peer addresses come from peer-client; absent peer-client -> none.
    let addrs = [];
    if (pc && typeof pc.peerAddrs === 'function') {
      try {
        addrs = (pc.peerAddrs(cfg) || []).filter((a) => typeof a === 'string' && a.length > 0);
      } catch (e) {
        result.errors++;
        safeLog(`gossip: peerAddrs failed: ${e.message}`);
      }
    }
    if (!addrs.length) return result;

    const segDir = path.join(cfg.copy_dir, 'segments');
    // Capability token: pass cfg.peer_token through to the peer client so a
    // peer that requires a capability (X-Peer-Token) authenticates this node.
    // Unset => no header (open endpoint, v1.0 default).
    const fetchOpts = (typeof cfg.peer_token === 'string' && cfg.peer_token)
      ? { token: cfg.peer_token }
      : {};
    let missingTotal = 0;
    let pulledTotal = 0;

    // ── sync-fact emission (observability, never a hard dependency) ─────────
    // For each pulled+verified segment we record a d5 `sync/*` fact into the
    // LOCAL ledger and (batched, one POST at the end) the hub. Events are
    // accumulated as tuples here and flushed once below so we never fire a
    // POST per-segment.
    //
    // Ledger dir (stable): cfg.ledger_dir if set, else the parent of
    // cfg.copy_dir, else `~/.datom`. appendLedger mkdir -p's it internal to
    // the sibling; path.dirname of __dirname is NOT used — copy_dir is the
    // node's own data root.
    const emitTupleList = [];

    // Iterate peers, bounded by peersLimit.
    const peerList = addrs.slice(0, peersLimit);
    // Within-pass dedup: a fragment can be "missing" from multiple peers at
    // once; pull and emit it ONCE, not once per peer (this was the duplicate
    // sync-event bug the reviewer flagged).
    const pulledThisPass = new Set();
    for (const addr of peerList) {
      // Throttle: only pull up to `pullBatch` missing segments total, per pass.
      if (pulledTotal >= pullBatch) break;

      // fetch peer manifest
      let theirManifest = null;
      try {
        if (pc && typeof pc.fetchManifest === 'function') {
          theirManifest = await pc.fetchManifest(addr, fetchOpts);
        }
      } catch (e) {
        result.errors++;
        safeLog(`gossip: fetchManifest(${addr}) failed: ${e.message}`);
        continue;
      }
      if (!theirManifest || !theirManifest.segments) continue;

      // diff: hashes in theirs, absent from mine
      const missing = diffManifests({ segments: mineSegs }, theirManifest);
      missingTotal += missing.length;

      // pull each missing hash, bounded by remaining batch budget
      for (const { hash } of missing) {
        if (pulledTotal >= pullBatch) break;
        if (pulledThisPass.has(hash)) continue; // already pulled this pass — dedup
        try {
          const seg = (pc && typeof pc.fetchSegment === 'function')
            ? await pc.fetchSegment(addr, hash, fetchOpts)
            : null;
          if (!seg || typeof seg.text !== 'string' || seg.text.length === 0) {
            // Peer doesn't have (or returned empty) bytes — still "missing" from us.
            result.errors++;
            safeLog(`gossip: fetchSegment(${addr}, ${hash}) returned no bytes`);
            continue;
          }
          // Atomic write: tmp + rename, so a crash mid-write never leaves a
          // half-written segment that the rest of the code would trust.
          fs.mkdirSync(segDir, { recursive: true });
          const target = path.join(segDir, hash + '.json');
          const tmp = target + `.tmp-${process.pid}-${Date.now()}`;
          fs.writeFileSync(tmp, seg.text, 'utf8');
          fs.renameSync(tmp, target);
          mineSegs[hash] = missing.find((m) => m.hash === hash)?.shard ?? 0;
          pulledThisPass.add(hash); // dedup against other peers THIS pass
          pulledTotal++;

          // Emit a d5 sync fact for this verified pull. Best-effort: encode +
          // append locally now, and stash the tuples to batch-POST at the end
          // of the pass. Every step is try/catch'd so a broken/missing
          // ledger.mjs can never fail the pull.
          try {
            if (lg && typeof lg.encodeSyncEvent === 'function') {
              const tuples = lg.encodeSyncEvent({
                nodeId: stateObj.node_id,
                segment: 'blake3-' + hash,
                file: stateObj.fileRoot || '',
                fromNode: (theirManifest && typeof theirManifest.node_id === 'string'
                  ? theirManifest.node_id : ''),
                fromAddr: addr,
                size: Number.isFinite(seg.size) ? seg.size : seg.text.length,
                verified: true,
                ts: Math.floor(Date.now() / 1000),
              });
              if (Array.isArray(tuples) && tuples.length) {
                if (typeof lg.appendLedger === 'function') {
                  try {
                    let ledgerDir;
                    if (typeof cfg.ledger_dir === 'string' && cfg.ledger_dir) {
                      ledgerDir = cfg.ledger_dir;
                    } else if (typeof cfg.copy_dir === 'string' && cfg.copy_dir) {
                      ledgerDir = path.dirname(cfg.copy_dir);
                    } else {
                      ledgerDir = path.join(process.env.HOME || '', '.datom');
                    }
                    lg.appendLedger(ledgerDir, tuples);
                  } catch (e) {
                    safeLog(`gossip: appendLedger failed: ${e.message}`);
                  }
                }
                emitTupleList.push(tuples);
              }
            }
          } catch (e) {
            safeLog(`gossip: encodeSyncEvent failed: ${e.message}`);
          }
        } catch (e) {
          result.errors++;
          safeLog(`gossip: pull(${addr}, ${hash}) failed: ${e.message}`);
        }
      }
    }

    // Batch-POST all accumulated sync facts to the hub in a single call.
    if (emitTupleList.length && lg && typeof lg.postSyncEvent === 'function') {
      try {
        const flattened = emitTupleList.flat();
        await lg.postSyncEvent(cfg, flattened, { log: safeLog });
        safeLog(`gossip: emitted ${emitTupleList.length} sync event(s) to hub`);
      } catch (e) {
        safeLog(`gossip: postSyncEvent failed: ${e.message}`);
      }
    }

    result.pulled = pulledTotal;
    result.missing = missingTotal;
    return result;
  } catch (e) {
    // Top-level safety net: gossipOnce must NEVER throw.
    result.errors++;
    try { safeLog(`gossip: gossipOnce aborted: ${e && e.message ? e.message : e}`); } catch {}
    return result;
  }
}
