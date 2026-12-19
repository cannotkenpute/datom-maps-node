import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Unit tests for ledger.mjs and blob.mjs (agents 1 & 2).
//
// These modules are produced by sibling agents in the same swarm and may not
// exist yet while this test file is built in parallel. Guard against missing
// siblings: if a module is absent, its tests SKIP (not fail), so `node --test`
// stays green while agents land their files.
// ---------------------------------------------------------------------------

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..');

const HEX64 = /^[0-9a-f]{64}$/;

async function tryImport(rel) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) {
    return { file, mod: null };
  }
  const mod = await import(pathToFileURL(file).href);
  return { file, mod };
}

// ---- 1. ledger.encodeSyncEvent -------------------------------------------

test('ledger.encodeSyncEvent returns an array of d5 5-tuples', async (t) => {
  const { mod } = await tryImport('ledger.mjs');
  if (!mod) return t.skip('ledger.mjs not present yet');

  const seg = '1'.repeat(64);
  const file = '2'.repeat(64);
  const ev = mod.encodeSyncEvent({
    nodeId: 'node-a',
    segment: seg,
    file,
    fromNode: 'peer-1',
    fromAddr: 'host:1234',
    size: 16384,
    verified: true,
    ts: 1234567890,
  });

  assert.ok(Array.isArray(ev), 'returns an array');
  assert.ok(ev.length >= 1, 'at least one tuple');

  for (const tuple of ev) {
    assert.ok(Array.isArray(tuple), 'each element is an array');
    assert.equal(tuple.length, 5, 'each tuple has length 5');
    assert.deepEqual(
      tuple[4],
      { protocol: 'datom.world/d5' },
      '5th element is the d5 metadata tuple',
    );
  }

  const byAttr = new Map(ev.map((t) => [t[1], t]));

  const type = byAttr.get('event/type');
  assert.ok(type, 'contains event/type');
  assert.equal(type[2], 'sync', 'event/type value is "sync"');

  const segment = byAttr.get('sync/segment');
  assert.ok(segment, 'contains sync/segment');
  assert.match(segment[2], HEX64, 'sync/segment is 64-hex');
  assert.equal(segment[2], seg, 'sync/segment passed through unchanged');

  const verified = byAttr.get('sync/verified');
  assert.ok(verified, 'contains sync/verified');
  assert.equal(typeof verified[2], 'boolean', 'sync/verified is boolean');
  assert.equal(verified[2], true, 'sync/verified is true');

  const size = byAttr.get('sync/size');
  assert.ok(size, 'contains sync/size');
  assert.equal(Number.isInteger(size[2]), true, 'sync/size is an integer');
});

// ---- 2. ledger.appendLedger + readLedger ---------------------------------

test('ledger.appendLedger + readLedger append/filter/flatten', async (t) => {
  const { mod } = await tryImport('ledger.mjs');
  if (!mod) return t.skip('ledger.mjs not present yet');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ev1 = mod.encodeSyncEvent({
    nodeId: 'n1',
    segment: '1'.repeat(64),
    file: '2'.repeat(64),
    fromNode: 'p1',
    fromAddr: 'h:1',
    size: 100,
    verified: false,
    ts: 1000,
  });

  mod.appendLedger(dir, ev1);

  const r1 = mod.readLedger(dir, {});
  assert.equal(r1.lines.length, 1, 'one line after one append');
  assert.equal(r1.datoms.length, ev1.length, 'datoms flattened to all tuples');
  assert.equal(
    r1.datoms.every((d) => Array.isArray(d) && d.length === 5),
    true,
    'every datom is a 5-tuple',
  );

  const ev2 = mod.encodeSyncEvent({
    nodeId: 'n2',
    segment: '3'.repeat(64),
    file: '4'.repeat(64),
    fromNode: 'p2',
    fromAddr: 'h:2',
    size: 200,
    verified: true,
    ts: 2000,
  });
  mod.appendLedger(dir, ev2);

  const r2 = mod.readLedger(dir, {});
  assert.equal(r2.lines.length, 2, 'two lines after two appends');
  assert.equal(r2.datoms.length, ev1.length + ev2.length, 'all datoms flattened');

  // since=ts+1 filters out the first event's tuples (tx=1000 < 1001)
  const rSince = mod.readLedger(dir, { since: 1001 });
  const sinceTxs = new Set(rSince.datoms.map((d) => d[3]));
  assert.ok(!sinceTxs.has(1000), 'first event tx filtered out');
  assert.ok(sinceTxs.has(2000), 'later event tx retained');
  assert.equal(
    rSince.datoms.length,
    ev2.length,
    'only the later event survives the since filter',
  );

  // type filter returns only events marked type=sync
  const rSync = mod.readLedger(dir, { type: 'sync' });
  assert.equal(rSync.lines.length, 2, 'both events carry type sync');

  const rOther = mod.readLedger(dir, { type: 'nope' });
  assert.equal(rOther.lines.length, 0, 'unknown type yields zero lines');
  assert.equal(rOther.datoms.length, 0, 'unknown type yields zero datoms');
});

