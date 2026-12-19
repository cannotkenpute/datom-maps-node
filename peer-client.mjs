// peer-client.mjs — HTTP client for the datom-maps-node P2P sync transport.
//
// A peer node runs an HTTP "datom endpoint" (peer-server.mjs) that serves the
// copy manifest, segment bytes, and liveness. This module is the outbound half:
// pure, async, dependency-light fetch functions a gossip driver (gossip.mjs)
// calls to pull a peer's manifest and any segment hashes it is missing.
//
// Design constraints (see docs/v1-sync-swarm-plan.md):
//   - Zero runtime deps: node:http only (global fetch is *not* assumed, so we
//     fall back cleanly across Node 18 → 20+; AbortSignal.timeout is used where
//     available and guarded.)
//   - Never throw: every network call resolves to a value or null so callers can
//     iterate peers without try/catch spray.
//   - Timeouts: health 5s, segment 8s (a segment is up to ~7MB).
//   - peerAddrs order: tailnet (100.64/10) first, then other private (RFC1918 +
//     loopback), then public — so a peer tries nearest/cheapest route first.
//
// Pure: imports only node built-ins, no bridge, no sockets on import.

import http from 'node:http';

// ---------------------------------------------------------------------------
// Address parsing / ordering
// ---------------------------------------------------------------------------

const ADDR_RE = /^([^:]+):(\d{1,5})$/;

// Hard ceiling on a peer response body (a segment is ~7 MB). Responses at or
// above this are treated as hostile and rejected (see fetchSegment).
const MAX_BODY_BYTES = 16 * 1024 * 1024;

// Manifest v2 format/version (matches sync-manifest.mjs FORMAT_V2 / VERSION_V2).
const MANIFEST_FORMAT = 'datom-maps-copy/2';
const MANIFEST_VERSION = 2;

// Tailnet: 100.64.0.0/10 (Tailscale CGNAT range). Private RFC1918 + loopback.
function isTailnet(host) {
  const a = parseIpv4(host);
  if (!a) return false;
  return a[0] === 100 && a[1] >= 64 && a[1] <= 127;
}

function isPrivate(host) {
  const a = parseIpv4(host);
  if (!a) return false;
  // 10.0.0.0/8
  if (a[0] === 10) return true;
  // 172.16.0.0/12
  if (a[0] === 172 && a[1] >= 16 && a[1] <= 31) return true;
  // 192.168.0.0/16
  if (a[0] === 192 && a[1] === 168) return true;
  // 127.0.0.0/8
  if (a[0] === 127) return true;
  // 100.64/10 counted separately (tailnet) but is also non-public
  if (isTailnet(host)) return true;
  return false;
}

// Returns [a,b,c,d] for a valid dotted-quad IPv4, else null. Hostnames resolve
// as "not directly classifiable" (public unless known-private), which keeps the
// ordering safe: hostnames sort into the public bucket.
function parseIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

// Rank an address for ordering: 0 = tailnet, 1 = other private, 2 = public.
function addrRank(addr) {
  const m = ADDR_RE.exec(addr);
  if (!m) return 3; // junk — sort last so we can drop after
  const host = m[1];
  if (isTailnet(host)) return 0;
  if (isPrivate(host)) return 1;
  return 2;
}

function validHost(host) {
  if (!host) return false;
  // Reject anything that isn't a plain hostname or dotted-quad IPv4, and
  // bracketed IPv6. Only allow unreserved chars + '.' + ':' + '-' to stay safe
  // from URL-injection/SSRF-ish junk (e.g. "foo/path" or "foo?x=1").
  if (host.startsWith('[')) {
    // [v6]:port form — the port regex already splits before ']' handling below
    return false;
  }
  return /^[A-Za-z0-9._:-]+$/.test(host);
}

/**
 * Parse a "host:port" string into a canonical `${host}:${port}` dialable address,
 * or null when malformed. Accepts hostnames, dotted-quad IPv4, and bracketed
 * IPv6 (`[::1]:8790`). Port must be 1..65535.
 *
 * @param {string} raw
 * @returns {string|null}
 */
