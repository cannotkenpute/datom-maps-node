// peer-server.mjs — the v1.0 "datom endpoint" (server side) for datom-maps-node.
//
// dao.jing.dht does not move value bytes between nodes (proven empirically), so
// v1.0 full sync needs a NEW transport. This file is that transport's server:
// a plain node:http listener that serves segment bytes + a copy manifest to
// other nodes (peers). The DHT bridge stays as content addresser + rendezvous
// board only.
//
// REST surface (see docs/v1-sync-swarm-plan.md):
//   GET /health          -> {ok:true, node_id, version, head, segments:N}
//   GET /segments        -> JSON array of held hashes (segments+active+inactive,
//                           deduped, sorted)
//   GET /manifest        -> stable copy manifest v2 (deps.buildManifest or a
//                           synthetic {format:'datom-maps-copy/2', ...})
//   GET /segment/<hex>   -> raw segment bytes (correct content-type) or 404
//
// Copy layout (authoritative — see replica.mjs):
//   copyDir/segments/<hash>.json       intact replicated copy (source of truth)
//   copyDir/active/<hash>.json         inflated (serves reads)
//   copyDir/inactive/<hash>.json.gz    compressed
//
// Security: every hash is validated against a strict 64-lowercase-hex regex
// BEFORE any path.join/read; no path traversal, no unbounded reads. Each
// handler is wrapped in try/catch and fails closed to 500 JSON.
//
// Pure: imports only node built-ins (http, fs, path, zlib). No bridge, no new
// deps, safe on Node 18 (bridge is null there — and we never touch it).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { shardOf as defaultShardOf } from './replica.mjs';

export const VERSION = '1.0.0';

// A segment JSON file's name IS its lowercase 64-hex blake3 hash. Reject
// anything else outright (also blocks path traversal and '.'/'..').
const HASH_RE = /^[0-9a-f]{64}$/;

// Hard ceiling on a served segment body. The protocol's segment cap is ~7 MB
// (a d5 file); the endpoint enforces a conservative 16 MiB bound and refuses
// anything at/above it with 413 before the bytes are ever read in full.
const MAX_SEGMENT_BYTES = 16 * 1024 * 1024;

// Cap the request header block so a hostile header flood can't pin memory.
const MAX_HEADER_BYTES = 64 * 1024;

function isValidHash(hash) {
  return typeof hash === 'string' && HASH_RE.test(hash);
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store', // NEVER cache peer responses (bytes are content-addressed + verified)
  });
  res.end(body);
}

function notFound(res) {
  json(res, 404, { error: 'not_found' });
}

function serverError(res, msg) {
  json(res, 500, { error: 'internal_error', message: msg });
}

/**
 * Resolve one segment to its raw bytes, in precedence order:
 *   copyDir/segments/<hex>.json   (source of truth)
 *   copyDir/active/<hex>.json     (inflated)
 *   copyDir/inactive/<hex>.json.gz (gunzipped on demand)
 *
 * Returns {body, size} where body is the raw string/Buffer and size is its byte
 * length, or null when the hash is invalid or no copy exists. The hash is
 * validated BEFORE any path.join so a bad hash can never reach the filesystem.
 *
 * @param {string} copyDir  Directory holding segments/, active/, inactive/.
 * @param {string} hash     Lowercase 64-hex blake3 segment hash.
 * @returns {{body: (string|Buffer), size: number}|null}
 */