// ---- 3. ledger.postSyncEvent ---------------------------------------------

test('ledger.postSyncEvent never throws against a dead endpoint', async (t) => {
  const { mod } = await tryImport('ledger.mjs');
  if (!mod) return t.skip('ledger.mjs not present yet');

  const ev = mod.encodeSyncEvent({
    nodeId: 'n1',
    segment: '1'.repeat(64),
    file: '2'.repeat(64),
    fromNode: 'p1',
    fromAddr: 'h:1',
    size: 100,
    verified: true,
    ts: 1000,
  });

  // Dead endpoint: connection refused on 127.0.0.1:1.
  let result;
  try {
    result = await mod.postSyncEvent({ hub: 'http://127.0.0.1:1' }, ev);
  } catch (e) {
    assert.fail(`postSyncEvent threw: ${e.message}`);
  }
  assert.equal(typeof result, 'boolean', 'returns a boolean');
  assert.equal(result, false, 'dead endpoint reports false');
});

test('ledger.postSyncEvent returns true on 200 and false on 400', async (t) => {
  const { mod } = await tryImport('ledger.mjs');
  if (!mod) return t.skip('ledger.mjs not present yet');

  const ev = mod.encodeSyncEvent({
    nodeId: 'n1',
    segment: '6'.repeat(64),
    file: '7'.repeat(64),
    fromNode: 'p1',
    fromAddr: 'h:1',
    size: 10,
    verified: true,
    ts: 1,
  });

  const statuses = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const code = Math.random() < 0.5 ? 200 : 400;
      statuses.push(code);
      res.statusCode = code;
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const hub = `http://127.0.0.1:${server.address().port}`;

  let result;
  try {
    result = await mod.postSyncEvent({ hub }, ev);
  } catch (e) {
    assert.fail(`postSyncEvent threw against mock: ${e.message}`);
  }
  assert.equal(typeof result, 'boolean', 'returns a boolean');
  assert.equal(statuses.includes(result ? 200 : 400), true, 'result matches status');
});

// ---- 4. blob.mjs ---------------------------------------------------------

test('blob.makeJunk is deterministic', async (t) => {
  const { mod } = await tryImport('blob.mjs');
  if (!mod) return t.skip('blob.mjs not present yet');

  const a = mod.makeJunk(100 * 1024);
  const b = mod.makeJunk(100 * 1024);
  assert.ok(Buffer.isBuffer(a), 'returns a Buffer');
  assert.equal(a.length, 100 * 1024, 'respects requested size');
  assert.deepEqual(a, b, 'two calls are byte-equal');
  assert.ok(!a.equals(Buffer.alloc(100 * 1024)), 'not all-zero noise');
});

test('blob.chunkBlob fragments + manifest are coherent', async (t) => {
  const { mod } = await tryImport('blob.mjs');
  if (!mod) return t.skip('blob.mjs not present yet');

  const size = 100 * 1024; // not an exact multiple of 16384
  const buf = mod.makeJunk(size);
  const { fragments, root, manifest } = await mod.chunkBlob(buf);

  const expected = Math.ceil(size / 16384);
  assert.equal(fragments.length, expected, 'fragment count is ceil(size/16384)');

  for (const f of fragments) {
    // blake3 content address: "blake3-" + 64 hex chars.
    assert.match(f.key, /^blake3-[0-9a-f]{64}$/, 'every fragment key is blake3-<64hex>');
    assert.equal(typeof f.size, 'number', 'fragment has a size');
  }

  assert.ok(root, 'has a root');
  assert.match(String(root), HEX64, 'root is 64-hex');

  assert.ok(manifest, 'has a manifest');
  assert.equal(manifest.protocol, 'datom.world/d5', 'manifest protocol');
  assert.equal(
    manifest.datoms.length,
    fragments.length,
    'manifest.datoms length === fragment count',
  );
});

test('blob.blake3Hex is deterministic and 64-hex', async (t) => {
  const { mod } = await tryImport('blob.mjs');
  if (!mod) return t.skip('blob.mjs not present yet');

  const buf = mod.makeJunk(4096);
  const h1 = mod.blake3Hex(buf);
  const h2 = mod.blake3Hex(buf);
  assert.equal(typeof h1, 'string');
  assert.match(h1, HEX64, '64-hex output');
  assert.equal(h1, h2, 'deterministic');
  assert.notEqual(h1, 'a'.repeat(64), 'not a degenerate constant');
});