export function parseAddr(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;

  let host;
  let portStr;

  if (s.startsWith('[')) {
    // Bracketed IPv6: [addr]:port (also allow [addr] without port -> null)
    const close = s.indexOf(']');
    if (close < 1) return null;
    host = s.slice(1, close);
    if (s[close + 1] !== ':') return null;
    portStr = s.slice(close + 2);
    if (!/^[0-9A-Fa-f:.]+$/.test(host)) return null;
  } else {
    const m = ADDR_RE.exec(s);
    if (!m) return null;
    host = m[1];
    portStr = m[2];
    if (!validHost(host)) return null;
  }

  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  return `${host}:${port}`;
}

/**
 * Ordered list of dialable peer addresses from `cfg.peer_addrs` (an array of
 * "host:port" strings). Tailnet/private first, then public. Malformed entries
 * are dropped. Returns [] when none are configured or all are junk.
 *
 * @param {{peer_addrs?: string[]}} cfg
 * @returns {string[]}
 */
export function peerAddrs(cfg) {
  // Accept both an array of "host:port" strings AND a single comma-separated
  // string (the `configure --peer-addrs` flag stores a string). Normalize to an
  // array before parsing/ordering.
  let raw = [];
  if (cfg && cfg.peer_addrs != null) {
    if (Array.isArray(cfg.peer_addrs)) raw = cfg.peer_addrs;
    else if (typeof cfg.peer_addrs === 'string') raw = cfg.peer_addrs.split(',').map((s) => s.trim()).filter(Boolean);
  }
  const seen = new Set();
  const out = [];
  for (const r of raw) {
    const a = parseAddr(r);
    if (!a || seen.has(a)) continue;
    seen.add(a);
    out.push(a);
  }
  // Stable sort by rank (tailnet 0 → private 1 → public 2), preserving the
  // configured order within each bucket.
  out.sort((x, y) => addrRank(x) - addrRank(y));
  return out;
}

// ---------------------------------------------------------------------------
// HTTP fetch helpers (pure, never throw)
// ---------------------------------------------------------------------------

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  // Fallback for environments without AbortSignal.timeout: a manual abort.
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  if (t && typeof t.unref === 'function') t.unref();
  return ctrl.signal;
}

/**
 * Minimal GET over node:http. Resolves to {status, text} on any HTTP response,
 * or null on any error (bad host, connection refused, timeout, etc.). Never
 * throws. Body is collected as UTF-8 text.
 *
 * @param {string} path  Absolute path on the peer ("/health", "/segment/<hash>").
 * @param {number} timeoutMs
 * @returns {Promise<{status: number, text: string}|null>}
 */
function httpGet(path, timeoutMs, headers = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };

    let url;
    try {
      url = new URL(path, 'http://placeholder/');
    } catch {
      return done(null);
    }
    const opts = {
      host: url.hostname,
      port: url.port ? Number(url.port) : 80,
      path: url.pathname + url.search,
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      signal: timeoutSignal(timeoutMs),
    };

    const req = http.request(opts, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        // Size cap: a segment is ~7MB max; hard-ceiling at 16 MiB and stop
        // accumulating (but still drain) so a runaway body can't pin memory.
        if (total <= MAX_BODY_BYTES) chunks.push(c);
        total += c.length;
      });
      res.on('end', () => done({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), oversize: total > MAX_BODY_BYTES }));
      res.on('error', () => done(null));
    });
    req.on('error', () => done(null));
    req.on('timeout', () => {
      req.destroy();
      done(null);
    });
    req.end();
  });
}

// The client keeps API endpoints pure: a caller passes an already-validated
// "host:port" addr (from peerAddrs/parseAddr). Assembly duplicates the split so
// we never re-parse user input incorrectly at the fetch boundary.
function partsOf(addr) {
  // addr is assumed canonical "host:port" (or "[v6]:port"), but guard anyway.
  if (addr.startsWith('[')) {
    const close = addr.indexOf(']');
    if (close < 1 || addr[close + 1] !== ':') return null;
    const host = addr.slice(1, close);
    const port = addr.slice(close + 2);
    return { host, port };
  }
  const m = ADDR_RE.exec(addr);
  if (!m) return null;
  return { host: m[1], port: m[2] };
}

/** Absolute http URL for an endpoint given a "host:port" (null if malformed). */
function urlFor(addr, path) {
  const p = partsOf(addr);
  if (!p) return null;
  const { host, port } = p;
  const hostPort = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  return `http://${hostPort}${path}`;
}

