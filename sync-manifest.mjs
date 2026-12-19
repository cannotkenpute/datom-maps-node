// sync-manifest.mjs — copy manifest for datom-maps-node P2P sync.
//
// A single manifest root describes the whole replica:
//   {format, version, head, count, generated_at, segments:{hash:shardId}}
// Announce the manifest once and a peer knows the full topology. The manifest
// is a pure data document: these helpers build/parse/diff it with NO network or
// bridge access, so they are safe to use from unit tests and the daemon alike.
//
// Copy layout (authoritative, see replica.mjs):
//   copy_dir/segments/<hash>.json      intact replicated copy
//   copy_dir/active/<hash>.json        inflated (serves reads)
//   copy_dir/inactive/<hash>.json.gz   compressed
//   copy_dir/manifest.json             {head} (head is authoritative here)
//
// Pure: imports only node built-ins + replica.shardOf. No bridge, no sockets.

import fs from 'node:fs';
import path from 'node:path';
import { shardOf } from './replica.mjs';

export const FORMAT = 'datom-maps-copy/1';
export const VERSION = 1;

export const FORMAT_V2 = 'datom-maps-copy/2';
export const VERSION_V2 = 2;

const SEGMENT_FILE = /^[0-9a-f]+\.json$/i; // content hash + '.json'

/**
 * Read the segments present in `copyDir/segments/`, read the head from
 * `copyDir/manifest.json` (falling back to the passed `head`), and compute each
 * segment's shard via replica.shardOf. Returns the manifest object.
 *
 * @param {string} copyDir  Directory holding segments/ and manifest.json.
 * @param {{head?: string, count?: number, shards?: number}} [opts]
 * @returns {{format, version, head, count, generated_at, segments}}
 */
export function buildManifest(copyDir, { head = '', count = 0, shards = 16 } = {}) {
  const segDir = path.join(copyDir, 'segments');
  const hashes = [];
  if (fs.existsSync(segDir)) {
    for (const f of fs.readdirSync(segDir)) {
      if (SEGMENT_FILE.test(f)) hashes.push(f.replace(/\.json$/, ''));
    }
  }
  hashes.sort();

  // Head is authoritative in manifest.json; fall back to the passed value.
  let resolvedHead = head;
  const mf = path.join(copyDir, 'manifest.json');
  if (fs.existsSync(mf)) {
    try {
      const onDisk = JSON.parse(fs.readFileSync(mf, 'utf8'));
      if (onDisk && typeof onDisk.head === 'string' && onDisk.head) {
        resolvedHead = onDisk.head;
      }
    } catch {
      // corrupt/empty manifest.json — keep the fallback head
    }
  }

  const segments = {};
  for (const h of hashes) segments[h] = shardOf(h, shards);

  return {
    format: FORMAT,
    version: VERSION,
    head: resolvedHead,
    count: count || hashes.length,
    generated_at: new Date().toISOString(),
    segments,
  };
}

/**
 * Parse and validate a manifest from a JSON string or a plain object. Returns a
 * normalized copy; throws a descriptive Error on any structural problem.
 *
 * @param {string|object} jsonOrObj
 * @returns {{format, version, head, count, generated_at, segments}}
 */
export function parseManifest(jsonOrObj) {
  let obj = jsonOrObj;
  if (typeof jsonOrObj === 'string') {
    try {
      obj = JSON.parse(jsonOrObj);
    } catch (e) {
      throw new Error('parseManifest: invalid JSON: ' + e.message);
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('parseManifest: expected an object, got ' + (obj === null ? 'null' : typeof obj));
  }
  if (obj.format !== FORMAT) {
    throw new Error(`parseManifest: unsupported format "${obj.format}" (need "${FORMAT}")`);
  }
  if (obj.version !== VERSION) {
    throw new Error(`parseManifest: unsupported version ${obj.version} (need ${VERSION})`);
  }
  if (!obj.segments || typeof obj.segments !== 'object' || Array.isArray(obj.segments)) {
    throw new Error('parseManifest: segments must be a hash->int object');
  }

  const segments = {};
  for (const [hash, shard] of Object.entries(obj.segments)) {
    if (!SEGMENT_FILE.test(hash + '.json')) {
      throw new Error(`parseManifest: invalid segment hash "${hash}"`);
    }
    const n = typeof shard === 'number' ? shard : Number(shard);
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`parseManifest: segment "${hash}" has non-integer shard "${shard}"`);
    }
    segments[hash] = n;
  }

  return {
    format: obj.format,
    version: obj.version,
    head: typeof obj.head === 'string' ? obj.head : '',
    count: Number.isInteger(obj.count) ? obj.count : Object.keys(segments).length,
    generated_at: typeof obj.generated_at === 'string' ? obj.generated_at : '',
    segments,
  };
}

/**
 * Build a v2 copy manifest: a STABLE content address with no timestamps, so
 * the manifest root does not change between identical copy states. Adds the
 * node identity (`node_id`) and reachability (`peer_addrs`) required by the
 * v1.0 sync protocol. Other than that it mirrors buildManifest: scans
 * copyDir/segments/, resolves head from manifest.json, computes each shard
 * via replica.shardOf.
 *
 * @param {string} copyDir  Directory holding segments/ and manifest.json.
 * @param {{head?: string, nodeId?: string, peerAddrs?: string[], shards?: number, count?: number}} [opts]
 * @returns {{format, version, head, count, node_id, peer_addrs, segments}}
 */
