#!/usr/bin/env node
// dht.mjs — dao.jing.dht for datom-maps-node.
//
// dao.jing.dht is the content-addressed segment distribution layer of
// datom.world: a Kademlia-style DHT that routes *strict content addresses*
// (`blake3-<hex>`) to the bytes. It answers one question: given an address,
// where on the network are the bytes?
//
// The DHT is driven through the compiled `dao.jing` bridge (vendored at
// vendor/jing.js, the shadow-cljs `hive.jing_bridge`), which exposes:
//
//   make_dht_store(path, {ne: peers, pe: publish, de: bindHost, ee: bindPort, mb: maxMessageBytes})
//   dht_node_id(handle)   dht_ack_peers(handle)   dht_refusal(handle)
//   dht_step(handle, now) dht_announce(handle, addr)
//   materialize(handle, str) -> blake3-<hex>
//   get_value(handle, addr, nil)   close_store(handle)
//
// A datom-maps node's datom segments are already content-addressed: the
// segment file name IS the blake3 content hash. `announceSegments` registers
// every segment address with the DHT (`dht_announce`) so the DHT can route a
// reader's lookup for `blake3-<name>` to this node. `get` reads a segment's
// bytes back from the local DHT store (the node's own copy).
//
// The bridge needs Node >= 22 (it `require()`s an ESM module).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const BRIDGE = path.join(path.dirname(new URL(import.meta.url).pathname), 'vendor', 'jing.js');

let _jing = null;
let _jingErr = null;

/** Load the vendored dao.jing bridge. Returns the module or null. */
export function bridge() {
  if (_jing) return _jing;
  if (_jingErr) return null;
  try {
    _jing = require(BRIDGE);
    return _jing;
  } catch (e) {
    _jingErr = e;
    return null;
  }
}

export function bridgeError() {
  return _jingErr ? _jingErr.message : null;
}

/** Parse "host:port,host:port" (or an array) into [{host, port} …]. */
export function parsePeers(v) {
  const list = Array.isArray(v) ? v : String(v || '').split(',').map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const item of list) {
    if (item && typeof item === 'object' && item.host != null) {
      const host = String(item.host).trim();
      const port = Number(item.port);
      // Ports are UDP source ports: valid values are integers 1..65535 (0 and
      // anything out of range is rejected; an empty/whitespace host is too).
      if (host.length > 0 && Number.isInteger(port) && port >= 1 && port <= 65535) {
        out.push({ host, port });
      }
      continue;
    }
    const m = /^([^:]+):(\d+)$/.exec(String(item));
    if (m) {
      const host = m[1].trim();
      const port = Number(m[2]);
      if (host.length > 0 && Number.isInteger(port) && port >= 1 && port <= 65535) {
        out.push({ host, port });
      }
    }
  }
  return out;
}

/**
 * Open the node's dao.jing.dht store.
 * cfg: { dht_store, dht_peers, dht_publish, dht_bind_host, dht_bind_port,
 *         dht_max_message_bytes }
 * Returns { handle, node_id, ack_peers, refusal, peers, bind } or null when
 * the bridge is unavailable.
 */
export function open(cfg) {
  const jing = bridge();
  if (!jing) return null;
  try {
    const storePath = cfg.dht_store || path.join(os.homedir(), '.datom', 'dht', 'store.jing');
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    const peers = parsePeers(cfg.dht_peers);
    const publish = cfg.dht_publish !== false;
    const bindHost = cfg.dht_bind_host || '0.0.0.0';
    const bindPort = cfg.dht_bind_port != null ? Number(cfg.dht_bind_port) : 8794;
    // The store-message bound is composition data (default 64 KiB in the
    // bridge); datom segments are whole d5 files that can be megabytes, so the
    // node raises it (dht_max_message_bytes, default 16 MiB).
    const maxMessage = Number(cfg.dht_max_message_bytes) > 0 ? Number(cfg.dht_max_message_bytes) : 16 * 1024 * 1024;
    const handle = jing.make_dht_store(storePath, { ne: peers, pe: publish, de: bindHost, ee: bindPort, mb: maxMessage });
    return {
      handle,
      node_id: safe(() => jing.dht_node_id(handle)),
      ack_peers: safe(() => jing.dht_ack_peers(handle)),
      refusal: safe(() => jing.dht_refusal(handle)),
      peers,
      bind: `${bindHost}:${bindPort}`,
      publish,
      store: storePath,
    };
  } catch (e) {
    _jingErr = e instanceof Error ? e : new Error(String(e));
    return null;
  }
}

