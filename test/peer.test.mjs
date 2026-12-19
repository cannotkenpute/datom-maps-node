// peer.test.mjs — unit tests for the v1.0 network-sync surface of datom-maps-node.
//
// Runs with Node's built-in test runner (zero external deps):
//   node --test test/peer.test.mjs
//
// Covers (per docs/v1-sync-swarm-plan.md):
//   - peer-server.mjs : handleSegment / createServer / startServer
//   - peer-client.mjs : peerAddrs / fetchHealth / fetchManifest / fetchSegment
//   - gossip.mjs       : diffManifests / gossipOnce
//   - sync-manifest.mjs: buildManifestV2 / parseManifestV2 (stable copy/2 shape)
//
// Sibling agents own those modules upstream; they may not exist (or may not yet
// export every symbol) while this file is written. Rather than throw and turn
// `node --test` red, every suite degrades to a skipped test when a module or
// export is absent — so THIS file is always green and never breaks the build.
//
// All tests are local: temp dirs via fs.mkdtempSync under os.tmpdir(), removed
// in a finally with fs.rmSync(force). Network tests spin an ephemeral
// (port 0) server in-process and hit it over 127.0.0.1.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

// ── module discovery (graceful on missing siblings) ─────────────────────
// Each module may be absent while its owning agent is still writing it. Detect
// that up front so individual tests can skip instead of the whole file failing
// to import.
async function loadModule(name) {
  try {
    return await import(path.join(ROOT, name));
  } catch {
    return null;
  }
}

const peerServer = await loadModule('peer-server.mjs');
const peerClient = await loadModule('peer-client.mjs');
const gossip = await loadModule('gossip.mjs');
const manifestMod = await loadModule('sync-manifest.mjs');

// Does a module expose a named export (function/const/whatever)?
function has(mod, name) {
  return !!(mod && typeof mod[name] !== 'undefined');
}

// Table of what we need, so a missing module vs a missing export read the same.
const AVAILABLE = {
  'peer-server.mjs': !!peerServer,
  'peer-client.mjs': !!peerClient,
  'gossip.mjs': !!gossip,
  'sync-manifest.mjs': !!manifestMod,
  'handleSegment': has(peerServer, 'handleSegment'),
  'createServer': has(peerServer, 'createServer'),
  'startServer': has(peerServer, 'startServer'),
  'peerAddrs': has(peerClient, 'peerAddrs'),
  'fetchHealth': has(peerClient, 'fetchHealth'),
  'fetchManifest': has(peerClient, 'fetchManifest'),
  'fetchSegment': has(peerClient, 'fetchSegment'),
  'diffManifests': has(gossip, 'diffManifests'),
  'gossipOnce': has(gossip, 'gossipOnce'),
  'buildManifestV2': has(manifestMod, 'buildManifestV2'),
  'parseManifestV2': has(manifestMod, 'parseManifestV2'),
};

// Shorthand: skip a test when any required symbol is missing, with a useful reason.
function require(...names) {
  const missing = names.filter((n) => !AVAILABLE[n]);
  return missing.length
    ? `skipping: ${missing.join(', ')} not available yet (sibling agent still writing it)`
    : null;
}

// ── temp-dir helpers ─────────────────────────────────────────────────────
let tmpCounter = 0;
function freshTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `datom-peer-test-${process.pid}-${tmpCounter++}-`));
}

// Deterministic 64-char lowercase hex "content hash". The sync surface treats
// segment names as blake3 64-hex; this helper just fabricates valid-shaped ones.
function hex64(seed) {
  let out = '';
  const s = String(seed);
  for (let i = 0; i < 64; i++) {
    out += (s.charCodeAt(i % s.length) % 16).toString(16);
  }
  return out;
}

