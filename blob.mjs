// blob.mjs — content-addressed d5 blob: junk file → 16 KiB fragments + blake3
// manifest root. (Live ledger, per docs/live-ledger-plan.md — agent 2.)
//
// Everything is data. A "blob" is a byte buffer split into immutable 16 KiB
// fragments; each fragment is content-addressed (`blake3-<64hex>`) and the
// whole is tied together by a manifest whose root IS its content hash. A
// reader holding the root can reconstruct the blob from any source that holds
// the fragments.
//
// Determinism is the contract: the same bytes always produce the same fragment
// keys, the same manifest, the same root. Verification uses whichever hash is
// available at runtime.

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const BRIDGE = new URL('./vendor/jing.js', import.meta.url).pathname;

let _jing = null;      // the loaded bridge module, once successfully required
let _jingTried = false;

const LCG_A = 1664525;
const LCG_C = 1013904223;
const LCG_SEED = 0x9e3779b9;

/** Load the vendored dao.jing bridge once. Null if unavailable. */
function jing() {
  if (_jingTried) return _jing;
  _jingTried = true;
  try {
    _jing = require(BRIDGE);
  } catch {
    _jing = null; // Node 18 (etc.): the bridge require()s an ESM module it can't load.
  }
  return _jing;
}

/**
 * blake3Hex(buf) -> 64 lowercase hex chars.
 *
 * Prefers the vendored `dao.jing` bridge's real blake3 (via `content_hash` on
 * the buffer's base64). When the bridge is unavailable (Node 18 — its
 * `require()` throws), it FALLS BACK to `node:crypto` sha256 hex. Both are
 * deterministic per input, and both are 64 hex chars, so keys/roots stay
 * well-formed either way. Byte-for-byte the *values* differ between blake3 and
 * sha256 — verification compares against whichever this runtime produced.
 */