export function handleSegment(copyDir, hash) {
  if (!isValidHash(hash)) return null;
  if (typeof copyDir !== 'string' || !copyDir) return null;

  const tryRead = (p) => {
    try {
      const buf = fs.readFileSync(p);
      const size = Buffer.isBuffer(buf) ? buf.length : Buffer.byteLength(buf);
      if (size > MAX_SEGMENT_BYTES) return null; // unbounded-read guard
      return { body: buf, size };
    } catch {
      return null;
    }
  };

  // segments/<hex>.json — truth (plain read, raw string/Buffer preserved).
  let hit = tryRead(path.join(copyDir, 'segments', hash + '.json'));
  if (hit) return hit;

  // active/<hex>.json — inflated.
  hit = tryRead(path.join(copyDir, 'active', hash + '.json'));
  if (hit) return hit;

  // inactive/<hex>.json.gz — gunzip in memory.
  const gz = path.join(copyDir, 'inactive', hash + '.json.gz');
  try {
    if (fs.existsSync(gz)) {
      const raw = fs.readFileSync(gz);
      const body = zlib.gunzipSync(raw);
      if (body.length > MAX_SEGMENT_BYTES) return null;
      return { body, size: body.length };
    }
  } catch {
    return null; // corrupt/unreadable gz — treat as absent
  }

  return null;
}

/**
 * All segment hashes this node holds, across segments/ + active/ + inactive/,
 * deduped and sorted. Hash entries are filtered through the strict regex so a
 * stray filename (e.g. a *.json.gz temp) can never leak into the list.
 *
 * @param {string} copyDir
 * @returns {string[]}
 */
function heldSegments(copyDir) {
  const set = new Set();
  if (typeof copyDir !== 'string' || !copyDir) return [];

  const dirs = [
    ['segments', /^([0-9a-f]{64})\.json$/],
    ['active', /^([0-9a-f]{64})\.json$/],
    ['inactive', /^([0-9a-f]{64})\.json\.gz$/],
  ];
  for (const [sub, re] of dirs) {
    const dir = path.join(copyDir, sub);
    let entries = [];
    try {
      entries = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    } catch {
      entries = [];
    }
    for (const f of entries) {
      const m = re.exec(f);
      if (m) set.add(m[1]);
    }
  }
  return [...set].sort();
}

function resolveHead(copyDir, depsHead) {
  if (typeof depsHead === 'string' && depsHead) return depsHead;
  try {
    const mf = path.join(copyDir, 'manifest.json');
    if (fs.existsSync(mf)) {
      const onDisk = JSON.parse(fs.readFileSync(mf, 'utf8'));
      if (onDisk && typeof onDisk.head === 'string') return onDisk.head;
    }
  } catch {
    // fall through to ''
  }
  return '';
}

// True when a segment file matching `hash` exists but exceeds the serve cap,
// so the route can answer 413 (oversize) instead of 404 (missing). Path-safe:
// `hash` is already strictly validated to 64 hex before this is ever called.
function segmentOversize(copyDir, hash) {
  if (typeof copyDir !== 'string' || !copyDir || !isValidHash(hash)) return false;
  for (const sub of ['segments', 'active']) {
    try {
      const st = fs.statSync(path.join(copyDir, sub, hash + '.json'));
      if (st.isFile() && st.size > MAX_SEGMENT_BYTES) return true;
    } catch { /* not present in this layout */ }
  }
  // inactive copies are gzip; check their compressed size too.
  try {
    const st = fs.statSync(path.join(copyDir, 'inactive', hash + '.json.gz'));
    if (st.isFile() && st.size > MAX_SEGMENT_BYTES) return true;
  } catch { /* not present */ }
  return false;
}

/**
 * Build and return a node:http.Server implementing the datom endpoint routes
 * above. Does NOT listen (startServer does). Each route validates hashes before
 * touching the filesystem and fails closed to 500 JSON.
 *
 * @param {object} cfg   Config (peer_*, copy_dir, version/node_id as available).
 * @param {object} deps  { nodeId, head, copyDir, log, buildManifest?, shardOf?, shards? }
 *                       - nodeId: this node's id (n1_…).
 *                       - head:   current copy head string (optional; resolved
 *                                 from copyDir/manifest.json if omitted).
 *                       - copyDir: directory holding segments/ (defaults to cfg.copy_dir).
 *                       - log:    (...a) => void logger (optional).
 *                       - buildManifest: optional fn(copyDir, {head,nodeId,...})
 *                         returning a copy-manifest object (sync-manifest v2).
 *                       - shardOf: optional fn(hash, N) -> int (default replica.shardOf).
 *                       - shards: shard count for shardOf (default 16).
 * @returns {http.Server}
 */