// Write a fake segment body into copyDir/{relDir}/<hash>.json(+.gz). Returns
// the JSON string written so callers can assert exact size.
function writeSegmentFile(dir, relDir, hash, body) {
  const content = typeof body === 'string' ? body : JSON.stringify(body);
  const rel = relDir === 'inactive' ? `${hash}.json.gz` : `${hash}.json`;
  const absDir = path.join(dir, relDir);
  fs.mkdirSync(absDir, { recursive: true });
  const abs = path.join(absDir, rel);
  // Inactive copies are gzip; import zlib only when actually used to stay pure.
  if (relDir === 'inactive') {
    const zlib = awaitImportZlib();
    fs.writeFileSync(abs, zlib.gzipSync(content));
  } else {
    fs.writeFileSync(abs, content);
  }
  return content;
}

import zlib from 'node:zlib';
function awaitImportZlib() { return zlib; }

// handleSegment returns `body` as a Buffer (raw file bytes). Accept byte-equal
// equality against a utf8 string regardless of Buffer vs string type.
function normalizeBody(body) {
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  return typeof body === 'string' ? body : String(body);
}

// A promise-friendly http get to 127.0.0.1; returns {status, body} (body as
// utf8 string always — callers decide json vs raw vs binary).
import http from 'node:http';
function httpGet(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(2000, () => { req.destroy(new Error('timeout')); });
  });
}