function safe(fn) {
  try { return fn(); } catch { return null; }
}

/** One DHT interpreter step (drain ticks/traffic/requests, advance work). */
export function step(handle) {
  const jing = bridge();
  if (!jing || !handle) return;
  jing.dht_step(handle, Date.now());
}

/** The content address of a segment's JSON text: blake3-<hex>. */
export function segmentAddress(jsonText) {
  const jing = bridge();
  if (!jing) return null;
  return jing.segment_key(jsonText);
}

/** The blake3 content hash of a string (hex, no prefix). */
export function contentHash(jsonText) {
  const jing = bridge();
  if (!jing) return null;
  return jing.content_hash(jsonText);
}

/** Address a segment file by its content hash (the file name is the hash). */
export function segmentAddressOfFile(file) {
  const name = path.basename(String(file)).replace(/\.json(\.gz)?$/, '');
  // The file name must be the blake3 content hash (32 bytes -> 64 lowercase
  // hex chars); anything else (a stray/non-hash file) is not a valid address.
  if (!/^[0-9a-f]{64}$/.test(name)) return null;
  return 'blake3-' + name;
}

/** Announce one address to the DHT. */
export function announce(handle, address) {
  const jing = bridge();
  if (!jing || !handle || !address) return false;
  jing.dht_announce(handle, address);
  return true;
}

/**
 * Announce segments in `segmentsDir` (only those not already in `seen`), up to
 * `budget` new ones per call (default: all). Returns the number newly
 * announced; `seen` is a Set of addresses mutated in place. Every segment that
 * is attempted — whether it announced successfully, failed a content-hash
 * check, or was too large for a DHT store message — is recorded in `seen`, so
 * it is never re-hashed/re-materialized on later scans. Oversized segments are
 * counted in `skipped` on `stats`; successful announces set `stats.announced`.
 */
export function announceSegments(handle, segmentsDir, seen = new Set(), budget = Infinity, stats = null) {
  const jing = bridge();
  if (!jing || !handle || !segmentsDir || !fs.existsSync(segmentsDir)) return 0;
  let n = 0;
  for (const f of fs.readdirSync(segmentsDir)) {
    if (!f.endsWith('.json')) continue;
    if (n >= budget) break;
    const addr = segmentAddressOfFile(f);
    if (!addr) continue;
    if (seen.has(addr)) continue;
    // verify the file's content hashes to its name, then insert it into the
    // DHT byte store (materialize) so the node can serve it and the announce
    // has bytes to replicate.
    let materialized = null;
    try {
      const text = fs.readFileSync(path.join(segmentsDir, f), 'utf8');
      const key = jing.segment_key(text);
      if (key !== addr) {
        seen.add(addr);
        continue;
      }
      materialized = jing.materialize(handle, text);
    } catch (e) {
      // a segment larger than the DHT store-message bound cannot be announced
      if (/exceeds max-message-bytes/.test(String(e && e.message))) {
        if (stats) stats.skipped = (stats.skipped || 0) + 1;
      }
      seen.add(addr);
      continue;
    }
    if (materialized !== addr) {
      seen.add(addr);
      continue;
    }
    // Record the attempt in `seen` before announcing so that even if the
    // announce itself throws the segment is not re-tried (and re-hashed) on
    // the next scan; only a successful announce counts toward `stats.announced`.
    seen.add(addr);
    try {
      jing.dht_announce(handle, addr);
      n++;
    } catch { /* announce failed: already recorded in seen, do not retry */ }
  }
  if (stats) stats.announced = n;
  return n;
}

/**
 * Read a segment's bytes from the local DHT store (null when absent or when
 * the bytes don't hash back to `address`). Content-addressed pull is only
 * trustworthy if the body we get actually hashes to the address we asked for,
 * so a hash mismatch is treated as a miss (returns null, never the bad body).
 */