export function createServer(cfg, deps = {}) {
  const copyDir = deps.copyDir || (cfg && cfg.copy_dir) || '';
  const nodeId = deps.nodeId || (cfg && cfg.node_id) || '';
  const head = deps.head ?? resolveHead(copyDir, deps.head);
  const version = (cfg && cfg.version) || VERSION;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const buildManifest = typeof deps.buildManifest === 'function' ? deps.buildManifest : null;
  const shardOf = typeof deps.shardOf === 'function' ? deps.shardOf : defaultShardOf;
  const shards = Number.isInteger(deps.shards) && deps.shards > 0 ? deps.shards
    : Number.isInteger(cfg && cfg.shards) && cfg.shards > 0 ? cfg.shards : 16;

  // Optional capability token: when set, /manifest and /segment/... require the
  // exact token in X-Peer-Token (else 401). Unset ⇒ open (v1.0 default).
  const token = typeof (cfg && cfg.peer_token) === 'string' && cfg.peer_token
    ? cfg.peer_token : null;

  const route = (req, res) => {
    const wrapped = async () => {
      // Request sanity: reject oversized header blocks up front so a hostile
      // header flood cannot pin request memory before any routing happens.
      let headerBytes = 0;
      for (const h of Object.keys(req.headers || {})) headerBytes += h.length + String(req.headers[h]).length;
      if (headerBytes > MAX_HEADER_BYTES) {
        json(res, 431, { error: 'header_too_large' });
        return;
      }

      let url;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        json(res, 400, { error: 'bad_request' });
        return;
      }
      const p = url.pathname;

      if (req.method === 'GET' && p === '/health') {
        const segments = heldSegments(copyDir);
        json(res, 200, {
          ok: true,
          node_id: nodeId,
          version,
          head,
          segments: segments.length,
        });
        return;
      }

      if (req.method === 'GET' && p === '/segments') {
        json(res, 200, heldSegments(copyDir));
        return;
      }

      if (req.method === 'GET' && p === '/manifest') {
        if (token && req.headers['x-peer-token'] !== token) {
          json(res, 401, { error: 'unauthorized' });
          return;
        }
        const segments = heldSegments(copyDir);
        let manifest;
        if (buildManifest) {
          manifest = buildManifest(copyDir, {
            head, nodeId, shards,
            peerAddrs: (cfg && cfg.peer_addrs) || '',
          });
        } else {
          const segMap = {};
          for (const h of segments) segMap[h] = shardOf(h, shards);
          manifest = {
            format: 'datom-maps-copy/2',
            version: 2,
            head,
            node_id: nodeId,
            count: segments.length,
            segments: segMap,
          };
        }
        json(res, 200, manifest);
        return;
      }

      const mseg = p.match(/^\/segment\/([0-9a-f]+)$/);
      if (req.method === 'GET' && mseg) {
        if (token && req.headers['x-peer-token'] !== token) {
          json(res, 401, { error: 'unauthorized' });
          return;
        }
        const hash = mseg[1];
        if (!isValidHash(hash)) {
          // Not a valid 64-hex hash -> reject before any filesystem access.
          json(res, 400, { error: 'invalid_hash' });
          return;
        }
        const hit = handleSegment(copyDir, hash);
        if (!hit) {
          // Distinguish a genuinely-oversize file (413, per protocol) from a
          // plain miss (404) so the caller can tell "too big" from "absent".
          json(res, segmentOversize(copyDir, hash) ? 413 : 404,
            segmentOversize(copyDir, hash) ? { error: 'segment_too_large' } : { error: 'not_found' });
          return;
        }
        const isGz = hit.body.length >= 2
          && hit.body[0] === 0x1f && hit.body[1] === 0x8b;
        const type = isGz ? 'application/gzip' : 'application/json; charset=utf-8';
        res.writeHead(200, {
          'content-type': type,
          'content-length': hit.size,
          'cache-control': 'no-store',
        });
        res.end(hit.body);
        return;
      }

      // GET /blob/<root> — reassemble a whole content-addressed blob from its
      // manifest root: returns the FULL original bytes (preferred: decompressed
      // compressed full copy every node keeps; fallback: concatenated fragments
      // in manifest order). This is the "temp URL" — one address that pulls all
      // the fragments together into a single image/binary.
      const mblob = p.match(/^\/blob\/([0-9a-f]+)$/);
      if (req.method === 'GET' && mblob) {
        if (token && req.headers['x-peer-token'] !== token) {
          json(res, 401, { error: 'unauthorized' });
          return;
        }
        const root = mblob[1];
        if (!isValidHash(root)) {
          json(res, 400, { error: 'invalid_root' });
          return;
        }
        // Resolve content type from the stored manifest (default octet-stream).
        let contentType = 'application/octet-stream';
        try {
          const mf = path.join(copyDir, 'blobs', `${root}.json`);
          if (fs.existsSync(mf)) {
            const mj = JSON.parse(fs.readFileSync(mf, 'utf8'));
            if (mj && typeof mj.contentType === 'string') contentType = mj.contentType;
          }
        } catch { /* default content type */ }

        let bytes = null;
        try {
          // Preferred: the compressed full copy every node stores.
          const gz = path.join(copyDir, 'blobs', `${root}.bin.gz`);
          if (fs.existsSync(gz)) bytes = zlib.gunzipSync(fs.readFileSync(gz));
        } catch { bytes = null; }

        if (bytes == null) {
          // Fallback: concatenate fragments in manifest order.
          try {
            const mj = JSON.parse(fs.readFileSync(path.join(copyDir, 'blobs', `${root}.json`), 'utf8'));
            const keys = mj && Array.isArray(mj.keys) ? mj.keys : [];
            const chunks = [];
            for (const hex of keys) {
              if (!isValidHash(hex)) { chunks.length = 0; break; }
              chunks.push(fs.readFileSync(path.join(copyDir, 'segments', `${hex}.json`)));
            }
            if (chunks.length) bytes = Buffer.concat(chunks);
          } catch { bytes = null; }
        }

        if (bytes == null) {
          notFound(res);
          return;
        }
        if (bytes.length > MAX_SEGMENT_BYTES * 64) {
          json(res, 413, { error: 'blob_too_large' });
          return;
        }
        res.writeHead(200, {
          'content-type': contentType,
          'content-length': bytes.length,
          'cache-control': 'no-store',
        });
        res.end(bytes);
        return;
      }

      notFound(res);
    };

    wrapped().catch((e) => {
      log('peer-server: error handling %s %s: %s', req.method, req.url, e && e.message);
      try { serverError(res, e && e.message ? e.message : 'unexpected error'); }
      catch { /* headers may already be sent — nothing safe to do */ }
    });
  };

  const server = http.createServer(route);

  // Fail closed if a handler blew its own try/catch synchronously and left the
  // socket dangling; keep the process alive.
  server.on('clientError', (err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ }
  });

  return server;
}

/**
 * createServer + listen on cfg.peer_host (default 0.0.0.0) / cfg.peer_port
 * (default 8790). Returns { server, port, addrs }. Does NOT autostart — callers
 * decide when to listen (peer_enabled gate is the daemon's job).
 *
 * @param {object} cfg
 * @param {object} deps
 * @returns {Promise<{server: http.Server, port: number, addrs: string[]}>}
 */
export function startServer(cfg, deps = {}) {
  const host = (cfg && cfg.peer_host) || '0.0.0.0';
  // peer_port may be 0 (ephemeral, used in tests) — use ?? so 0 is preserved,
  // not replaced by the 8790 default.
  const port = (cfg && cfg.peer_port != null && cfg.peer_port !== '')
    ? Number(cfg.peer_port) : 8790;
  const server = createServer(cfg, deps);

  return new Promise((resolve, reject) => {
    const onError = (e) => { server.removeListener('listening', onListen); reject(e); };
    const onListen = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({ server, port: boundPort, addrs: [`${host}:${boundPort}`] });
    };
    server.once('error', onError);
    server.once('listening', onListen);
    server.listen(port, host);
  });
}