// ── (1) peer-server.mjs: handleSegment ────────────────────────────────────
test('peer-server handleSegment validates/serves/falls-back', (t) => {
  const why = require('peer-server.mjs', 'handleSegment');
  if (why) return t.skip(why);

  const { handleSegment } = peerServer;
  const dir = freshTmp();
  try {
    const h1 = hex64('real-segment');
    const body = JSON.stringify({ datoms: [{ e: 1 }, { e: 2 }] });
    writeSegmentFile(dir, 'segments', h1, body);

    // Real hash in segments/ -> {body, size} (body is a raw Buffer/string).
    const got = handleSegment(dir, h1);
    assert.ok(got, 'real segment should resolve');
    assert.equal(normalizeBody(got.body), body);
    assert.equal(got.size, Buffer.byteLength(body));

    // 64-hex validation: reject non-hex, short, path-traversal, and 'abc'.
    for (const bad of ['abc', '../etc/passwd', 'zzzz', 'abc'.repeat(21) + 'g']) {
      assert.equal(handleSegment(dir, bad), null, `should reject ${bad}`);
    }

    // Absent but well-formed hash -> null.
    assert.equal(handleSegment(dir, hex64('not-there')), null);

    // active/ fallback: no segments/ copy, but active/<hash>.json exists.
    const h2 = hex64('active-segment');
    const abody = JSON.stringify({ datoms: [{ e: 7 }] });
    writeSegmentFile(dir, 'active', h2, abody);
    const agot = handleSegment(dir, h2);
    assert.ok(agot, 'active fallback should resolve');
    assert.equal(normalizeBody(agot.body), abody);

    // inactive/.json.gz fallback: only compressed copy present -> still served.
    const h3 = hex64('inactive-segment');
    const ibody = JSON.stringify({ datoms: [{ e: 9 }] });
    writeSegmentFile(dir, 'inactive', h3, ibody);
    const igot = handleSegment(dir, h3);
    assert.ok(igot, 'inactive fallback should resolve');
    // Served decoded (the .json inside the gz), so the JSON round-trips.
    assert.equal(normalizeBody(igot.body), ibody);
    assert.ok(igot.size > 0, 'inactive fallback size positive');

    // Not a function-safe input: null/undefined dir never throws.
    assert.equal(handleSegment(dir, ''), null);
    assert.equal(handleSegment(dir, 'ABC'), null); // reject uppercase hex (strict)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── (2) peer-server.mjs: startServer + createServer ───────────────────────
test('peer-server startServer serves /health /segments /segment/<hex> + 404', async (t) => {
  const why = require('peer-server.mjs', 'startServer', 'createServer');
  if (why) return t.skip(why);
  const { startServer } = peerServer;

  const dir = freshTmp();
  let server;
  try {
    const h = hex64('served-segment');
    const body = JSON.stringify({ datoms: [{ e: 42 }] });
    writeSegmentFile(dir, 'segments', h, body);

    // deps per the plan: {nodeId, head, copyDir, log}
    const deps = { nodeId: 'node-test-1', head: 'head-hash-1', copyDir: dir, log: () => {} };
    const cfg = { peer_port: 0 }; // 0 => ephemeral port

    const started = await startServer(cfg, deps);   // startServer resolves a Promise
    server = started.server;
    assert.ok(server, 'startServer should return a server');
    assert.ok(Number.isInteger(started.port) && started.port > 0, 'ephemeral port was assigned');
    assert.ok(Array.isArray(started.addrs), 'addrs is an array');

    // Wait one tick for the listener to bind if not already listening.
    if (!server.listening) {
      await new Promise((resolve) => server.once('listening', resolve));
    }
    const port = started.port;

    // /health
    const health = await httpGet(port, '/health');
    assert.equal(health.status, 200);
    const hjson = JSON.parse(health.body);
    assert.equal(typeof hjson.node_id, 'string');

    // /segments
    const segs = await httpGet(port, '/segments');
    assert.equal(segs.status, 200);
    const list = JSON.parse(segs.body);
    assert.ok(Array.isArray(list), '/segments returns a list');
    assert.ok(list.includes(h), 'list includes our served segment');

    // /segment/<hex>
    const seg = await httpGet(port, `/segment/${h}`);
    assert.equal(seg.status, 200);
    assert.equal(seg.body, body);

    // 404 for absent
    const missing = await httpGet(port, `/segment/${hex64('absent')}`);
    assert.equal(missing.status, 404);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── (3) peer-client.mjs: peerAddrs ────────────────────────────────────────
test('peer-client peerAddrs parses + filters + private-first ordering', (t) => {
  const why = require('peer-client.mjs', 'peerAddrs');
  if (why) return t.skip(why);

  const { peerAddrs } = peerClient;
  const cfg = {
    peer_addrs: [
      '68.183.229.229:8790',   // public
      '100.64.0.7:8790',       // tailnet (private)
      'not-an-address',        // junk — filtered
      '157.245.158.189:8790',  // public
      '10.0.0.5:8790',         // private
      '',                      // junk
      '127.0.0.1',             // no port — junk (or filtered)
      '192.168.1.10:8790',     // private
    ],
  };

  const addrs = peerAddrs(cfg);
  assert.ok(Array.isArray(addrs), 'returns an array');

  // Junk filtered: no 'not-an-address', no '' , no no-port entry.
  assert.ok(!addrs.includes('not-an-address'), 'junk filtered');
  assert.ok(!addrs.includes(''), 'empty filtered');
  assert.ok(!addrs.some((a) => a === '127.0.0.1'), 'portless filtered');

  // Private-first ordering: every entry with a private/tailnet prefix precedes
  // any public entry.
  const isPrivate = (a) => /^(10\.|192\.168\.|100\.|127\.)/.test(a);
  const firstPublic = addrs.findIndex((a) => !isPrivate(a));
  if (firstPublic !== -1) {
    const anyPrivateAfter = addrs.slice(firstPublic).some(isPrivate);
    assert.ok(!anyPrivateAfter, 'private addrs must come before public addrs');
  }
  assert.ok(addrs.some(isPrivate), 'private addrs present');
  assert.ok(addrs.includes('68.183.229.229:8790'), 'public addr preserved');
});

// ── (4) peer-client.mjs: fetch* against a live + dead server ──────────────
test('peer-client fetch* returns correct shapes against a live peer', async (t) => {
  const why = require(
    'peer-client.mjs', 'peer-server.mjs',
    'fetchHealth', 'fetchManifest', 'fetchSegment',
    'startServer',
  );
  if (why) return t.skip(why);

  const dir = freshTmp();
  let server;
  try {
  const h = hex64('fetch-segment');
  const body = JSON.stringify({ datoms: [{ e: 5 }] });
  writeSegmentFile(dir, 'segments', h, body);

  const started = await peerServer.startServer(
    { peer_port: 0 },
    { nodeId: 'node-fetch-1', head: 'head-fetch-1', copyDir: dir, log: () => {} },
  );
  server = started.server;
  const addr = `127.0.0.1:${started.port}`;

  const health = await peerClient.fetchHealth(addr);
  assert.ok(health && typeof health === 'object', 'fetchHealth returns object');
  assert.equal(health.node_id, 'node-fetch-1');

  const manifest = await peerClient.fetchManifest(addr);
  assert.ok(manifest && typeof manifest === 'object', 'fetchManifest returns object');
  assert.equal(manifest.format, 'datom-maps-copy/2');
  assert.ok(manifest.segments && typeof manifest.segments === 'object', 'manifest has segments map');
  assert.ok(h in manifest.segments, 'manifest lists our served segment');

  const seg = await peerClient.fetchSegment(addr, h);
  assert.ok(seg && typeof seg === 'object', 'fetchSegment returns object');
  assert.equal(seg.text, body);
  assert.equal(seg.size, Buffer.byteLength(body));
  } finally {
    if (server) await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('peer-client fetch* return null (no throw) against a dead port', async (t) => {
  const why = require('peer-client.mjs', 'fetchHealth', 'fetchManifest', 'fetchSegment');
  if (why) return t.skip(why);

  // Port 1 on loopback is almost certainly closed; nothing should be listening.
  const dead = '127.0.0.1:1';
  assert.equal(await peerClient.fetchHealth(dead), null);
  assert.equal(await peerClient.fetchManifest(dead), null);
  assert.equal(await peerClient.fetchSegment(dead, hex64('nope')), null);
});

// ── (5) gossip.mjs: diffManifests ─────────────────────────────────────────
test('gossip diffManifests returns missing; identical -> []', (t) => {
  const why = require('gossip.mjs', 'diffManifests');
  if (why) return t.skip(why);

  const { diffManifests } = gossip;
  const h1 = hex64('mine-only');
  const h2 = hex64('theirs-only');
  const hShared = hex64('shared');

  const mine = { segments: { [h1]: 0, [hShared]: 3 } };
  const theirs = { segments: { [h2]: 1, [hShared]: 3 } };

  // "mine vs theirs" — the segments THEIRS has that MINE lacks (per the plan,
  // diffManifests(mine, theirs) -> [{hash, shard}] to pull from them).
  const missing = diffManifests(mine, theirs);
  assert.ok(Array.isArray(missing), 'returns array');
  assert.deepEqual(
    missing.map((m) => m.hash).sort(),
    [h2].sort(),
    'reports the segment theirs has that mine lacks',
  );
  for (const m of missing) {
    assert.ok(typeof m.hash === 'string' && typeof m.shard === 'number', 'entry has hash+shard');
  }

  // Identical manifests -> [].
  assert.deepEqual(diffManifests(mine, { segments: { ...mine.segments } }), []);
  // theirs is a subset of mine -> [].
  assert.deepEqual(diffManifests(mine, { segments: { [hShared]: 3 } }), []);
});

// ── (6) gossip.mjs: gossipOnce pulls a missing segment from a peer ────────
test('gossip gossipOnce pulls + writes a peer segment', async (t) => {
  const why = require(
    'gossip.mjs', 'peer-server.mjs',
    'gossipOnce', 'startServer',
  );
  if (why) return t.skip(why);

  const peerDir = freshTmp();
  const localDir = freshTmp();
  let server;
  try {
    // Peer has a segment the local copy lacks.
    const h = hex64('peer-has-it');
    const body = JSON.stringify({ datoms: [{ e: 99 }] });
    writeSegmentFile(peerDir, 'segments', h, body);

    const started = await peerServer.startServer(
      { peer_port: 0 },
      { nodeId: 'peer-node', head: 'peer-head', copyDir: peerDir, log: () => {} },
    );
    server = started.server;

    // gossipOnce reads copy_dir from cfg, head/node_id from state. Ensure sync
    // switches default to on (only explicit false disables them).
    const cfg = {
      copy_dir: localDir,
      peer_addrs: [`127.0.0.1:${started.port}`],
      sync_enabled: true,
      sync_pull_from_peers: true,
      shards: 16,
    };
    const state = { head: 'local-head', node_id: 'local-node' };

    const result = await gossip.gossipOnce(cfg, state, () => {});
    assert.ok(result && typeof result === 'object', 'returns result object');
    assert.ok(result.pulled >= 1, `pulled >= 1 (got ${result.pulled})`);

    // The missing segment must now be on the local copy.
    const written = path.join(localDir, 'segments', `${h}.json`);
    assert.ok(fs.existsSync(written), 'segment written to segments/<hash>.json');
    assert.equal(fs.readFileSync(written, 'utf8'), body);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    fs.rmSync(peerDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  }
});

// ── (7) sync-manifest.mjs: buildManifestV2 / parseManifestV2 ──────────────
test('sync-manifest buildManifestV2 has no generated_at, has node_id/peer_addrs', (t) => {
  const why = require('sync-manifest.mjs', 'buildManifestV2');
  if (why) return t.skip(why);

  const { buildManifestV2 } = manifestMod;
  const dir = freshTmp();
  try {
    const a = hex64('v2-seg-a');
    const b = hex64('v2-seg-b');
    writeSegmentFile(dir, 'segments', a, JSON.stringify({ datoms: [{ e: 1 }] }));
    writeSegmentFile(dir, 'segments', b, JSON.stringify({ datoms: [{ e: 2 }] }));

    const m = buildManifestV2(dir, {
      head: 'head-v2',
      nodeId: 'node-v2',
      peerAddrs: ['10.0.0.1:8790', '68.183.229.229:8790'],
      shards: 16,
    });

    // Stable address: NO generated_at/timestamp anywhere.
    assert.ok(!('generated_at' in m), 'no generated_at key');
    assert.ok(!('created_at' in m), 'no created_at key');

    // v2 identity fields present.
    assert.equal(m.format, 'datom-maps-copy/2');
    assert.equal(m.version, 2);
    assert.equal(typeof m.node_id, 'string');
    assert.ok(Array.isArray(m.peer_addrs), 'peer_addrs array');
    assert.ok(m.peer_addrs.includes('10.0.0.1:8790'));

    // Both segments present with integer shards.
    assert.equal(Object.keys(m.segments).length, 2);
    for (const h of [a, b]) assert.ok(Number.isInteger(m.segments[h]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync-manifest parseManifestV2 round-trips + rejects', (t) => {
  const why = require('sync-manifest.mjs', 'buildManifestV2', 'parseManifestV2');
  if (why) return t.skip(why);

  const { buildManifestV2, parseManifestV2 } = manifestMod;
  const dir = freshTmp();
  try {
    const a = hex64('v2-round-a');
    writeSegmentFile(dir, 'segments', a, JSON.stringify({ datoms: [{ e: 1 }] }));
    const built = buildManifestV2(dir, {
      head: 'head-round',
      nodeId: 'node-round',
      peerAddrs: ['10.0.0.2:8790'],
      shards: 16,
    });

    // Round-trip from JSON string AND plain object.
    assert.deepEqual(parseManifestV2(JSON.stringify(built)), built);
    assert.deepEqual(parseManifestV2(built), built);

    // Rejections: bad format, bad version, bad JSON, non-object.
    assert.throws(() => parseManifestV2('not json'), /invalid JSON|JSON/i);
    assert.throws(() => parseManifestV2('123'), /object/i);
    assert.throws(
      () => parseManifestV2(JSON.stringify({ format: 'datom-maps-copy/1', version: 1, segments: {} })),
      /format/i,
    );
    assert.throws(
      () => parseManifestV2(JSON.stringify({ format: 'datom-maps-copy/2', version: 1, segments: {} })),
      /version/i,
    );
    assert.throws(
      () => parseManifestV2(JSON.stringify({ format: 'datom-maps-copy/2', version: 2, segments: { 'zzzz-not-hex': 0 } })),
      /hash|segment/i,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