export function get(handle, address) {
  const jing = bridge();
  if (!jing || !handle || !address) return null;
  try {
    const value = jing.get_value(handle, address, null);
    if (typeof value !== 'string') return null;
    // Addresses are strict `blake3-` + 64 lowercase hex; verify the returned
    // body hashes to the same content before trusting it.
    const hex = address.startsWith('blake3-') ? address.slice('blake3-'.length) : null;
    if (!hex || !/^[0-9a-f]{64}$/.test(hex)) return null;
    const digest = jing.content_hash(value);
    if (digest !== hex) return null;
    return value;
  } catch { return null; }
}

/**
 * Pull a segment by content address: step the DHT a bounded number of times so
 * announcement bytes have a chance to be replicated into the local store, then
 * read the body back and verify its content hash matches the address. Returns
 * the segment's string on success, null otherwise (never throws).
 */
export function pullSegment(handle, address) {
  const jing = bridge();
  if (!jing || !handle || !address) return null;
  const expected = String(address).startsWith('blake3-') ? String(address).slice('blake3-'.length) : null;
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) return null;
  // Step a bounded number of times (drain UDP traffic / advance work) so a
  // peer's announce has a chance to land bytes in our local store.
  for (let i = 0; i < 40; i++) step(handle);
  const body = get(handle, address);
  if (body == null) return null;
  const hash = contentHash(body);
  if (hash !== expected) return null;
  return body;
}

/**
 * Materialize a segment's JSON text into the local store (bytes + content
 * address) and announce it to the DHT. Returns the blake3-<hex> address on
 * success, null on bridge error.
 */
export function serveSegment(handle, jsonText) {
  const jing = bridge();
  if (!jing || !handle || typeof jsonText !== 'string') return null;
  let addr = null;
  try {
    addr = jing.materialize(handle, jsonText);
  } catch {
    return null;
  }
  if (typeof addr !== 'string' || !/^blake3-[0-9a-f]{64}$/.test(addr)) return null;
  announce(handle, addr);
  return addr;
}

/**
 * Advertise the stable (timestamp-free) copy manifest over the DHT so peers
 * can discover each other. This is the DHT's only role in v1.0: a rendezvous
 * board for the manifest's content address — actual byte movement happens over
 * the new peer transport, not here.
 *
 * `manifestJson` is the manifest's JSON text (already timestamp-free). It is
 * materialized into the local store and announced, so another node resolving
 * the returned `blake3-<hex>` root can find this node. Returns the root address
 * on success, or null (never throws) when the bridge is unavailable (Node 18),
 * the manifest is missing, or materialize/announce fails.
 */
export function advertiseManifest(cfg, manifestJson) {
  if (!bridge()) return null;
  if (typeof manifestJson !== 'string' || !manifestJson) return null;
  const store = open(cfg);
  if (!store) return null;
  try {
    return serveSegment(store.handle, manifestJson);
  } finally {
    safe(() => close(store.handle));
  }
}

/**
 * Best-effort list of content addresses the local store holds.
 *
 * LIMITATION: the dao.jing bridge exposes no enumeration of stored/announced
 * addresses (store contents are keyed by content hash with no `.keys()` /
 * `list` call), so a faithful enumeration is not possible from the bridge
 * alone. We return [] rather than a fabricated list; callers that need the set
 * should track the addresses they announced (or scan *.json segment files by
 * name, which ARE their content hashes).
 */
export function listLocalAddresses(handle) {
  // Read-mostly guard: the handle is accepted for signature compatibility and
  // future-proofing, but the bridge has no list primitive to consult.
  void handle;
  return [];
}

/** Live DHT status: node id, ack peers, bind refusal, announced count. */
export function status(handle, announced = 0) {
  const jing = bridge();
  if (!jing || !handle) return null;
  return {
    node_id: safe(() => jing.dht_node_id(handle)),
    ack_peers: safe(() => jing.dht_ack_peers(handle)),
    refusal: safe(() => jing.dht_refusal(handle)),
    announced,
  };
}

/** Close the DHT store and its socket. */
export function close(handle) {
  const jing = bridge();
  if (!jing || !handle) return;
  safe(() => jing.close_store(handle));
}