export function blake3Hex(buf) {
  const b = jing();
  if (b && typeof b.content_hash === 'function') {
    const b64 = Buffer.from(buf).toString('base64');
    const out = b.content_hash(b64);
    if (typeof out === 'string' && /^[0-9a-f]{64}$/.test(out)) return out;
  }
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * makeJunk(sizeBytes = 5 MiB) -> deterministic Buffer.
 *
 * LCG x = (x*1664525 + 1013904223) >>> 0, seeded 0x9e3779b9; byte i = the
 * low/high rotation of the running state. Identical sizes hash identically
 * every run (both across fragments and as a whole).
 */
export function makeJunk(sizeBytes = 5 * 1024 * 1024) {
  const out = Buffer.alloc(sizeBytes);
  let x = LCG_SEED >>> 0;
  for (let i = 0; i < sizeBytes; i++) {
    x = (x * LCG_A + LCG_C) >>> 0;
    out[i] = (x >>> (i & 7 ? 0 : ((i >> 2) & 24))) & 0xff;
  }
  return out;
}

const PROTOCOL = 'datom.world/d5';

/**
 * chunkBlob(buf, chunkBytes = 16384) -> { fragments:[{key,base64,size,index}],
 *                                            root, manifest }.
 *
 * Splits buf into 16 KiB fragments (base64 each), keys each fragment by its
 * real content hash (`blake3-` + blake3Hex(fragment)), and builds a d5
 * manifest whose `root` is the manifest's own content hash. Deterministic.
 */
export async function chunkBlob(buf, chunkBytes = 16384) {
  const fragments = [];
  for (let i = 0; i < buf.length; i += chunkBytes) {
    const end = Math.min(i + chunkBytes, buf.length);
    const fragBuf = buf.subarray(i, end);
    const hex = blake3Hex(fragBuf);
    fragments.push({
      key: 'blake3-' + hex,
      base64: Buffer.from(fragBuf).toString('base64'),
      size: end - i,
      index: i / chunkBytes,
    });
  }

  const datoms = fragments.map((f) => [
    'blob:<root>', // entity — rewritten to the real root below
    'blob/chunk',
    f.key,
    f.index,
    { protocol: PROTOCOL },
  ]);

  // The manifest's head/root is the hash of its own canonical content. We
  // compute it from the fragment keys + count (the manifest's stable bytes).
  const manifestBody = JSON.stringify(
    fragments.map((f) => [f.index, f.key, f.size]),
  );
  const root = blake3Hex(Buffer.from(manifestBody, 'utf8'));

  const entity = 'blob:' + root;
  for (const d of datoms) d[0] = entity;

  const manifest = {
    protocol: PROTOCOL,
    version: 1,
    entity,
    head: 'blake3-' + root,
    datoms,
    count: fragments.length,
  };

  return { fragments, root, manifest };
}

// ---------------------------------------------------------------------------
// Blob persistence: fragments + a compressed full copy + an ordered manifest,
// so any node can reassemble the whole blob given its root (see the peer-server
// /blob/<root> route). This is the "store a compressed full copy" layer.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * writeBlob(copyDir, buf, {name, contentType}) ->
 *     { root, fragments, manifest, bytes, fullCopyPath, manifestPath }
 *
 * Chunks `buf` into content-addressed 16 KiB fragments, writes each fragment to
 * copyDir/segments/<64hex>.json (the peer-server layout), stores a gzip of the
 * WHOLE buffer at copyDir/blobs/<root>.bin.gz (the compressed full copy every
 * node keeps), and writes an ordered manifest at copyDir/blobs/<root>.json so a
 * reader holding `root` can reconstruct the blob from any node that has it.
 *
 * Deterministic: identical bytes -> identical root, paths, manifest.
 */
export async function writeBlob(copyDir, buf, opts = {}) {
  const chunked = await chunkBlob(buf);
  const { root, fragments, manifest } = chunked;
  const name = opts.name || 'blob';
  const contentType = opts.contentType || 'application/octet-stream';

  if (typeof copyDir !== 'string' || !copyDir) {
    throw new Error('writeBlob: copyDir is required');
  }

  const segDir = path.join(copyDir, 'segments');
  const blobDir = path.join(copyDir, 'blobs');
  fs.mkdirSync(segDir, { recursive: true });
  fs.mkdirSync(blobDir, { recursive: true });

  // 1. Fragments — bare 64-hex filenames (peer-server /segment/<hex> layout).
  for (const f of fragments) {
    const hex = f.key.replace(/^blake3-/, '');
    if (!/^[0-9a-f]{64}$/.test(hex)) continue;
    const target = path.join(segDir, `${hex}.json`);
    if (fs.existsSync(target)) continue; // content-addressed — already present
    const tmp = path.join(segDir, `.${hex}.json.tmp`);
    try { fs.writeFileSync(tmp, Buffer.from(f.base64, 'base64')); }
    catch { /* byte buffer is what it is */ }
    fs.renameSync(tmp, target);
  }

  // 2. Compressed full copy — gzip of the entire original buffer.
  const gz = zlib.gzipSync(buf, { level: 9 });
  const fullCopyPath = path.join(blobDir, `${root}.bin.gz`);
  const gzTmp = path.join(blobDir, `.${root}.bin.gz.tmp`);
  fs.writeFileSync(gzTmp, gz);
  fs.renameSync(gzTmp, fullCopyPath);

  // 3. Ordered manifest — everything needed to reassemble without the buffer.
  const manifestPath = path.join(blobDir, `${root}.json`);
  const blobManifest = {
    protocol: PROTOCOL,
    version: 1,
    root,
    name,
    contentType,
    size: buf.length,
    compressedSize: gz.length,
    count: fragments.length,
    // Ordered fragment keys (bare 64-hex, in index order) — reassembly order.
    keys: fragments.map((f) => f.key.replace(/^blake3-/, '')),
    // The d5 manifest (entity/chunk datoms) for ledger interop.
    datoms: manifest.datoms,
  };
  const mTmp = path.join(blobDir, `.${root}.json.tmp`);
  fs.writeFileSync(mTmp, JSON.stringify(blobManifest));
  fs.renameSync(mTmp, manifestPath);

  return { root, fragments, manifest, bytes: buf.length, fullCopyPath, manifestPath, contentType };
}

/**
 * reassembleBlob(copyDir, root) -> Buffer|null
 *
 * Reconstruct the whole blob given its root. Prefers the compressed full copy
 * (copyDir/blobs/<root>.bin.gz, gunzipped) — every node keeps one — and FALLS
 * BACK to concatenating the content-addressed fragments in manifest order when
 * the full copy is absent. Returns null when the blob is unknown/unreadable.
 */
export function reassembleBlob(copyDir, root) {
  if (typeof copyDir !== 'string' || !copyDir) return null;
  if (typeof root !== 'string' || !/^[0-9a-f]{64}$/.test(root)) return null;

  const blobDir = path.join(copyDir, 'blobs');

  // Preferred: the compressed full copy.
  const gzPath = path.join(blobDir, `${root}.bin.gz`);
  try {
    if (fs.existsSync(gzPath)) return zlib.gunzipSync(fs.readFileSync(gzPath));
  } catch { /* corrupt gz — fall through to fragment reassembly */ }

  // Fallback: read the manifest and concatenate fragments in order.
  let manifest = null;
  try {
    const mj = JSON.parse(fs.readFileSync(path.join(blobDir, `${root}.json`), 'utf8'));
    if (mj && Array.isArray(mj.keys)) manifest = mj;
  } catch { /* no manifest */ }
  if (!manifest) return null;

  const segDir = path.join(copyDir, 'segments');
  const chunks = [];
  for (const hex of manifest.keys) {
    if (!/^[0-9a-f]{64}$/.test(hex)) return null;
    try { chunks.push(fs.readFileSync(path.join(segDir, `${hex}.json`))); }
    catch { return null; } // a fragment is missing — can't reassemble
  }
  return Buffer.concat(chunks);
}

/**
 * blobManifest(copyDir, root) -> {root, contentType, size, count, keys...}|null
 * Read-only accessor for the stored blob manifest (peer-server /blob/<root>).
 */
export function blobManifest(copyDir, root) {
  if (typeof copyDir !== 'string' || !copyDir || typeof root !== 'string' || !/^[0-9a-f]{64}$/.test(root)) return null;
  try {
    const mj = JSON.parse(fs.readFileSync(path.join(copyDir, 'blobs', `${root}.json`), 'utf8'));
    return mj && mj.root === root ? mj : null;
  } catch { return null; }
}
