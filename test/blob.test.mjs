import test from 'node:test';
import assert from 'node:assert/strict';
import { makeJunk, chunkBlob, blake3Hex } from '../blob.mjs';

test('makeJunk is deterministic', () => {
  const a = makeJunk(1024 * 1024);
  const b = makeJunk(1024 * 1024);
  assert.ok(a.equals(b), 'same size → byte-identical');
  assert.equal(a.length, 1024 * 1024);
});

test('chunkBlob yields 64 fragments for 1MiB', async () => {
  const buf = makeJunk(1024 * 1024);
  const { fragments, root, manifest } = await chunkBlob(buf);
  assert.equal(fragments.length, Math.ceil((1024 * 1024) / 16384)); // 64
  assert.equal(fragments.length, 64);
  for (const f of fragments) {
    assert.match(f.key, /^blake3-[0-9a-f]{64}$/, 'key is 64-hex');
  }
  assert.equal(manifest.datoms.length, 64);
  assert.match(root, /^[0-9a-f]{64}$/);
  assert.equal(manifest.head, 'blake3-' + root);
  assert.equal(manifest.count, 64);
});

test('blake3Hex is deterministic', () => {
  const buf = makeJunk(4096);
  assert.equal(blake3Hex(buf), blake3Hex(buf));
  assert.match(blake3Hex(buf), /^[0-9a-f]{64}$/);
});

test('chunkBlob is fully deterministic', async () => {
  const buf = makeJunk(1024 * 1024);
  const r1 = await chunkBlob(buf);
  const r2 = await chunkBlob(buf);
  assert.equal(r1.root, r2.root);
  assert.deepEqual(r1.fragments.map((f) => f.key), r2.fragments.map((f) => f.key));
  assert.deepEqual(r1.manifest, r2.manifest);
});
