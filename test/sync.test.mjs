// sync.test.mjs — unit tests for P2P sync primitives for datom-maps-node.
//
// Runs with Node's built-in test runner (no external deps):
//   node --test test/sync.test.mjs
//
// Covered modules (imported directly, no network / no DHT bridge):
//   - replica.mjs      : missingSegments (present -> [], absent shard's hash).
//   - sync-manifest.mjs: buildManifest / parseManifest / segmentsMissingFrom.
//   - dht.mjs          : pullSegment / serveSegment / listLocalAddresses
//                        degrade to null/[] on Node 18 (bridge() === null).
//
// All tests are local: temp dirs via fs.mkdtempSync under os.tmpdir(), removed
// in a finally with fs.rmSync(force). Segment hashes are lowercase hex so they
// satisfy sync-manifest's SEGMENT_FILE pattern (content-hash file names).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

const replica = await import(path.join(ROOT, 'replica.mjs'));
const manifestMod = await import(path.join(ROOT, 'sync-manifest.mjs'));
const dht = await import(path.join(ROOT, 'dht.mjs'));

const { shardOf, planShards, saveReplica, loadReplica, missingSegments } = replica;
const { buildManifest, parseManifest, segmentsMissingFrom, publishManifest } = manifestMod;
const { pullSegment, serveSegment, listLocalAddresses } = dht;

// ── temp-dir helpers ──────────────────────────────────────────────────────
let tmpCounter = 0;
function freshTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `datom-sync-test-${process.pid}-${tmpCounter++}-`));
}

// A hex-only content-hash style name (satisfies sync-manifest's SEGMENT_FILE).
function hexName(seed, len = 16) {
  let out = '';
  for (let i = 0; i < len; i++) {
    const c = String(seed).charCodeAt(i % String(seed).length);
    out += (c % 16).toString(16);
  }
  return out;
}

// Write fake segments into copyDir/segments/ and a manifest.json head.
function seedCopy(dir, names, head = null) {
  const segDir = path.join(dir, 'segments');
  fs.mkdirSync(segDir, { recursive: true });
  for (const n of names) {
    fs.writeFileSync(path.join(segDir, `${n}.json`), JSON.stringify({ datoms: [{ e: 1 }] }));
  }
  if (head != null) {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ head }));
  }
  return names;
}

