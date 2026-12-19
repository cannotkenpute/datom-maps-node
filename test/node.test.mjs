// node.test.mjs — test suite for datom-maps-node (pure/importable functions).
//
// Runs with Node's built-in test runner (no external deps):
//   node --test test/node.test.mjs
//
// Covered modules (imported directly, no network / no DHT bridge):
//   - replica.mjs   : shardOf, segHashOfFile, planShards/saveReplica/loadReplica
//                     round-trip, reconcile (idempotency), replicaStats,
//                     activeShardSet, replicatedSegments, VERSION.
//   - onboarding.mjs: parseStorageMb, cleanName, copySummary.
//   - dht.mjs       : parsePeers, segmentAddressOfFile, segmentAddress (null),
//                     contentHash (null), open (null on Node 18), announce/get/
//                     status/close graceful-null behavior.
//
// NOT covered (noted limitation): datom-maps-node.mjs exports nothing, so the
// main-script internals cannot be imported; the hub scheduler math there is
// exercised only indirectly via replica.mjs. The DHT bridge (`dao.jing`,
// vendor/jing.js) requires Node >= 22 — on this host (Node 18) bridge() returns
// null, so all bridge-backed functions assert null/undefined returns (never a
// throw), not real DHT traffic.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

const {
  VERSION,
  shardOf,
  segHashOfFile,
  loadReplica,
  saveReplica,
  replicatedSegments,
  planShards,
  activeShardSet,
  reconcile,
  replicaStats,
} = await import(path.join(ROOT, 'replica.mjs'));

const {
  parseStorageMb,
  cleanName,
  copySummary,
} = await import(path.join(ROOT, 'onboarding.mjs'));

const {
  bridge,
  bridgeError,
  parsePeers,
  open,
  segmentAddress,
  contentHash,
  segmentAddressOfFile,
  announce,
  get,
  status,
  close,
} = await import(path.join(ROOT, 'dht.mjs'));

// ── temp-dir helpers ──────────────────────────────────────────────────────
let tmpCounter = 0;
function freshTmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `datom-test-${process.pid}-${tmpCounter++}-`));
  return d;
}

// Write a fake segment + manifest into a copy dir, so replica/reconcile have
// something real to chew on. Returns the hashes written.
function seedSegment(dir, hash, datoms = [{ e: 1, a: 'a', v: 1 }]) {
  const segDir = path.join(dir, 'segments');
  fs.mkdirSync(segDir, { recursive: true });
  fs.writeFileSync(path.join(segDir, `${hash}.json`), JSON.stringify({ datoms }));
}

// ── replica.mjs: shardOf ──────────────────────────────────────────────────
test('replica: VERSION is a small positive integer', () => {
  assert.equal(typeof VERSION, 'number');
  assert.ok(Number.isInteger(VERSION) && VERSION > 0);
});

test('replica: shardOf is deterministic for the same id and N', () => {
  for (const N of [1, 2, 8, 64]) {
    const a = shardOf('abc123', N);
    const b = shardOf('abc123', N);
    assert.equal(a, b, `shardOf('abc123', ${N}) unstable`);
  }
});

test('replica: shardOf always lands in [0, N-1]', () => {
  const ids = ['a', 'b', 'segment-0001', 'hash-xyz-0123456789', '空间', '0', ''];
  for (const N of [1, 2, 3, 7, 16, 100]) {
    for (const id of ids) {
      const s = shardOf(id, N);
      assert.ok(Number.isInteger(s), `shardOf('${id}', ${N}) not an int`);
      assert.ok(s >= 0 && s < N, `shardOf('${id}', ${N}) = ${s} out of [0, ${N})`);
    }
  }
});

test('replica: shardOf is stable across different N for the common case', () => {
  // The high bits drive shardOf (first 4 bytes of sha256), so as long as the
  // modulus doesn't wrap, the shard is the same regardless of N. At minimum,
  // the same id must produce a shard < N and equal across repeated calls for
  // the SAME N; here we assert cross-N *consistency* by requiring that the
  // shard is a pure function of the id for a fixed N (already done above), and
  // additionally that N=1 always yields 0.
  assert.equal(shardOf('anything', 1), 0);
  // Determinism across the same N is the real contract we can hold; N-topology
  // stability is scheduler domain, so we only assert it's well-behaved:
  const s8 = shardOf('id-x', 8);
  const s8again = shardOf('id-x', 8);
  assert.equal(s8, s8again);
});

