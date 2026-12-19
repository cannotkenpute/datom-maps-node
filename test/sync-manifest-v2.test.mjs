// Temporary self-check for sync-manifest.mjs v2 additions (agent manifest-v2).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FORMAT_V2,
  buildManifestV2,
  parseManifestV2,
  // v1 exports must remain intact:
  FORMAT, VERSION, buildManifest, parseManifest, segmentsMissingFrom, publishManifest,
} from '../sync-manifest.mjs';

const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);

function makeCopyDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scm-v2-'));
  fs.mkdirSync(path.join(dir, 'segments'));
  fs.writeFileSync(path.join(dir, 'segments', H1 + '.json'), '{}');
  fs.writeFileSync(path.join(dir, 'segments', H2 + '.json'), '{}');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ head: H1 }));
  return dir;
}

test('buildManifestV2 produces stable, timestamp-free manifest', () => {
  const dir = makeCopyDir();
  const m = buildManifestV2(dir, {
    head: H1,
    nodeId: 'node-abc',
    peerAddrs: ['100.64.0.2:8790', '157.245.158.189:8790', '100.64.0.2:8790', '100.64.0.1:8790'],
    shards: 16,
  });
  assert.strictEqual(m.format, FORMAT_V2);
  assert.strictEqual(m.version, 2);
  assert.strictEqual(m.node_id, 'node-abc');
  assert.ok(!('generated_at' in m), 'must NOT have generated_at');
  assert.ok(!('created_at' in m), 'must NOT have created_at');
  assert.deepStrictEqual(m.peer_addrs, ['100.64.0.1:8790', '100.64.0.2:8790', '157.245.158.189:8790']);
  assert.deepStrictEqual(Object.keys(m.segments), [H1, H2]);
  assert.ok(Number.isInteger(m.segments[H1]));
  assert.ok(m.segments[H1] >= 0 && m.segments[H1] < 16);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('buildManifestV2 is stable (same bytes twice)', () => {
  const dir = makeCopyDir();
  const a = buildManifestV2(dir, { nodeId: 'n', peerAddrs: ['1.2.3.4:1'] });
  const b = buildManifestV2(dir, { nodeId: 'n', peerAddrs: ['1.2.3.4:1'] });
  assert.strictEqual(JSON.stringify(a), JSON.stringify(b));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('parseManifestV2 round-trips and tolerates missing peer_addrs/node_id', () => {
  const dir = makeCopyDir();
  const built = buildManifestV2(dir, { nodeId: 'x', peerAddrs: ['9.9.9.9:9000'] });
  const parsed = parseManifestV2(JSON.stringify(built));
  assert.strictEqual(parsed.format, FORMAT_V2);
  assert.strictEqual(parsed.version, 2);
  assert.strictEqual(parsed.node_id, 'x');
  assert.deepStrictEqual(parsed.peer_addrs, ['9.9.9.9:9000']);
  assert.deepStrictEqual(parsed.segments, built.segments);

  // also accepts a plain object
  assert.deepStrictEqual(parseManifestV2(built), parsed);

  // missing peer_addrs / node_id tolerated
  const { head, count, segments } = built;
  const toler = parseManifestV2({ format: FORMAT_V2, version: 2, head, count, segments });
  assert.deepStrictEqual(toler.peer_addrs, []);
  assert.strictEqual(toler.node_id, '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('parseManifestV2 rejects bad inputs', () => {
  assert.throws(() => parseManifestV2('not json'), /invalid JSON/);
  assert.throws(() => parseManifestV2(null), /expected an object/);
  assert.throws(() => parseManifestV2({ format: 'datom-maps-copy/1', version: 2, segments: {} }), /unsupported format/);
  assert.throws(() => parseManifestV2({ format: FORMAT_V2, version: 1, segments: {} }), /unsupported version/);
  assert.throws(() => parseManifestV2({ format: FORMAT_V2, version: 2, segments: { ZZZ: 0 } }), /invalid segment hash/);
  assert.throws(() => parseManifestV2({ format: FORMAT_V2, version: 2, segments: { [H1]: -1 } }), /non-integer shard/);
});

test('v1 exports remain intact', () => {
  assert.strictEqual(FORMAT, 'datom-maps-copy/1');
  assert.strictEqual(VERSION, 1);
  assert.strictEqual(typeof buildManifest, 'function');
  assert.strictEqual(typeof parseManifest, 'function');
  assert.strictEqual(typeof segmentsMissingFrom, 'function');
  assert.strictEqual(typeof publishManifest, 'function');

  const dir = makeCopyDir();
  const m1 = buildManifest(dir, {});
  assert.strictEqual(m1.format, 'datom-maps-copy/1');
  assert.ok('generated_at' in m1);
  const p1 = parseManifest(m1);
  assert.strictEqual(p1.format, 'datom-maps-copy/1');
  assert.ok(segmentsMissingFrom(m1, dir).length === 0);
  assert.strictEqual(publishManifest(m1, () => null), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