// ── replica.mjs: missingSegments ─────────────────────────────────────────
test('replica: missingSegments is [] when all desired shards are present', () => {
  const dir = freshTmp();
  try {
    const a = hexName('segment-a');
    const b = hexName('segment-b');
    seedCopy(dir, [a, b]);

    planShards(dir, 16);

    // If a/b happen to land in {0,1} they are present; if not, no hash maps to
    // {0,1} — either way the result is empty.
    assert.deepEqual(missingSegments(dir, [0, 1]), []);

    // Also empty when the hashes' own shards are the desired set (present).
    const r = loadReplica(dir);
    const own = [r.shards[a], r.shards[b]];
    assert.deepEqual(missingSegments(dir, own), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replica: missingSegments returns absent hash when desired shard has no files', () => {
  const dir = freshTmp();
  try {
    const a = hexName('segment-a');
    seedCopy(dir, [a]);
    planShards(dir, 16);

    // A phantom hash mapped into the shard map but with no file on disk (not
    // in segments/, active/ or inactive/) stands in for a segment this node
    // must acquire for a shard it owns.
    const phantom = hexName('phantom');
    const sphantom = shardOf(phantom, 16);
    const r = loadReplica(dir);
    r.shards[phantom] = sphantom;
    saveReplica(dir, r);

    const missing = missingSegments(dir, [sphantom]);
    assert.deepEqual(missing, [{ hash: phantom, shard: sphantom }]);

    // The present segment (a) never shows up as missing, even for its own shard.
    for (const m of missing) assert.notEqual(m.hash, a);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── sync-manifest.mjs: buildManifest / parseManifest / segmentsMissingFrom ─
test('manifest: buildManifest emits format/version/head/generated_at + hash->int shards', () => {
  const dir = freshTmp();
  try {
    const a = hexName('segment-a');
    const b = hexName('segment-b');
    seedCopy(dir, [a, b], 'head-hash-123');

    const m = buildManifest(dir, { head: 'fallback', count: 0, shards: 16 });

    assert.equal(m.format, 'datom-maps-copy/1');
    assert.equal(m.version, 1);
    // head is authoritative from manifest.json, not the fallback option.
    assert.equal(m.head, 'head-hash-123');
    assert.equal(typeof m.generated_at, 'string');
    assert.ok(!Number.isNaN(Date.parse(m.generated_at)), 'generated_at not ISO-8601');
    assert.equal(m.count, 2); // derived from the two segment files
    assert.equal(Object.keys(m.segments).length, 2);
    for (const h of [a, b]) {
      const s = m.segments[h];
      assert.ok(Number.isInteger(s), `shard for ${h} not an int`);
      assert.ok(s >= 0 && s < 16, `shard for ${h} = ${s} out of [0,16)`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manifest: parseManifest round-trips a built manifest', () => {
  const dir = freshTmp();
  try {
    const a = hexName('segment-a');
    const b = hexName('segment-b');
    seedCopy(dir, [a, b], 'head-hash-123');
    const built = buildManifest(dir, { shards: 16 });

    const parsed = parseManifest(JSON.stringify(built));
    assert.deepEqual(parsed, built);

    // Also accepts a plain object.
    assert.deepEqual(parseManifest(built), built);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manifest: parseManifest throws on garbage and malformed structure', () => {
  assert.throws(() => parseManifest('not json at all'), /invalid JSON/);
  assert.throws(() => parseManifest('null'), /expected an object/);
  assert.throws(() => parseManifest('[1,2,3]'), /expected an object/);
  assert.throws(
    () => parseManifest(JSON.stringify({ format: 'wrong/format', version: 1, segments: {} })),
    /unsupported format/,
  );
  assert.throws(
    () => parseManifest(
      JSON.stringify({ format: 'datom-maps-copy/1', version: 2, segments: {} }),
    ),
    /unsupported version/,
  );
  assert.throws(
    () => parseManifest(
      JSON.stringify({ format: 'datom-maps-copy/1', version: 1, segments: { 'ZZ-not-hex': 0 } }),
    ),
    /invalid segment hash/,
  );
  assert.throws(
    () => parseManifest(
      JSON.stringify({ format: 'datom-maps-copy/1', version: 1, segments: { [hexName('x')]: 'nope' } }),
    ),
    /non-integer shard/,
  );
});

test('manifest: segmentsMissingFrom finds a deliberately-absent hash', () => {
  const dir = freshTmp();
  try {
    const a = hexName('segment-a');
    const b = hexName('segment-b');
    seedCopy(dir, [a, b], 'head-hash-123');
    const m = buildManifest(dir, { shards: 16 });

    // Both segments are present on disk -> nothing missing.
    assert.deepEqual(segmentsMissingFrom(m, dir), []);

    // A phantom hash in the manifest with no file on disk must be reported.
    const phantom = hexName('phantom');
    const sphantom = shardOf(phantom, 16);
    m.segments[phantom] = sphantom;

    assert.deepEqual(segmentsMissingFrom(m, dir), [{ hash: phantom, shard: sphantom }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── cross-check: replica.shardOf === manifest segments map ───────────────
test('cross-check: replica.shardOf(hash,16) === buildManifest().segments[hash]', () => {
  const dir = freshTmp();
  try {
    const hashes = [hexName('one'), hexName('two'), hexName('three')];
    seedCopy(dir, hashes, 'head-hash-123');

    const m = buildManifest(dir, { shards: 16 });
    for (const h of hashes) {
      assert.equal(m.segments[h], shardOf(h, 16), `shard mismatch for ${h}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── dht.mjs: graceful null/[] on Node 18 (bridge() === null) ─────────────
test('dht: pullSegment returns null on Node 18 (bridge null)', () => {
  const addr = 'blake3-' + 'ab'.repeat(32); // 64-hex content address
  assert.doesNotThrow(() => pullSegment(null, addr));
  assert.equal(pullSegment(null, addr), null);
});

test('dht: serveSegment returns null on Node 18 (bridge null)', () => {
  assert.doesNotThrow(() => serveSegment(null, '{"datoms":[]}'));
  assert.equal(serveSegment(null, '{"datoms":[]}'), null);
});

test('dht: listLocalAddresses returns [] and never throws on Node 18', () => {
  assert.doesNotThrow(() => listLocalAddresses(null));
  assert.deepEqual(listLocalAddresses(null), []);
});

// ── sync-manifest.mjs: publishManifest (injected announce, no bridge) ─────
test('sync-manifest: publishManifest delegates to the injected announcer', () => {
  const dir = freshTmp();
  try {
    seedCopy(dir, [hexName('aa', 32), hexName('bb', 32)], 'blake3-deadbeef');
    const manifest = buildManifest(dir);
    // Valid announcer -> root returned verbatim when it is a blake3 address.
    const root = 'blake3-' + 'c'.repeat(64);
    assert.equal(publishManifest(manifest, (json) => { assert.equal(typeof json, 'string'); return root; }), root);
    // Non-function / falsy manifest / bad return / throwing announcer -> null, no throw.
    assert.equal(publishManifest(manifest, null), null);
    assert.equal(publishManifest(null, () => root), null);
    assert.equal(publishManifest(manifest, () => 'not-an-address'), null);
    assert.doesNotThrow(() => publishManifest(manifest, () => { throw new Error('boom'); }));
    assert.equal(publishManifest(manifest, () => { throw new Error('boom'); }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