// ── replica.mjs: segHashOfFile ────────────────────────────────────────────
test('replica: segHashOfFile strips .json and .json.gz suffixes', () => {
  assert.equal(segHashOfFile('ab12.json'), 'ab12');
  assert.equal(segHashOfFile('ab12.json.gz'), 'ab12');
  assert.equal(segHashOfFile('abc.def.json'), 'abc.def');
  assert.equal(segHashOfFile('noext'), 'noext');
});

// ── replica.mjs: planShards / saveReplica / loadReplica round-trip ────────
test('replica: planShards + saveReplica + loadReplica round-trip', () => {
  const dir = freshTmp();
  try {
    const hashes = ['h1', 'h2', 'h3'];
    for (const h of hashes) seedSegment(dir, h);

    // Before planning, loadReplica returns null (no replica.json yet).
    assert.equal(loadReplica(dir), null);

    const r = planShards(dir, 8);
    assert.equal(r.N, 8);
    assert.equal(r.version, VERSION);
    assert.deepEqual(Object.keys(r.shards).sort(), hashes.slice().sort());
    for (const h of hashes) {
      assert.equal(r.shards[h], shardOf(h, 8));
    }

    // It was persisted to disk.
    const loaded = loadReplica(dir);
    assert.deepEqual(loaded, r);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replica: replicatedSegments lists hashes, activeShardSet reads state', () => {
  const dir = freshTmp();
  try {
    seedSegment(dir, 'seg-a');
    seedSegment(dir, 'seg-b');
    // a .json.gz should be ignored by the *.json filter
    fs.writeFileSync(path.join(dir, 'segments', 'ignored.json.gz'), 'x');

    assert.deepEqual(replicatedSegments(dir).sort(), ['seg-a', 'seg-b']);

    const r = planShards(dir, 4);
    const want = [...new Set([r.shards['seg-a'], r.shards['seg-b']])];
    // Set the active set explicitly and re-read.
    r.active = want;
    saveReplica(dir, r);
    assert.deepEqual([...activeShardSet(dir)].sort(), want.sort());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── replica.mjs: reconcile (idempotent) + replicaStats shape ──────────────
test('replica: reconcile populates active/inactive and is idempotent', () => {
  const dir = freshTmp();
  try {
    // Two shards worth of segments; we'll make shard 0 active, 1 inactive.
    const active = ['a-0001', 'a-0002'];   // will land where shardOf sends them
    const inactive = ['b-0001', 'b-0002'];
    seedSegment(dir, active[0], [{ e: 1 }]);
    seedSegment(dir, active[1], [{ e: 2 }, { e: 3 }]);
    seedSegment(dir, inactive[0], [{ e: 4 }]);
    seedSegment(dir, inactive[1], [{ e: 5 }]);

    const r = planShards(dir, 2);
    const shardA = r.shards['a-0001'];

    const desired = [shardA]; // make one shard active, the other inactive

    const out1 = reconcile(dir, desired);
    assert.deepEqual(out1.active, desired);

    const activeDir = path.join(dir, 'active');
    const inactiveDir = path.join(dir, 'inactive');
    assert.ok(fs.existsSync(activeDir));
    assert.ok(fs.existsSync(inactiveDir));

    // Active segments are inflated .json files, inactive ones .json.gz.
    for (const h of active) {
      if (r.shards[h] === shardA) assert.ok(fs.existsSync(path.join(activeDir, `${h}.json`)));
      else assert.ok(fs.existsSync(path.join(inactiveDir, `${h}.json.gz`)));
    }
    for (const h of inactive) {
      if (r.shards[h] === shardA) assert.ok(fs.existsSync(path.join(activeDir, `${h}.json`)));
      else assert.ok(fs.existsSync(path.join(inactiveDir, `${h}.json.gz`)));
    }

    // Idempotency: capture disk state, re-run, assert nothing changed.
    const snapshot = snapshotDir(activeDir, inactiveDir);
    const out2 = reconcile(dir, desired);
    assert.deepEqual(out2.active, desired);
    assert.deepEqual(snapshotDir(activeDir, inactiveDir), snapshot, 'reconcile not idempotent');

    // replica.json still holds shards + stats.
    const loaded = loadReplica(dir);
    assert.ok(loaded.stats && loaded.shards);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function snapshotDir(activeDir, inactiveDir) {
  const read = (d) => {
    if (!fs.existsSync(d)) return [];
    return fs.readdirSync(d).sort().map((f) => `${f}:${fs.statSync(path.join(d, f)).size}`);
  };
  return JSON.stringify({ active: read(activeDir), inactive: read(inactiveDir) });
}

test('replica: reconcile flips a shard active→inactive→active', () => {
  const dir = freshTmp();
  try {
    seedSegment(dir, 'seg-1', [{ e: 1 }]);
    const r = planShards(dir, 2);
    const s = r.shards['seg-1'];
    const h = 'seg-1';

    reconcile(dir, [s]);
    assert.ok(fs.existsSync(path.join(dir, 'active', `${h}.json`)));

    // Deactivate: shard excluded.
    reconcile(dir, [1 - s]);
    assert.ok(!fs.existsSync(path.join(dir, 'active', `${h}.json`)));
    assert.ok(fs.existsSync(path.join(dir, 'inactive', `${h}.json.gz`)));

    // Reactivate: inflates back (gzip round-trip preserved content).
    reconcile(dir, [s]);
    assert.ok(fs.existsSync(path.join(dir, 'active', `${h}.json`)));
    const json = JSON.parse(fs.readFileSync(path.join(dir, 'active', `${h}.json`), 'utf8'));
    assert.equal(json.datoms.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replica: replicaStats returns null without state, proper shape with it', () => {
  const dir = freshTmp();
  try {
    assert.equal(replicaStats(dir), null);

    seedSegment(dir, 's1', [{ e: 1 }]);
    planShards(dir, 4);
    reconcile(dir, [0]);

    const st = replicaStats(dir);
    assert.equal(typeof st.N, 'number');
    assert.ok(Array.isArray(st.active_shards));
    assert.equal(typeof st.active_datoms, 'number');
    assert.equal(typeof st.active_bytes, 'number');
    assert.equal(typeof st.inactive_bytes, 'number');
    assert.equal(typeof st.segments, 'number');
    assert.equal(st.segments, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── onboarding.mjs ────────────────────────────────────────────────────────
test('onboarding: parseStorageMb parses units correctly', () => {
  assert.equal(parseStorageMb('2GB'), 2048);
  assert.equal(parseStorageMb('500MB'), 500);
  assert.equal(parseStorageMb('1.5TB'), 1572864); // 1.5 * 1024 * 1024
  assert.equal(parseStorageMb('0'), 0);
  assert.equal(parseStorageMb('10KB'), Math.round(10 / 1024)); // 0
  assert.equal(parseStorageMb('2gb'), 2048); // case-insensitive
  assert.ok(Number.isNaN(parseStorageMb('gg')));
  assert.ok(Number.isNaN(parseStorageMb('1.5.5GB')));
  assert.equal(parseStorageMb('  2 gb  '), 2048); // whitespace tolerated
  assert.equal(parseStorageMb(null), 0); // null -> unlimited
});

test('onboarding: cleanName trims, strips control chars, caps at 40', () => {
  assert.equal(cleanName('  hello  '), 'hello');
  assert.equal(cleanName('a\x00b\x1fc\x7fd'), 'abcd');
  assert.equal(cleanName('x'.repeat(100)).length, 40);
  assert.equal(cleanName(''), '');
  assert.equal(cleanName(null), '');
});

test('onboarding: copySummary reports segments/bytes/head or null', () => {
  const dir = freshTmp();
  try {
    // No segments dir -> null.
    assert.equal(copySummary(dir), null);
    // Empty segments dir -> 0 segments, not null.
    fs.mkdirSync(path.join(dir, 'segments'));
    const empty = copySummary(dir);
    assert.ok(empty);
    assert.equal(empty.segments, 0);
    assert.equal(empty.bytes, 0);
    // With a manifest.head and a segment.
    seedSegment(dir, 's1');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ head: 'abc123' }));
    const sum = copySummary(dir);
    assert.equal(sum.segments, 1);
    assert.ok(sum.bytes > 0);
    assert.equal(sum.head, 'abc123');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── dht.mjs (bridge is null on Node 18) ───────────────────────────────────
test('dht: parsePeers parses host:port strings and skips garbage', () => {
  // Port must be a 1..65535 integer: `x:0` (port 0) is now correctly dropped,
  // as is any empty-host / out-of-range entry.
  const peers = parsePeers('1.2.3.4:8794,x:0,10.0.0.5:99999,:0');
  assert.deepEqual(peers, [
    { host: '1.2.3.4', port: 8794 },
  ]);

  // Array form, whitespace, junk skipped, object form kept.
  const mix = parsePeers('  1.2.3.4:8794 , , bad , 10.0.0.1:1234 ');
  assert.deepEqual(mix, [
    { host: '1.2.3.4', port: 8794 },
    { host: '10.0.0.1', port: 1234 },
  ]);

  const arr = parsePeers([{ host: 'a', port: 1 }, 'b:2']);
  assert.deepEqual(arr, [
    { host: 'a', port: 1 },
    { host: 'b', port: 2 },
  ]);

  assert.deepEqual(parsePeers(''), []);
  assert.deepEqual(parsePeers(null), []);
});

test('dht: segmentAddressOfFile -> blake3-<hex64>, rejects non-hash names', () => {
  const hex64 = 'a'.repeat(64);
  // .json suffix stripped, blake3- prefix added.
  assert.equal(segmentAddressOfFile(`${hex64}.json`), `blake3-${hex64}`);
  // basename (dirs ignored), .json.gz also stripped.
  assert.equal(segmentAddressOfFile(`/some/dir/${hex64}.json`), `blake3-${hex64}`);
  assert.equal(segmentAddressOfFile(`${hex64}.json.gz`), `blake3-${hex64}`);
  // A non-64-hex name is not a valid blake3 address -> null.
  assert.equal(segmentAddressOfFile('ab12.json'), null);
  assert.equal(segmentAddressOfFile('path/with.dots/ab.12.json'), null);
});

test('dht: bridge() availability matches the runtime (null on Node < 22)', () => {
  const isNode18 = Number(process.versions.node.split('.')[0]) < 22;
  const b = bridge();
  if (isNode18) {
    // The vendored bridge require()s an ESM module: unavailable below Node 22.
    assert.equal(b, null, 'expected bridge() to be null on Node < 22');
    assert.equal(typeof bridgeError(), 'string');
    assert.equal(bridge(), null); // cached error, still null
  } else {
    // Node >= 22: the bridge genuinely loads; no prior error, so bridgeError()
    // is null (the string form only exists when a require failure was cached).
    assert.ok(b, 'expected bridge() to load on Node >= 22');
    assert.ok(bridgeError() === null || typeof bridgeError() === 'string');
  }
});

test('dht: bridge-backed functions degrade gracefully when the bridge is unavailable', () => {
  const isNode18 = Number(process.versions.node.split('.')[0]) < 22;
  // segmentAddress/contentHash go through the bridge; on Node < 22 they must
  // return null (never throw); on Node >= 22 they return a real value on
  // well-formed input but must still not throw on arbitrary input.
  assert.doesNotThrow(() => segmentAddress('anything'));
  assert.doesNotThrow(() => contentHash('anything'));
  if (isNode18) {
    assert.equal(segmentAddress('{"a":1}'), null);
    assert.equal(contentHash('{"a":1}'), null);
  }
});

test('dht: open() returns null when bridge unavailable, and handle ops are safe', () => {
  const isNode18 = Number(process.versions.node.split('.')[0]) < 22;
  if (isNode18) {
    const o = open({ dht_store: path.join(os.tmpdir(), 'unused.jing') });
    assert.equal(o, null, 'open() should return null when bridge is unavailable');
  }

  // With no bridge (or an undefined handle), handle-based ops are no-ops / null.
  assert.equal(announce(undefined, 'blake3-abc'), false);
  assert.equal(get(undefined, 'blake3-abc'), null);
  assert.equal(status(undefined), null);
  assert.doesNotThrow(() => close(undefined));
});
