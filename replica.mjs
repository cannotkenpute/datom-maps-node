#!/usr/bin/env node
// replica.mjs — active/inactive datom replication for datom-maps-node.
//
// The network holds the whole datom set across many nodes. A node keeps:
//   - a full "replicated" copy on disk (copy_dir), and
//   - only a *share* of it ACTIVE (inflated, ready to serve), the rest INACTIVE
//     (gzip-compressed). As more nodes join, each node's active share shrinks;
//     when nodes go down the remaining ones inflate the missing share.
//
//   shard(id, N) = int(sha256(id)) % N        // deterministic, stable
//
// A node's "active shards" are chosen by the hub scheduler (rebalancing so
// every shard has >= min_holders online). The node reports what it holds active
// in its heartbeat: {active_shards:[…], active_datoms, active_bytes}.
//
// Disk layout (inside copy_dir):
//   segments/<hash>.json      intact replicated copy (source of truth)
//   active/<hash>.json        inflated/active (serves reads)
//   inactive/<hash>.json.gz   compressed (cheap; inflate on demand)
//   replica.json              state: shard map, active set, stats

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

export const VERSION = 1;

export function shardOf(id, N) {
  const h = crypto.createHash('sha256').update(String(id)).digest();
  let v = 0;
  for (let i = 0; i < 4; i++) v = (v * 256 + h[i]) >>> 0;
  return v % Math.max(1, N);
}

export function segHashOfFile(f) { return f.replace(/\.json(\.gz)?$/, ''); }