// Capability-token header for a request, or {} when no token is configured.
// Passed-through cfg.peer_token (or an explicit opts.token / opts.peer_token)
// is sent as X-Peer-Token so a peer that requires a capability authenticates
// this client; unset ⇒ no header (open endpoint, v1.0 default).
function tokenHeaders(opts) {
  const token = (opts && typeof opts.token === 'string' && opts.token)
    || (opts && typeof opts.peer_token === 'string' && opts.peer_token)
    || null;
  return token ? { 'X-Peer-Token': token } : {};
}

/**
 * GET http://<addr>/health, 5s timeout. Resolves to the parsed JSON body or
 * null (never throws) on any error, non-2xx, or non-JSON. Health is public
 * (no token per protocol §3.1).
 *
 * @param {string} addr  canonical "host:port" (as produced by peerAddrs).
 * @returns {Promise<object|null>}
 */
export async function fetchHealth(addr) {
  if (typeof addr !== 'string' || !addr) return null;
  const u = urlFor(addr, '/health');
  if (!u) return null;
  const res = await httpGet(u, 5000);
  return parseOkJson(res);
}

/**
 * GET http://<addr>/manifest, resolve to the manifest object or null. Validates
 * the body is JSON with the v2 format/version and a `segments` map whose keys
 * are all 64-hex content hashes before returning (per the copy manifest
 * contract) — a malformed/malicious manifest is rejected outright. Never
 * throws.
 *
 * @param {string} addr
 * @param {{token?: string}} [opts]  carry cfg.peer_token (sent as X-Peer-Token).
 * @returns {Promise<object|null>}
 */
export async function fetchManifest(addr, opts = {}) {
  if (typeof addr !== 'string' || !addr) return null;
  const u = urlFor(addr, '/manifest');
  if (!u) return null;
  const res = await httpGet(u, 5000, tokenHeaders(opts));
  const obj = parseOkJson(res);
  if (!obj) return null;
  // Strict shape validation: format/version must match copy-manifest/2, and
  // `segments` must be a hash->int object (reject anything else before use).
  if (obj.format !== MANIFEST_FORMAT || obj.version !== MANIFEST_VERSION) return null;
  if (!obj.segments || typeof obj.segments !== 'object' || Array.isArray(obj.segments)) {
    return null;
  }
  for (const hash of Object.keys(obj.segments)) {
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    const n = Number(obj.segments[hash]);
    if (!Number.isInteger(n) || n < 0) return null;
  }
  return obj;
}

/**
 * GET http://<addr>/segment/<hash>, 8s timeout. Resolves to {text, size} of the
 * segment body, or null (never throws) on any error / non-2xx / oversize. The
 * hash is injected as a path segment (encoded) so no path traversal is
 * possible; the response is hard-capped at 16 MiB and any larger body is
 * rejected (treated as hostile) before the caller ever sees it.
 *
 * @param {string} addr
 * @param {string} hash  segment content hash (hex).
 * @param {{token?: string}} [opts]  carry cfg.peer_token (sent as X-Peer-Token).
 * @returns {Promise<{text: string, size: number}|null>}
 */
export async function fetchSegment(addr, hash, opts = {}) {
  if (typeof addr !== 'string' || !addr || !hash) return null;
  // The hash must itself be a valid 64-hex content hash before it is even
  // encoded into the URL (a stray/non-hash value is rejected up front).
  if (!/^[0-9a-f]{64}$/.test(String(hash))) return null;
  const safeHash = encodeURIComponent(hash);
  const u = urlFor(addr, `/segment/${safeHash}`);
  if (!u) return null;
  const res = await httpGet(u, 8000, tokenHeaders(opts));
  if (!res || res.status < 200 || res.status >= 300) return null;
  if (res.oversize) return null; // >16 MiB — reject as hostile, never hand back
  const size = Buffer.byteLength(res.text, 'utf8');
  if (size > MAX_BODY_BYTES) return null; // belt-and-suspenders size sanity
  return { text: res.text, size };
}

// Shared 2xx + JSON parse guard.
function parseOkJson(res) {
  if (!res || res.status < 200 || res.status >= 300) return null;
  try {
    const obj = JSON.parse(res.text);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

export const _internal = { parseAddr, httpGet, validHost, isTailnet, isPrivate };
