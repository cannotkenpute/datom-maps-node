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
    if (item && typeof item === 'object' && item.host) {
      const port = Number(item.port);
      if (Number.isInteger(port) && port >= 0 && port <= 65535 && String(item.host).length > 0) {
        out.push({ host: String(item.host), port });
      }
      continue;
    }
    const m = /^([^:]+):(\d+)$/.exec(String(item));
    if (m) {
      const port = Number(m[2]);
      if (Number.isInteger(port) && port >= 0 && port <= 65535 && m[1].length > 0) {
        out.push({ host: m[1], port });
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
 * announced; `seen` is a Set of addresses mutated in place. A segment too
 * large for a DHT store message is skipped (added to `seen` as skipped and
 * counted in `skipped` on the returned info if requested via `stats`).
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
    try {
      jing.dht_announce(handle, addr);
      seen.add(addr);
      n++;
    } catch { /* ignore a single bad announce */ }
  }
  if (stats) stats.announced = n;
  return n;
}

/** Read a segment's bytes from the local DHT store (null when absent). */
export function get(handle, address) {
  const jing = bridge();
  if (!jing || !handle || !address) return null;
  try { return jing.get_value(handle, address, null); } catch { return null; }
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