export function loadReplica(dir) {
  const p = path.join(dir, 'replica.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

export function saveReplica(dir, st) {
  try {
    fs.writeFileSync(path.join(dir, 'replica.json'), JSON.stringify(st, null, 2));
  } catch (e) {
    if (typeof console !== 'undefined') console.error('saveReplica: failed to write replica.json:', e.message);
    throw e;
  }
}

/** Enumerate segment hashes present in the replicated copy. */
export function replicatedSegments(dir) {
  const sd = path.join(dir, 'segments');
  if (!fs.existsSync(sd)) return [];
  return fs.readdirSync(sd).filter(f => f.endsWith('.json')).map(segHashOfFile);
}

/** Compressed size of a segment as it would be stored (gzip level 6). */
function gzBuf(file) { return zlib.gzipSync(fs.readFileSync(file), { level: 6 }); }

/**
 * Build (or refresh) the shard map for this copy: every segment gets a shard
 * id 0..N-1. Stored in replica.json so the hub and nodes agree.
 */
export function planShards(dir, N) {
  const hashes = replicatedSegments(dir);
  const r = loadReplica(dir) || { version: VERSION, shards: {}, N: 0, active: [], stats: {} };
  r.version = VERSION;
  r.N = N;
  r.shards = {};
  for (const h of hashes) r.shards[h] = shardOf(h, N);
  saveReplica(dir, r);
  return r;
}

/** Which shards does this node own as active right now? */
export function activeShardSet(dir) {
  const r = loadReplica(dir);
  return new Set((r && r.active) || []);
}

function countDatoms(file) {
  try { return (JSON.parse(fs.readFileSync(file, 'utf8')).datoms || []).length; } catch { return 0; }
}

function countDatomsFromGz(file) {
  try { return (JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8')).datoms || []).length; } catch { return 0; }
}

/**
 * Reconcile the on-disk active/inactive state with the desired active shard
 * set. Inflates (gunzip) newly active shards, compresses the ones no longer
 * active. Idempotent and resumable; never deletes the replicated copy.
 */
export function reconcile(dir, desiredShards, { log = () => {}, onMissing } = {}) {
  const r = loadReplica(dir) || { version: VERSION, shards: {}, N: 0, active: [], stats: {} };
  const want = new Set(desiredShards.map(Number));
  const activeDir = path.join(dir, 'active');
  const inactiveDir = path.join(dir, 'inactive');
  fs.mkdirSync(activeDir, { recursive: true });
  fs.mkdirSync(inactiveDir, { recursive: true });

  const hashes = replicatedSegments(dir);
  // Hashes the shard map knows about but whose segment files may now be absent.
  // A desired segment with no bytes anywhere (segments/ active/ inactive/) is
  // reported via onMissing instead of being silently skipped or crashing.
  const knownHashes = [...new Set([...hashes, ...Object.keys(r.shards || {})])];
  let inflated = 0, compressed = 0, alreadyActive = 0, alreadyInactive = 0;
  let failed = 0;

  for (const h of knownHashes) {
    try {
      const shard = r.shards[h] != null ? r.shards[h] : shardOf(h, r.N || 8);
      const src = path.join(dir, 'segments', h + '.json');
      const act = path.join(activeDir, h + '.json');
      const ina = path.join(inactiveDir, h + '.json.gz');
      const isActive = want.has(shard);
      const hasBytes = fs.existsSync(src) || fs.existsSync(act) || fs.existsSync(ina);

      if (isActive && !hasBytes) {
        // Desired segment with no local source of truth: not an error we can
        // recover from here — count it, notify the caller, move on.
        failed++;
        if (typeof onMissing === 'function') {
          try { onMissing(h, shard); } catch { /* callback must not abort reconcile */ }
        }
        continue;
      }

      if (isActive) {
        if (!fs.existsSync(act)) {
          if (fs.existsSync(ina)) {
            // inflate from our own compressed copy (cheap path)
            fs.writeFileSync(act, zlib.gunzipSync(fs.readFileSync(ina)));
          } else {
            fs.copyFileSync(src, act); // fall back to the replicated copy
          }
          inflated++;
        } else alreadyActive++;
        // inactive copy can be dropped once active
        if (fs.existsSync(ina)) { try { fs.unlinkSync(ina); } catch {} }
      } else {
        if (!fs.existsSync(ina)) {
          const buf = fs.existsSync(act) ? fs.readFileSync(act) : fs.readFileSync(src);
          fs.writeFileSync(ina, zlib.gzipSync(buf, { level: 6 }));
          compressed++;
        } else alreadyInactive++;
        if (fs.existsSync(act)) { try { fs.unlinkSync(act); } catch {} }
      }
    } catch (e) {
      failed++;
      log(`reconcile: failed to process segment ${h}: ${e.message}`);
    }
  }

  // stats — single pass, no redundant statSync; count inactive datoms too.
  let activeDatoms = 0, activeBytes = 0, inactiveBytes = 0, inactiveDatoms = 0;
  for (const h of hashes) {
    const shard = r.shards[h];
    const act = path.join(activeDir, h + '.json');
    const ina = path.join(inactiveDir, h + '.json.gz');
    if (want.has(shard)) {
      if (fs.existsSync(act)) { activeDatoms += countDatoms(act); activeBytes += fs.statSync(act).size; }
    } else if (fs.existsSync(ina)) {
      inactiveBytes += fs.statSync(ina).size;
      // decompress only to count datoms; helper swallows errors so a bad file can't abort stats
      inactiveDatoms += countDatomsFromGz(ina);
    }
  }
  r.active = [...want].sort((a, b) => a - b);
  r.stats = {
    segments: hashes.length,
    activeDatoms,
    activeBytes,
    inactiveDatoms,
    inactiveBytes,
    activeShards: r.active.length,
    N: r.N || 0,
    failed,
  };
  saveReplica(dir, r);
  log(`reconcile N=${r.N} active=[${r.active}] inflated=${inflated} compressed=${compressed} kept(active=${alreadyActive},inactive=${alreadyInactive}) failed=${failed}`);
  return r;
}

/** Summary for heartbeat / status without touching disk. */
export function replicaStats(dir) {
  const r = loadReplica(dir);
  if (!r) return null;
  return {
    N: r.N || 0,
    active_shards: r.active || [],
    active_datoms: (r.stats && r.stats.activeDatoms) || 0,
    active_bytes: (r.stats && r.stats.activeBytes) || 0,
    inactive_bytes: (r.stats && r.stats.inactiveBytes) || 0,
    segments: (r.stats && r.stats.segments) || 0,
  };
}

/**
 * Segments assigned to this node (their shard is in desiredShards) but missing
 * on disk — no segment in segments/, active/ or inactive/. Returns
 * [{hash, shard}]. Empty array if replica.json is absent or the shard map is
 * empty.
 */
export function missingSegments(dir, desiredShards) {
  const r = loadReplica(dir);
  if (!r || !r.shards || Object.keys(r.shards).length === 0) return [];
  const want = new Set(desiredShards.map(Number));
  const dirs = {
    segments: 'segments',
    active: 'active',
    inactive: 'inactive',
  };
  const out = [];
  for (const [hash, shard] of Object.entries(r.shards)) {
    if (!want.has(shard)) continue;
    const missing =
      !fs.existsSync(path.join(dir, dirs.segments, hash + '.json')) &&
      !fs.existsSync(path.join(dir, dirs.active, hash + '.json')) &&
      !fs.existsSync(path.join(dir, dirs.inactive, hash + '.json.gz'));
    if (missing) out.push({ hash, shard });
  }
  return out;
}
