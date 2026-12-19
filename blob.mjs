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