export function buildManifestV2(copyDir, { head = '', nodeId = '', peerAddrs = [], shards = 16, count = 0 } = {}) {
  const segDir = path.join(copyDir, 'segments');
  const hashes = [];
  if (fs.existsSync(segDir)) {
    for (const f of fs.readdirSync(segDir)) {
      if (SEGMENT_FILE.test(f)) hashes.push(f.replace(/\.json$/, ''));
    }
  }
  hashes.sort();

  // Head is authoritative in manifest.json; fall back to the passed value.
  let resolvedHead = head;
  const mf = path.join(copyDir, 'manifest.json');
  if (fs.existsSync(mf)) {
    try {
      const onDisk = JSON.parse(fs.readFileSync(mf, 'utf8'));
      if (onDisk && typeof onDisk.head === 'string' && onDisk.head) {
        resolvedHead = onDisk.head;
      }
    } catch {
      // corrupt/empty manifest.json — keep the fallback head
    }
  }

  const segments = {};
  for (const h of hashes) segments[h] = shardOf(h, shards);

  // peer_addrs: sorted + deduped host:port strings.
  const addrs = Array.from(new Set((Array.isArray(peerAddrs) ? peerAddrs : []).filter((a) => typeof a === 'string' && a))).sort();
  const node_id = typeof nodeId === 'string' ? nodeId : '';

  return {
    format: FORMAT_V2,
    version: VERSION_V2,
    head: resolvedHead,
    count: count || hashes.length,
    node_id,
    peer_addrs: addrs,
    segments,
  };
}

/**
 * Parse and validate a v2 manifest from a JSON string or a plain object.
 * Returns a normalized copy; throws a descriptive Error on any structural
 * problem. `peer_addrs` is tolerated when missing (normalized to []), and
 * `node_id` defaults to '' when absent.
 *
 * @param {string|object} jsonOrObj
 * @returns {{format, version, head, count, node_id, peer_addrs, segments}}
 */
export function parseManifestV2(jsonOrObj) {
  let obj = jsonOrObj;
  if (typeof jsonOrObj === 'string') {
    try {
      obj = JSON.parse(jsonOrObj);
    } catch (e) {
      throw new Error('parseManifestV2: invalid JSON: ' + e.message);
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('parseManifestV2: expected an object, got ' + (obj === null ? 'null' : typeof obj));
  }
  if (obj.format !== FORMAT_V2) {
    throw new Error(`parseManifestV2: unsupported format "${obj.format}" (need "${FORMAT_V2}")`);
  }
  if (obj.version !== VERSION_V2) {
    throw new Error(`parseManifestV2: unsupported version ${obj.version} (need ${VERSION_V2})`);
  }
  if (!obj.segments || typeof obj.segments !== 'object' || Array.isArray(obj.segments)) {
    throw new Error('parseManifestV2: segments must be a hash->int object');
  }

  const segments = {};
  for (const [hash, shard] of Object.entries(obj.segments)) {
    if (!SEGMENT_FILE.test(hash + '.json')) {
      throw new Error(`parseManifestV2: invalid segment hash "${hash}"`);
    }
    const n = typeof shard === 'number' ? shard : Number(shard);
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`parseManifestV2: segment "${hash}" has non-integer shard "${shard}"`);
    }
    segments[hash] = n;
  }

  // peer_addrs: tolerate missing; keep only host:port-shaped strings, sorted+deduped.
  let peerAddrs = [];
  if (Array.isArray(obj.peer_addrs)) {
    peerAddrs = Array.from(new Set(obj.peer_addrs.filter((a) => typeof a === 'string' && a))).sort();
  }

  return {
    format: obj.format,
    version: obj.version,
    head: typeof obj.head === 'string' ? obj.head : '',
    count: Number.isInteger(obj.count) ? obj.count : Object.keys(segments).length,
    node_id: typeof obj.node_id === 'string' ? obj.node_id : '',
    peer_addrs: peerAddrs,
    segments,
  };
}


export function segmentsMissingFrom(manifest, localDir) {
  const hasFile = (rel) => {
    try { return fs.existsSync(path.join(localDir, rel)); } catch { return false; }
  };
  const out = [];
  for (const [hash, shard] of Object.entries(manifest.segments || {})) {
    const present =
      hasFile(path.join('segments', hash + '.json')) ||
      hasFile(path.join('active', hash + '.json')) ||
      hasFile(path.join('inactive', hash + '.json.gz'));
    if (!present) out.push({ hash, shard });
  }
  return out;
}

/**
 * Materialize + announce a manifest over dao.jing.dht and return its content
 * address (the `blake3-<64hex>` root). The actual bridge work is injected via
 * `announce(json)` so this stays unit-testable without the bridge (which needs
 * Node >= 22); pass `dht.serveSegment.bind(dht, handle)` as the announcer, or a
 * `(json) => addr` stub for tests.
 *
 * @param {object} manifest     A built/parsed manifest object.
 * @param {(json: string) => (string|null)} announce  materialize+announce fn.
 * @returns {string|null}       The blake3 root, or null when announce fails.
 */
export function publishManifest(manifest, announce) {
  if (!manifest || typeof announce !== 'function') return null;
  try {
    const json = JSON.stringify(manifest);
    const root = announce(json);
    return typeof root === 'string' && /^blake3-[0-9a-f]{64}$/.test(root) ? root : null;
  } catch {
    return null;
  }
}
