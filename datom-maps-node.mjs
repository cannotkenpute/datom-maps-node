#!/usr/bin/env node
// ╔══════════════════════════════════════════════════════════════════╗
// ║  datom-maps-node — an outbound-only node for the datom.maps       ║
// ║  network. No ports, no build step. Run it in any Linux terminal.  ║
// ╚══════════════════════════════════════════════════════════════════╝
//
//   ./datom-maps-node            # interactive menu (start/stop/…)
//   ./datom-maps                 # configuration UI (symlink to this file)
//   ./datom-maps-node start|stop|restart|ping|datoms|status
//
// On first start the node generates an ed25519 key, derives its static id
// (n1_ + base32(sha256(pubkey))[0:10]), sends a hello to the hub — sol
// authenticates it automatically and it appears on https://map.datom.world/nodes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import readline from 'node:readline';
import * as replica from './replica.mjs';

// dao.jing.dht lives in dht.mjs (plus vendor/). It is loaded dynamically so a
// node that only fetched the main script (an in-place self-update from an
// older version) still runs: DHT is simply unavailable until the bundle is
// pulled from the hub (`syncBundle`, and /api/version/bundle).
let dht = null;
try { dht = await import('./dht.mjs'); } catch { /* bundle not present yet */ }

// The first-run wizard. Like dht.mjs it is optional: an old install that only
// has the main script still runs (onboarding simply falls back to configure).
let onboarding = null;
try { onboarding = await import('./onboarding.mjs'); } catch { /* bundle not present yet */ }

const HOME = process.env.DATOM_NODE_HOME || path.join(os.homedir(), '.datom');
const CONFIG_FILE = path.join(HOME, 'config.json');
const STATE_FILE = path.join(HOME, 'node.json');
const KEY_FILE = path.join(HOME, 'node.key');
const PID_FILE = path.join(HOME, 'node.pid');
const LOG_FILE = path.join(HOME, 'node.log');
const VERSION = '1.0.6';
// Resolve the symlink: `install.sh` points ~/.local/bin/datom-maps-node at this
// file, and everything beside the script (dht.mjs, onboarding.mjs, replica.mjs,
// datom-sync.mjs, vendor/) lives in the real directory, not in ~/.local/bin.
const SELF = (() => { try { return fs.realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })();

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ART = `
 ██████╗  █████╗ ████████╗ ██████╗ ███╗   ███╗   ███╗   ███╗ █████╗ ██████╗ ███████╗
 ██╔══██╗██╔══██╗╚══██╔══╝██╔═══██╗████╗ ████║   ████╗ ████║██╔══██╗██╔══██╗██╔════╝
 ██║  ██║███████║   ██║   ██║   ██║██╔████╔██║   ██╔████╔██║███████║██████╔╝███████╗
 ██║  ██║██╔══██║   ██║   ██║   ██║██║╚██╔╝██║   ██║╚██╔╝██║██╔══██║██╔═══╝ ╚════██║
 ██████╔╝██║  ██║   ██║   ╚██████╔╝██║ ╚═╝ ██║   ██║ ╚═╝ ██║██║  ██║██║     ███████║
 ╚═════╝ ╚═╝  ╚═╝   ╚═╝    ╚═════╝ ╚═╝     ╚═╝   ╚═╝     ╚═╝╚═╝  ╚═╝╚═╝     ╚══════╝
                         ███╗   ██╗ ██████╗ ██████╗ ███████╗
                         ████╗  ██║██╔═══██╗██╔══██╗██╔════╝
                         ██╔██╗ ██║██║   ██║██║  ██║█████╗
                         ██║╚██╗██║██║   ██║██║  ██║██╔══╝
                         ██║ ╚████║╚██████╔╝██████╔╝███████╗
                         ╚═╝  ╚═══╝ ╚═════╝ ╚═════╝ ╚══════╝  v${VERSION}`;

const replicaStats = (dir) => replica.replicaStats(dir);

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', magenta: '\x1b[35m', gray: '\x1b[90m',
};

// ────────────────────────────────────────────────────────────────────────
// config + state

function ensureHome() { fs.mkdirSync(HOME, { recursive: true }); }

function defaultConfig() {
  return {
    hub: 'https://map.datom.world',
    label: os.hostname(),
    copy_dir: '',
    onboarded: false,
    heartbeat_ms: 20000,
    offer_chunk: 3000,
    shards: 16,
    // storage cap for this node's replica (MB; 0 = unlimited). Reported to the
    // hub: a bigger declared cap earns a bigger share of the active shards.
    storage_mb: 0,
    // dao.jing.dht: content-addressed segment distribution. The node opens a
    // DHT store, materializes + announces its segment addresses, and steps
    // the DHT interpreter (see dht.mjs).
    dht_enabled: true,
    dht_store: '',
    dht_peers: '',
    dht_publish: true,
    dht_bind_host: '0.0.0.0',
    dht_bind_port: 8794,
    dht_max_message_bytes: 16 * 1024 * 1024, // store-message bound (datom segments are whole d5 files)
    // P2P sync over the DHT: pull missing segments from peers instead of the hub.
    sync_enabled: true,
    sync_pull_from_peers: true,
    sync_peers_limit: 16,
    sync_pull_batch: 64,
    // v1.0 peer transport: the datom endpoint (serves segment bytes + manifest to
    // peers). DEFAULT OFF — outbound-only nodes keep working with zero change.
    peer_enabled: false,
    peer_host: '0.0.0.0',
    peer_port: 8790,
    // Dialable peer addresses, comma-separated host:port (tailnet first, then public).
    peer_addrs: '',
    // Gossip + pull loop interval (ms) between peer sync rounds.
    sync_gossip_ms: 10000,
  };
}

function loadConfig() {
  ensureHome();
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  // A config that predates onboarding is already a configured node: treat it
  // as onboarded (the wizard is opt-in via `onboard` for those).
  if (fs.existsSync(CONFIG_FILE) && c.onboarded === undefined) c.onboarded = true;
  const m = { ...defaultConfig(), ...c };
  m.copy_dir = expandHome(m.copy_dir || '');
  if (!m.dht_store) m.dht_store = path.join(HOME, 'dht', 'store.jing');
  if (!m.dht_peers && process.env.DATOM_DHT_PEERS) m.dht_peers = process.env.DATOM_DHT_PEERS;
  return m;
}

// dao.jing.dht's bridge require()s an ESM module, which needs Node >= 22.
// Prefer the current runtime when it qualifies, else an explicit
// DATOM_NODE_BIN, else a Node >= 22 we can find on the box (the hive runtime).
function nodeBin() {
  const major = (bin) => { try { return Number(execFileSync(bin, ['--version'], { encoding: 'utf8' }).trim().replace(/^v/, '').split('.')[0]); } catch { return 0; } };
  if (major(process.execPath) >= 22) return process.execPath;
  if (process.env.DATOM_NODE_BIN) return process.env.DATOM_NODE_BIN;
  // Common places a Node >= 22 lives on a box whose default `node` is older
  // (sol: /opt/node; luna: the hive runtime; dev boxes: nvm).
  const candidates = ['/opt/node/bin/node', '/opt/hive-luna/runtime/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  for (const root of [process.env.NVM_DIR, path.join(os.homedir(), '.nvm')].filter(Boolean)) {
    try {
      for (const v of fs.readdirSync(path.join(root, 'versions/node')).sort().reverse()) {
        candidates.push(path.join(root, 'versions/node', v, 'bin', 'node'));
      }
    } catch {}
  }
  for (const c of candidates) {
    if (fs.existsSync(c) && major(c) >= 22) return c;
  }
  return process.execPath;
}

function expandHome(p) {
  if (typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function saveConfig(cfg) {
  ensureHome();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

function base32(buf) {
  let sb = '', bits = 0, val = 0;
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { sb += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) sb += B32[(val << (5 - bits)) & 31];
  return sb;
}

function loadOrCreateKey() {
  ensureHome();
  try { const k = fs.readFileSync(KEY_FILE, 'utf8').trim(); if (k) return k; } catch {}
  const k = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(KEY_FILE, k, { mode: 0o600 });
  return k;
}

function nodeIdFromKey(kB64) {
  const seed = Buffer.from(kB64, 'base64url');
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const priv = crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv);
  const pubRaw = pub.export({ type: 'spki', format: 'der' }).subarray(-32);
  return 'n1_' + base32(crypto.createHash('sha256').update(pubRaw).digest()).slice(0, 10).toUpperCase();
}

function nodeIdentity(cfg) {
  const key = loadOrCreateKey();
  const id = nodeIdFromKey(key);
  let st = {};
  try { st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
  const next = {
    node_id: id,
    created_at: st.created_at || new Date().toISOString(),
    label: cfg.label || st.label || os.hostname(),
  };
  if (st.node_id !== next.node_id || st.label !== next.label || st.created_at !== next.created_at) {
    ensureHome();
    fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2));
  }
  return next;
}

// ────────────────────────────────────────────────────────────────────────
// origin country (privacy-preserving: only the country code is ever sent)

const GEO_FILE = path.join(HOME, 'geo.json');

async function ownCountry(cfg) {
  // cached 24h; never sent anywhere except the hub as a 2-letter code
  try {
    const g = JSON.parse(fs.readFileSync(GEO_FILE, 'utf8'));
    if (g && g.cc && (Date.now() - (g.at || 0)) < 24 * 3600 * 1000) return g.cc;
  } catch {}
  try {
    const r = await fetch('http://ip-api.com/json/?fields=status,countryCode', { signal: AbortSignal.timeout(6000) });
    const cl = parseInt(r.headers.get('content-length'), 10);
    const raw = await r.text();
    if (Number.isFinite(cl) && cl > 65536) return null;                    // hostile/oversized body
    if (raw.length > 65536) return null;                                   // no content-length: cap anyway
    let j = null; try { j = JSON.parse(raw); } catch {}
    if (j && j.status === 'success' && j.countryCode) {
      fs.writeFileSync(GEO_FILE, JSON.stringify({ cc: j.countryCode, at: Date.now() }));
      return j.countryCode;
    }
  } catch {}
  return null;
}

// ────────────────────────────────────────────────────────────────────────
// hub API

async function hub(cfg, p, opts = {}) {
  const { timeout = 20000, signal, ...rest } = opts;
  const sig = signal || AbortSignal.timeout(timeout);
  const r = await fetch(cfg.hub.replace(/\/+$/, '') + p, {
    ...rest,
    signal: sig,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, ok: r.ok, body: j };
}

async function hello(cfg, st) {
  const r = await hub(cfg, '/api/nodes/hello', {
    method: 'POST',
    body: JSON.stringify({ node_id: st.node_id, label: st.label, version: VERSION, capabilities: ['d5', 'outbound-only', 'datoms'], country: await ownCountry(cfg) }),
  });
  if (!r.ok) throw new Error(`hello failed: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

// ────────────────────────────────────────────────────────────────────────
// local datom copy helpers

function copyStats(dir) {
  if (!dir || !fs.existsSync(path.join(dir, 'segments'))) return null;
  const segs = fs.readdirSync(path.join(dir, 'segments')).filter(f => f.endsWith('.json'));
  let datoms = 0, bytes = 0, head = '';
  for (const f of segs) {
    const fp = path.join(dir, 'segments', f);
    bytes += fs.statSync(fp).size;
    try { datoms += (JSON.parse(fs.readFileSync(fp, 'utf8')).datoms || []).length; } catch {}
  }
  try { head = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).head || ''; } catch {}
  return { segments: segs.length, datoms, bytes, head };
}

// ────────────────────────────────────────────────────────────────────────
// daemon

// Is the pid in PID_FILE the node's *daemon* (not a stale/reused pid that now
// belongs to an unrelated process)? On Linux we read /proc/<pid>/cmdline and
// require it to include `--daemon` (how daemonLoop is started); process.kill's
// success alone only proves the pid is alive (zombies included), not ours.
// Non-Linux falls back to best-effort: kill(pid, 0) succeeds -> treat as ours.
function pidAlive() {
  let pid;
  try {
    pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (!pid) return null;
  } catch { return null; }
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    // cmdline is NUL-separated; require a `--daemon` argument.
    if (cmdline.split('\0').includes('--daemon')) return pid;
    return null;
  } catch {
    // /proc unavailable (non-Linux) — best-effort, cannot verify owner.
    try { process.kill(pid, 0); return pid; } catch { return null; }
  }
}

function daemonLoop(cfg, st) {
  // Runs in the background (started with `--daemon`). Writes a log, heartbeats,
  // and offers the local datom index.
  ensureHome();
  fs.writeFileSync(PID_FILE, String(process.pid));
  const log = (...a) => fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${a.join(' ')}\n`);
  let head = null, datoms = null;

  const refresh = () => {
    const s = copyStats(cfg.copy_dir);
    if (s) { head = s.head; datoms = s.datoms; }
  };
  const offer = async () => {
    const s = copyStats(cfg.copy_dir);
    if (!s || !s.datoms) return;
    try {
      const n = await offerPlaces(cfg, st, s.head);
      log('offered', n, 'places');
    } catch (e) { log('offer error', e.message); }
  };
  let activeInfo = null;
  const dhtState = { handle: null, node_id: null, ack_peers: null, refusal: null, announced: new Set(), peers: [], store: cfg.dht_store };
  const dhtUp = () => !!dhtState.handle;
  // Sidecar for CLI `status`: the live DHT identity/counters.
  const writeDhtSidecar = () => {
    try {
      if (!dhtState.store) return;
      fs.mkdirSync(path.dirname(dhtState.store), { recursive: true });
      fs.writeFileSync(path.join(path.dirname(dhtState.store), 'dht.json'), JSON.stringify({
        node_id: dhtState.node_id, ack_peers: dhtState.ack_peers, refusal: dhtState.refusal,
        peers: (dhtState.peers || []).length, announced: dhtState.announced.size,
        bind: `${cfg.dht_bind_host || '0.0.0.0'}:${cfg.dht_bind_port != null ? cfg.dht_bind_port : 8794}`,
        updated_at: new Date().toISOString(),
      }, null, 2));
    } catch {}
  };
  // Open the dao.jing.dht store once; report its identity/refusal in the log.
  const dhtOpen = () => {
    if (!cfg.dht_enabled || dhtState.handle) return;
    if (!dht) { log('dht module missing (dht.mjs) — run update/syncBundle'); return; }
    if (!dht.bridge()) { log('dht bridge unavailable:', dht.bridgeError() || 'unknown'); return; }
    try {
      const h = dht.open(cfg);
      if (!h) return;
      Object.assign(dhtState, { handle: h.handle, node_id: h.node_id, ack_peers: h.ack_peers, refusal: h.refusal, peers: h.peers, store: h.store });
      log('dht open', String(h.node_id || '').slice(0, 12), 'bind', h.bind, 'peers', (h.peers || []).length, h.refusal ? ('REFUSED ' + JSON.stringify(h.refusal)) : 'ok');
      if (h.refusal) log('dht bind refused:', JSON.stringify(h.refusal));
      writeDhtSidecar();
    } catch (e) { log('dht open error', e.message); }
  };
  const dhtStep = () => { if (dhtUp()) { try { dht.step(dhtState.handle); } catch (e) { log('dht step error', e.message); } } };
  // Announce the segments the node holds in `segments/` — a few per call so
  // the event loop stays responsive (hashing 546 segments takes a while).
  // Runs from a 500 ms timer until the directory is exhausted, then slows to
  // a 30 s re-scan for new segments.
  let dhtAnnounceBusy = false;
  const dhtAnnounceActive = (batch = 4) => {
    if (!dhtUp() || !cfg.copy_dir || dhtAnnounceBusy) return;
    dhtAnnounceBusy = true;
    try {
      const segDir = path.join(cfg.copy_dir, 'segments');
      const before = dhtState.announced.size;
      const stats = {};
      if (fs.existsSync(segDir)) dht.announceSegments(dhtState.handle, segDir, dhtState.announced, batch, stats);
      if (dhtState.announced.size !== before || stats.skipped) {
        log('dht announced', dhtState.announced.size - before, 'segments (total', dhtState.announced.size + (stats.skipped ? ', skipped ' + stats.skipped : '') + ')');
        writeDhtSidecar();
      }
    } catch (e) { log('dht announce error', e.message); }
    finally { dhtAnnounceBusy = false; }
  };
  const syncActive = async () => {
    if (!cfg.copy_dir) return;
    try {
      const r = await hub(cfg, `/api/nodes/active?node_id=${encodeURIComponent(st.node_id)}&N=${cfg.shards || 16}`);
      if (!r.ok || !r.body || !Array.isArray(r.body.shards)) return;
      activeInfo = r.body;
      // make the local disk match the hub's active plan (inflate / compress)
      replica.reconcile(cfg.copy_dir, activeInfo.shards, { log: (...a) => log(...a) });
      let dht_pulled = 0;
      // P2P pull: for assigned shards we don't hold locally, fetch missing
      // segment bytes from the DHT instead of waiting for another hub pass.
      if (dhtUp() && dht && typeof dht.pullSegment === 'function') {
        try {
          const missing = replica.missingSegments(cfg.copy_dir, activeInfo.shards);
          const batch = Math.max(0, Number(cfg.sync_pull_batch) || 4);
          for (const { hash, shard } of missing.slice(0, batch)) {
            const addr = 'blake3-' + hash;
            const body = dht.pullSegment(dhtState.handle, addr);
            if (body == null) continue;
            try {
              const segDir = path.join(cfg.copy_dir, 'segments');
              fs.mkdirSync(segDir, { recursive: true });
              const target = path.join(segDir, `${hash}.json`);
              const tmp = path.join(segDir, `.${hash}.json.tmp`);
              fs.writeFileSync(tmp, body);
              fs.renameSync(tmp, target);
              dht_pulled++;
              dhtState.announced.add(addr);
              log('dht pulled', hash.slice(0, 12), 'shard', shard);
            } catch (e) { log('dht pull write error', hash.slice(0, 12), e.message); }
          }
          if (dht_pulled) replica.reconcile(cfg.copy_dir, activeInfo.shards, { log: (...a) => log(...a) });
        } catch (e) { log('dht pull error', e.message); }
      }
      const si = storageInfo(cfg);
      if (si.over) log(`storage over cap: ${(si.used_bytes / 1e6).toFixed(1)} MB used > ${si.cap_mb} MB cap — lower the copy or raise storage_mb`);
      if (dhtUp()) dhtAnnounceActive();
    } catch (e) { log('active-sync error', e.message); }
  };
  // ── v1.0 peer transport + gossip (datom endpoint + sync engine) ────────
  // Outbound-only preserved: peer_enabled defaults OFF, so no listener and no
  // gossip unless the operator opts in. Both modules are loaded dynamically so
  // a node whose bundle lacks them (or whose runtime can't import them) keeps
  // running unchanged — the failure is logged once and treated as a no-op.
  const peer = { server: null, port: null };
  let peerWarned = false;
  // Lazy manifest builder (sync-manifest.mjs) so /manifest works independently
  // of replica.mjs — the canonical v2 manifest lives here, not in replica.
  let _syncMan = null;
  const loadSyncMan = async () => {
    if (_syncMan === null) { try { _syncMan = await import('./sync-manifest.mjs'); } catch { _syncMan = false; } }
    return _syncMan === false ? null : _syncMan;
  };
  const startPeer = async () => {
    if (!cfg.peer_enabled || peer.server) return;
    try {
      const mod = await import('./peer-server.mjs');
      if (typeof mod.startServer !== 'function') return;
      const syncMan = await loadSyncMan();
      const h = await mod.startServer(cfg, {
        nodeId: st.node_id,
        head: () => head,
        copyDir: cfg.copy_dir,
        log: (...a) => log(...a),
        buildManifest: () => {
          // stable content-addressed manifest for the endpoint (/manifest).
          // The builder lives in sync-manifest.mjs (buildManifestV2), loaded
          // lazily so a bundle missing it still serves /health + /segment.
          try {
            return (syncMan && typeof syncMan.buildManifestV2 === 'function')
              ? syncMan.buildManifestV2(cfg.copy_dir, { head, shards: cfg.shards || 16, nodeId: st.node_id, peerAddrs: [] })
              : (replica && typeof replica.buildManifest === 'function')
                ? replica.buildManifest(cfg.copy_dir, { head, shards: cfg.shards || 16, nodeId: st.node_id })
                : null;
          } catch { return null; }
        },
        shardOf: replica.shardOf,
      });
      if (!h) return;
      peer.server = h.server || null;
      peer.port = h.port != null ? h.port : null;
      const host = cfg.peer_host || '0.0.0.0';
      log('peer endpoint on', `${host}:${peer.port}`);
    } catch (e) {
      if (!peerWarned) { log('peer-server unavailable:', e.message); peerWarned = true; }
    }
  };
  const stopPeer = () => {
    if (peer.server) {
      try { peer.server.close(); } catch (e) { log('peer stop error', e.message); }
      peer.server = null;
      peer.port = null;
    }
  };
  let gossipWarned = false;
  const gossipTick = async () => {
    try {
      const mod = await import('./gossip.mjs');
      if (typeof mod.gossipOnce !== 'function') return;
      const r = await mod.gossipOnce(cfg, { head, node_id: st.node_id }, (...a) => log(...a));
      if (r && (r.pulled || r.missing || r.errors)) {
        log('gossip', `pulled ${r.pulled || 0}`, `missing ${r.missing || 0}`, `errors ${r.errors || 0}`);
      }
    } catch (e) {
      if (!gossipWarned) { log('gossip unavailable:', e.message); gossipWarned = true; }
    }
  };

  const beat = async (first) => {
    refresh();
    try {
      const rs = cfg.copy_dir ? replica.replicaStats(cfg.copy_dir) : null;
      const dhtFields = dhtUp() ? {
        dht_node_id: dhtState.node_id, dht_announced: dhtState.announced.size,
        dht_peers: (dhtState.peers || []).length, dht_refusal: dhtState.refusal,
        // the peer list (host:port) and this node's own dialable address, so
        // the hub (and the `peers` view) can map address -> node id
        dht_peers_list: (dhtState.peers || []).map(p => `${p.host}:${p.port}`),
        dht_addr: ownDhtAddr(cfg),
      } : {};
      const body = first
        ? { node_id: st.node_id, label: st.label, version: VERSION, storage_mb: Number(cfg.storage_mb) || 0, capabilities: ['d5', 'outbound-only', 'datoms', 'replica', ...(dhtUp() ? ['dht'] : [])], country: await ownCountry(cfg), ...dhtFields }
        : { node_id: st.node_id, head, datoms, storage_mb: Number(cfg.storage_mb) || 0,
            active_N: (activeInfo && activeInfo.N) || (rs && rs.N) || (cfg.shards || 16),
            active_shards: activeInfo ? activeInfo.shards : (rs && rs.active_shards) || [],
            active_datoms: rs ? rs.active_datoms : null,
            active_bytes: rs ? rs.active_bytes : null,
            inactive_bytes: rs ? rs.inactive_bytes : null,
            ...dhtFields };
      const r = await hub(cfg, first ? '/api/nodes/hello' : '/api/nodes/heartbeat', { method: 'POST', body: JSON.stringify(body) });
      if (r.status === 404 && !first) { first = true; return beat(true); }
      if (!r.ok) log('beat error', r.status, JSON.stringify(r.body).slice(0, 120));
      else if (first) log('hello ok', r.body && r.body.node ? r.body.node.node_id : '');
    } catch (e) { log('beat error', e.message); }
  };
  // Periodic self-update from the hub (no git): if the hub publishes a newer
  // version, replace the script and re-exec the daemon.
  const autoUpdate = async () => {
    try {
      const info = await checkUpdate(cfg);
      if (info.available) {
        log('update available', VERSION, '->', info.latest);
        await applyUpdate(cfg, info);
        log('updated to', info.latest, '- re-exec');
        const c = spawn(nodeBin(), [SELF, '--daemon'], { detached: true, stdio: 'ignore', env: process.env });
        c.unref();
        process.exit(0);
      }
    } catch (e) { log('auto-update error', e.message); }
  };

  (async () => {
    // A node upgraded in place from an older version only replaced its main
    // script: pull the rest of the bundle (dht.mjs, replica.mjs, vendor/) and
    // load the DHT module if it just arrived.
    if (!dht) {
      try { const b = await syncBundle(cfg, { log: (...a) => log(...a) }); if (b && b.fetched) { dht = await import('./dht.mjs'); log('bundle synced', b.fetched, 'files'); } }
      catch (e) { log('bundle sync error', e.message); }
    }
    dhtOpen();
    await beat(true);
    // v1.0 peer transport: open the datom endpoint (listens only when
    // peer_enabled; outbound-only nodes skip this entirely).
    await startPeer();
    // Start heartbeating right away so a long offer never makes the node look
    // offline; the offer runs in parallel.
    setInterval(() => beat(false), cfg.heartbeat_ms || 20000);
    if (cfg.copy_dir) {
      // shard plan for this copy (deterministic per segment), then sync active share
      const r = replica.loadReplica(cfg.copy_dir);
      if (!r) replica.planShards(cfg.copy_dir, cfg.shards || 16);
      await syncActive();
      offer();
    }
    if (dhtUp()) {
      // drive the dao.jing.dht interpreter and announce our segment addresses
      // in small batches (hashing the whole copy at once would starve the loop)
      setInterval(dhtStep, 100);
      setInterval(() => dhtAnnounceActive(4), 500);
      setInterval(() => dhtAnnounceActive(16), 30 * 1000); // re-scan for new segments
      setTimeout(() => { if (dhtState.refusal) log('dht refused:', JSON.stringify(dhtState.refusal)); }, 500);
    }
    setInterval(() => syncActive(), 60 * 1000); // follow hub scheduling
    setInterval(() => gossipTick(), cfg.sync_gossip_ms || 30000); // peer diff + pull
    setInterval(autoUpdate, 3600 * 1000); // hourly
    setTimeout(autoUpdate, 15 * 1000);    // check shortly after boot too
  })();
  process.on('SIGTERM', () => { try { fs.unlinkSync(PID_FILE); } catch {} if (dhtUp()) dht.close(dhtState.handle); stopPeer(); process.exit(0); });
  process.on('SIGINT', () => { try { fs.unlinkSync(PID_FILE); } catch {} if (dhtUp()) dht.close(dhtState.handle); stopPeer(); process.exit(0); });
}

function placesFromCopy(cfg) {
  const segDir = path.join(cfg.copy_dir || '', 'segments');
  if (!cfg.copy_dir || !fs.existsSync(segDir)) return [];
  const byEnt = new Map();
  for (const f of fs.readdirSync(segDir)) {
    if (!f.endsWith('.json')) continue;
    let j; try { j = JSON.parse(fs.readFileSync(path.join(segDir, f), 'utf8')); } catch { continue; }
    const segHash = 'blake3-' + f.replace(/\.json$/, '');
    for (const d of (j.datoms || [])) {
      if (!String(d[0]).startsWith('place:')) continue;
      let o = byEnt.get(d[0]) || {}; o[d[1]] = d[2]; o._seg = o._seg || segHash; byEnt.set(d[0], o);
    }
  }
  const places = [];
  for (const [id, o] of byEnt) {
    const lat = Number(o.lat), lon = Number(o.lon);
    // `segment` = the d5 segment holding this entity's datom — the hub maps it
    // to the shard and to the node currently serving that shard.
    if (Number.isFinite(lat) && Number.isFinite(lon)) places.push({ id, name: o.name || '', category: o.category || '', address: o.address || '', lat, lon, segment: o._seg || '' });
  }
  return places;
}

async function offerPlaces(cfg, st, head) {
  const places = placesFromCopy(cfg);
  if (!places.length) return 0;
  const CHUNK = cfg.offer_chunk || 3000;
  const total = Math.ceil(places.length / CHUNK);
  for (let part = 0; part < total; part++) {
    const r = await hub(cfg, '/api/nodes/offer', {
      method: 'POST', body: JSON.stringify({ node_id: st.node_id, head, part, total, places: places.slice(part * CHUNK, (part + 1) * CHUNK) }),
    });
    if (!r.ok) throw new Error(`offer HTTP ${r.status} ${JSON.stringify(r.body)}`);
  }
  return places.length;
}

// ────────────────────────────────────────────────────────────────────────
// actions

async function cmdStart(cfg) {
  const pid = pidAlive();
  if (pid) { console.log(`${C.yellow}node already running (pid ${pid})${C.reset}`); return; }
  const st = nodeIdentity(cfg);
  console.log(`${C.cyan}starting node ${C.bold}${st.node_id}${C.reset} ${C.gray}(${st.label})${C.reset}`);
  const child = spawn(nodeBin(), [SELF, '--daemon'], { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  await new Promise(r => setTimeout(r, 1200));
  const h = await hub(cfg, '/api/nodes/hello', { method: 'POST', body: JSON.stringify({ node_id: st.node_id, label: st.label, version: VERSION, capabilities: ['d5', 'outbound-only', 'datoms'], country: await ownCountry(cfg) }) }).catch(() => null);
  if (h && h.ok) {
    console.log(`${C.green}✓ registered with hub${C.reset} — online as ${C.bold}${st.node_id}${C.reset}`);
    console.log(`${C.gray}   ${cfg.hub}/nodes${C.reset}`);
  } else {
    console.log(`${C.yellow}⚠ hub not reachable (${cfg.hub}) — node will keep retrying in background${C.reset}`);
  }
}

function cmdStop() {
  const pid = pidAlive();
  if (!pid) { console.log(`${C.gray}node not running${C.reset}`); return; }
  try { process.kill(pid, 'SIGTERM'); } catch {}
  try { fs.unlinkSync(PID_FILE); } catch {}
  console.log(`${C.green}✓ stopped (pid ${pid})${C.reset}`);
}

async function cmdRestart(cfg) {
  cmdStop();
  await new Promise(r => setTimeout(r, 500));
  await cmdStart(cfg);
}

async function cmdPing(cfg) {
  const st = nodeIdentity(cfg);
  const out = [];
  try {
    const h = await hub(cfg, '/health');
    out.push([`hub ${cfg.hub}/health`, h.ok ? 'ok' : `HTTP ${h.status}`]);
  } catch (e) { out.push([`hub ${cfg.hub}/health`, `unreachable: ${e.message}`]); }
  try {
    const n = await hub(cfg, `/api/nodes/${encodeURIComponent(st.node_id)}`);
    out.push([`node ${st.node_id}`, n.ok ? (n.body.node && n.body.node.online ? 'online' : 'offline') : `HTTP ${n.status}`]);
  } catch (e) { out.push([`node ${st.node_id}`, `error: ${e.message}`]); }
  try {
    const q = await hub(cfg, '/api/datoms/head');
    out.push(['datoms head', q.ok ? String((q.body || {}).head || '').slice(0, 28) + '…' : `HTTP ${q.status}`]);
  } catch (e) { out.push(['datoms head', `error: ${e.message}`]); }
  try {
    const n = await hub(cfg, `/api/nodes/${encodeURIComponent(st.node_id)}`);
    const node = n.ok ? (n.body.node || {}) : {};
    if (node.dht_node_id) out.push(['dht', `${String(node.dht_node_id).slice(0, 12)}… · ${node.dht_announced || 0} announced · ${node.dht_peers || 0} peers`]);
  } catch {}
  console.log(`${C.bold}ping${C.reset}`);
  for (const [k, v] of out) console.log(`  ${C.cyan}${k}${C.reset} → ${v}`);
}

// `datom-maps-node peers` (menu: P) — the DHT peers this node is configured
// with: their host:port, and (from the hub's node registry, matched by each
// node's reported dht_addr) their node id, label and state.
async function cmdPeers(cfg) {
  const peers = dht ? (dht.parsePeers(cfg.dht_peers) || []) : [];
  const own = ownDhtAddr(cfg);
  console.log(`${C.bold}peers${C.reset} (${peers.length})  ${C.gray}own ${own || 'unknown'}${C.reset}`);
  if (!peers.length) { console.log(`  ${C.gray}none — solo (set dht_peers in config)${C.reset}`); return; }
  let byAddr = new Map(), byPeerList = new Map(), hubNodes = [];
  try {
    const r = await hub(cfg, '/api/nodes');
    hubNodes = (r.body && r.body.nodes) || [];
    for (const n of hubNodes) {
      if (n.dht_addr) byAddr.set(String(n.dht_addr), n);
      for (const pa of (n.dht_peers_list || [])) if (!byPeerList.has(pa)) byPeerList.set(pa, n);
    }
  } catch { /* hub unreachable: show addresses only */ }
  for (const p of peers) {
    const addr = `${p.host}:${p.port}`;
    let n = byAddr.get(addr) || null;
    // fallback: a node that lists *our* address among its peers is a peer of ours
    if (!n && own) n = byPeerList.get(own) || null;
    if (n) {
      const st = n.online ? `${C.green}online${C.reset}` : `${C.gray}offline${C.reset}`;
      console.log(`  ${C.cyan}${addr.padEnd(22)}${C.reset} ${C.bold}${n.node_id}${C.reset}  ${n.label || '—'}  ${st}  ${C.gray}dht ${String(n.dht_node_id || '—').slice(0, 12)}… · ${n.dht_announced || 0} announced${C.reset}`);
    } else {
      console.log(`  ${C.cyan}${addr.padEnd(22)}${C.reset} ${C.gray}node id unknown (not in the hub registry)${C.reset}`);
    }
  }
}

// dao.jing.dht: show the node's DHT identity/status; `dht get <address>`
// reads a segment's bytes from the local DHT store.
async function cmdDht(cfg, args = []) {
  if (!dht) { console.log(`${C.yellow}dht.mjs not present${C.reset} — run \`datom-maps-node update\` (or syncBundle) to pull the bundle`); return; }
  const jing = dht.bridge();
  if (!jing) {
    const major = Number(process.versions.node.split('.')[0]);
    console.log(`${C.red}dht bridge unavailable:${C.reset} ${dht.bridgeError()}`);
    if (major < 22) console.log(`${C.yellow}  Node ${process.versions.node} is too old for the dao.jing bridge — it needs Node >= 22 (or set DATOM_NODE_BIN)`);
    return;
  }
  const sub = args[0];
  if (sub === 'get' && args[1]) {
    const h = dht.open(cfg);
    if (!h) { console.log(`${C.red}dht: could not open store${C.reset}`); return; }
    try {
      dht.step(h.handle);
      const v = dht.get(h.handle, args[1]);
      if (v == null) console.log(`${C.gray}not found: ${args[1]}${C.reset}`);
      else console.log(v);
    } finally { dht.close(h.handle); }
    return;
  }
  const line = dhtStatusLine(cfg);
  console.log(`${C.bold}dht${C.reset}       ${line}`);
  console.log(`${C.bold}bridge${C.reset}    ${C.green}ok${C.reset}  ${C.gray}dao.jing.dht (vendored)${C.reset}`);
  console.log(`${C.bold}store${C.reset}     ${cfg.dht_store}`);
  console.log(`${C.bold}peers${C.reset}     ${(dht.parsePeers(cfg.dht_peers) || []).map(p => p.host + ':' + p.port).join(', ') || C.gray + 'none (solo)' + C.reset}`);
  console.log(`${C.bold}bind${C.reset}      ${cfg.dht_bind_host}:${cfg.dht_bind_port}  ${C.gray}publish=${cfg.dht_publish !== false}${C.reset}`);
}

function cmdLogs() {
  try { console.log(fs.readFileSync(LOG_FILE, 'utf8').split('\n').slice(-30).join('\n')); }
  catch { console.log(`${C.gray}(no log yet)${C.reset}`); }
}

// `datom-maps-node metrics` (menu: m) — a compact snapshot of this node's
// local state: identity, process, copy, replica and DHT, plus storage usage.
function cmdMetrics(cfg) {
  const st = nodeIdentity(cfg);
  const pid = pidAlive();
  const s = copyStats(cfg.copy_dir);
  const rs = cfg.copy_dir ? replicaStats(cfg.copy_dir) : null;
  const si = storageInfo(cfg);
  console.log(`${C.bold}${C.cyan}metrics${C.reset}  ${C.gray}v${VERSION}${C.reset}`);
  console.log(`  ${C.bold}node${C.reset}      ${st.node_id}  ${C.gray}(${st.label})${C.reset}`);
  console.log(`  ${C.bold}process${C.reset}   ${pid ? `${C.green}running${C.reset} (pid ${pid})` : `${C.gray}stopped${C.reset}`}`);
  if (s) console.log(`  ${C.bold}copy${C.reset}      ${C.green}${s.datoms}${C.reset} datoms · ${s.segments} segments · ${(s.bytes / 1e6).toFixed(1)} MB  ${C.gray}head ${String(s.head).slice(0, 20)}…${C.reset}`);
  else console.log(`  ${C.bold}copy${C.reset}      ${C.gray}none locally${C.reset}`);
  if (rs) console.log(`  ${C.bold}replica${C.reset}   ${C.cyan}${rs.active_datoms}${C.reset} active datoms (${rs.active_shards.length}/${rs.N} shards, ${(rs.active_bytes / 1e6).toFixed(1)} MB)  ${C.gray}inactive ${(rs.inactive_bytes / 1e6).toFixed(1)} MB compressed${C.reset}`);
  else console.log(`  ${C.bold}replica${C.reset}   ${C.gray}none${C.reset}`);
  {
    const enabled = !!cfg.sync_enabled;
    const missing = syncMissingCount(cfg);
    const peers = cfg.dht_peers && String(cfg.dht_peers).trim() !== '';
    const pull = cfg.sync_pull_from_peers !== false;
    console.log(`  ${C.bold}sync${C.reset}      ${C.gray}enabled ${enabled ? C.green + 'on' : 'off'}${C.reset} · missing ${missing == null ? '—' : missing} · peers ${peers ? 'yes' : 'no'} · pull-from-peers ${pull ? 'on' : 'off'}`);
  }
  const capTxt = si.cap_mb > 0 ? `${fmtMb(si.cap_mb)} cap` : 'unlimited';
  const overTxt = si.over ? ` ${C.red}⚠ over${C.reset}` : ` ${C.gray}· under${C.reset}`;
  console.log(`  ${C.bold}storage${C.reset}   ${C.cyan}${capTxt}${C.reset}${overTxt} ${C.gray}· ${(si.used_bytes / 1e6).toFixed(1)} MB used${C.reset}`);
  {
    const pe = peerInfo(cfg);
    console.log(`  ${C.bold}peer${C.reset}      ${pe.enabled ? C.green + 'on' : C.gray + 'off'}${C.reset}${pe.port != null ? ` ${C.gray}port ${pe.port}${C.reset}` : ''} · ${C.gray}dialable ${pe.addrCount == null ? '—' : pe.addrCount}${C.reset} · ${C.gray}gossip ${pe.gossipMs == null ? '—' : pe.gossipMs + 'ms'}${C.reset}`);
  }
  const dhtLine = dhtStatusLine(cfg);
  if (dhtLine) console.log(`  ${C.bold}dht${C.reset}       ${dhtLine}`);
}

function cmdStatus(cfg) {
  const st = nodeIdentity(cfg);
  const pid = pidAlive();
  const s = copyStats(cfg.copy_dir);
  console.log(`${C.bold}node${C.reset}      ${st.node_id}  ${C.gray}(${st.label})${C.reset}`);
  console.log(`${C.bold}process${C.reset}   ${pid ? `${C.green}running${C.reset} (pid ${pid})` : `${C.gray}stopped${C.reset}`}`);
  console.log(`${C.bold}hub${C.reset}       ${cfg.hub}`);
  if (s) console.log(`${C.bold}datoms${C.reset}    ${C.green}${s.datoms}${C.reset} stored in ${s.segments} segments, ${(s.bytes / 1e6).toFixed(1)} MB  ${C.gray}head ${String(s.head).slice(0, 20)}…${C.reset}`);
  const rs = cfg.copy_dir ? replicaStats(cfg.copy_dir) : null;
  if (rs) console.log(`${C.bold}active${C.reset}    ${C.cyan}${rs.active_datoms}${C.reset} datoms (${rs.active_shards.length}/${rs.N} shards, ${(rs.active_bytes / 1e6).toFixed(1)} MB)  ${C.gray}inactive ${(rs.inactive_bytes / 1e6).toFixed(1)} MB compressed${C.reset}`);
  else console.log(`${C.bold}datoms${C.reset}    ${C.gray}none locally${C.reset}`);
  {
    const enabled = !!cfg.sync_enabled;
    const missing = syncMissingCount(cfg);
    const peers = cfg.dht_peers && String(cfg.dht_peers).trim() !== '';
    const missTxt = missing == null ? '—' : missing;
    console.log(`${C.bold}sync${C.reset}      ${enabled ? C.green + 'on' : C.gray + 'off'}${C.reset}  ${C.gray}missing ${missTxt} · peers ${peers ? `configured (${(dht ? (dht.parsePeers(cfg.dht_peers) || []).length : 0)})` : 'none'}${C.reset}`);
  }
  console.log(`${C.bold}peer${C.reset}      ${peerStatusLine(cfg)}`);
  console.log(`${C.bold}gossip${C.reset}    ${gossipStatusLine(cfg)}`);
  console.log(`${C.bold}storage${C.reset}   ${storageLine(cfg)}`);
  const dhtLine = dhtStatusLine(cfg);
  if (dhtLine) console.log(`${C.bold}dht${C.reset}       ${dhtLine}`);
}

// The node's dao.jing.dht identity/store as seen by a CLI process (read from
// the store file's sidecar if the daemon is running, else "not running").
// Parse a storage cap: "500" / "500MB" / "2GB" / "1.5TB" -> MB (0 = unlimited).
// The regex's `\s*` between number and unit also accepts a space ("1.5 GB"),
// so no separate branch is needed for that form.
function parseStorageMb(s) {
  if (s == null) return 0;
  const m = String(s).trim().toLowerCase().match(/^([0-9]+(?:\.[0-9]+)?)\s*(tb|t|gb|g|mb|m|kb|k)?$/);
  if (!m) return NaN;
  const n = Number(m[1]);
  const u = m[2] || 'mb';
  const f = u.startsWith('t') ? 1024 * 1024 : u.startsWith('g') ? 1024 : u.startsWith('k') ? 1 / 1024 : 1;
  return Math.round(n * f);
}

function fmtMb(mb) {
  if (mb >= 1024 * 1024) return (mb / (1024 * 1024)).toFixed(1) + ' TB';
  if (mb >= 1024) return (mb / 1024).toFixed(1) + ' GB';
  return Math.round(mb) + ' MB';
}

// Disk used by the replica (segments + active + inactive compressed), in bytes.
// The copy dir's sibling metadata files (manifest.json, replica.json, sync.json)
// are deliberately NOT counted — the storage cap counts replica *data* only.
function replicaDiskBytes(dir) {
  let b = 0;
  for (const sub of ['segments', 'active', 'inactive']) {
    const d = path.join(dir, sub);
    try { for (const f of fs.readdirSync(d)) { try { b += fs.statSync(path.join(d, f)).size; } catch {} } } catch {}
  }
  return b;
}

// A node's storage cap and what its replica uses right now.
function storageInfo(cfg) {
  const capMb = Number(cfg.storage_mb) || 0;
  const used = cfg.copy_dir && fs.existsSync(cfg.copy_dir) ? replicaDiskBytes(cfg.copy_dir) : 0;
  return { cap_mb: capMb, used_bytes: used, over: capMb > 0 && used > capMb * 1024 * 1024 };
}

function storageLine(cfg) {
  const s = storageInfo(cfg);
  const cap = s.cap_mb > 0 ? `${fmtMb(s.cap_mb)} cap${s.over ? ' ⚠ over' : ''}` : 'unlimited';
  return `${C.cyan}${cap}${C.reset} ${C.gray}· replica ${(s.used_bytes / 1e6).toFixed(1)} MB on disk${C.reset}`;
}

// The node's own advertised DHT address (host:port): the address a peer
// should dial to reach this node's DHT. Prefers the bind host when it is a
// specific address; otherwise a tailscale (100.64/10) IPv4, else the first
// non-internal IPv4, on the DHT bind port.
function ownDhtAddr(cfg) {
  const port = cfg.dht_bind_port != null ? Number(cfg.dht_bind_port) : 8794;
  const host = String(cfg.dht_bind_host || '').trim();
  if (host && host !== '0.0.0.0' && host !== '::' && host !== '127.0.0.1') return `${host}:${port}`;
  const ifs = os.networkInterfaces();
  let ts = null, other = null;
  for (const list of Object.values(ifs)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const o = a.address.split('.').map(Number);
      const tailscale = o[0] === 100 && o[1] >= 64 && o[1] <= 127;
      if (tailscale && !ts) ts = a.address;
      else if (!other) other = a.address;
    }
  }
  const ip = ts || other;
  return ip ? `${ip}:${port}` : null;
}

// v1.0 peer-transport helpers. The peer_* / sync_gossip_* config keys are
// owned by the config region and may not exist yet on older configs: every
// read is defensive and falls back to off/— on any error, never throwing.
function peerEnabled(cfg) {
  try { return !!(cfg && cfg.peer_enabled); } catch { return false; }
}

function peerPort(cfg) {
  try { const p = Number(cfg && cfg.peer_port); return Number.isFinite(p) && p > 0 ? p : 8790; } catch { return 8790; }
}

// The endpoint's advertised host:port (host from cfg.peer_host when specific,
// else the same interface guess as ownDhtAddr, on the peer port).
function peerAddr(cfg) {
  try {
    const port = peerPort(cfg);
    const host = String((cfg && cfg.peer_host) || '').trim();
    if (!host) {
      const base = ownDhtAddr(cfg);
      if (base) {
        const i = base.lastIndexOf(':');
        const ipn = i >= 0 ? base.slice(0, i) : base;
        return `${ipn}:${port}`;
      }
      return `0.0.0.0:${port}`;
    }
    return `${host}:${port}`;
  } catch { return null; }
}

// Count of configured dialable peer addresses (cfg.peer_addrs), or the DHT
// peers (`dht_peers`) as a fallback. Null when it cannot be derived.
function peerAddrsCount(cfg) {
  try {
    const list = (cfg && cfg.peer_addrs) ? cfg.peer_addrs : null;
    if (Array.isArray(list)) return list.length;
    if (typeof list === 'string') {
      const parts = list.split(',').map(s => String(s).trim()).filter(Boolean);
      return parts.length || 0;
    }
    // fallback: dht_peers host:port pairs are the nearest pre-existing notion
    // of "peers configured" and remain dialable over the endpoint.
    if (cfg && cfg.dht_peers && String(cfg.dht_peers).trim() !== '') {
      const parsed = dht ? (dht.parsePeers(cfg.dht_peers) || []) : [];
      if (parsed.length) return parsed.length;
      return String(cfg.dht_peers).split(',').filter(s => String(s).trim()).length;
    }
    return 0;
  } catch { return null; }
}

function gossipIntervalMs(cfg) {
  try {
    const n = Number(cfg && cfg.sync_gossip_ms);
    return Number.isFinite(n) && n > 0 ? n : 30000;
  } catch { return 30000; }
}

// One-line endpoint + gossip summary for `status` / `metrics` (never throws).
function peerStatusLine(cfg) {
  const enabled = peerEnabled(cfg);
  if (!enabled) return `${C.gray}off${C.reset}`;
  const addr = peerAddr(cfg);
  return `${C.green}on${C.reset} ${C.cyan}${addr || '—'}${C.reset}`;
}

function gossipStatusLine(cfg) {
  const enabled = !!(cfg && cfg.sync_enabled);
  const ms = gossipIntervalMs(cfg);
  const count = peerAddrsCount(cfg);
  const peerTxt = count == null ? '—' : count;
  return `${enabled ? C.green + 'on' : C.gray + 'off'}${C.reset} ${C.gray}interval ${ms}ms · peers ${peerTxt}${C.reset}`;
}

// Compact endpoint state, reused by cmdMetrics and the dht hint.
function peerInfo(cfg) {
  const enabled = peerEnabled(cfg);
  return {
    enabled,
    port: enabled ? peerPort(cfg) : null,
    addr: enabled ? peerAddr(cfg) : null,
    addrCount: enabled ? peerAddrsCount(cfg) : null,
    gossipMs: enabled ? gossipIntervalMs(cfg) : null,
  };
}

// Short 'peer on :8790' / 'peer off' hint (no color, no throw).
function peerHint(cfg) {
  try {
    if (!peerEnabled(cfg)) return 'peer off';
    return `peer on :${peerPort(cfg)}`;
  } catch { return 'peer off'; }
}

// Missing-segment count for this node's active shard set (sync state). Null
// when it cannot be determined (no copy dir, no replica plan). Purely local.
function syncMissingCount(cfg) {
  if (!cfg.copy_dir) return null;
  try {
    const rs = replicaStats(cfg.copy_dir);
    const shards = (rs && rs.active_shards) || [];
    return replica.missingSegments(cfg.copy_dir, shards).length;
  } catch { return null; }
}

function dhtStatusLine(cfg) {
  if (!cfg.dht_enabled) return `${C.gray}disabled${C.reset}`;
  const store = cfg.dht_store;
  if (!store || !fs.existsSync(store)) return `${C.gray}no store yet (${store || 'unset'})${C.reset}`;
  try {
    const st = JSON.parse(fs.readFileSync(path.join(path.dirname(store), 'dht.json'), 'utf8'));
    let hint = '';
    try {
      const enabled = !!cfg.sync_enabled;
      const missing = syncMissingCount(cfg);
      hint = ` ${C.gray}· sync ${enabled ? 'on' : 'off'}${missing == null ? '' : ' · missing ' + missing}${C.reset}`;
    } catch { hint = ''; }
    let peerTxt = '';
    try { peerTxt = ` ${C.gray}· ${peerHint(cfg)}${C.reset}`; } catch { peerTxt = ''; }
    return `${C.cyan}${String(st.node_id || '').slice(0, 12)}${C.reset} ${C.gray}peers ${st.peers || 0} · ack ${st.ack_peers || 2} · announced ${st.announced || 0}${C.reset}` + hint + peerTxt + (st.refusal ? ` ${C.red}REFUSED ${JSON.stringify(st.refusal)}${C.reset}` : '');
  } catch { return `${C.gray}store present (${store})${C.reset}`; }
}

// ────────────────────────────────────────────────────────────────────────
// self-update (no git needed): the hub serves the current script at
// /api/version (json: version, sha256, size, script_url) and the raw script
// at /api/version/script.

function semverCmp(a, b) {
  const pa = String(a || '0').split('.').map(n => Number(n) || 0);
  const pb = String(b || '0').split('.').map(n => Number(n) || 0);
  for (let i = 0; i < 3; i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
  return 0;
}

function sha256Hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

// ── update bundle ────────────────────────────────────────────────────────
// A node is more than its main script: dht.mjs, replica.mjs and vendor/ (the
// dao.jing bridge) ride along. /api/version/bundle lists every file with its
// sha256; `syncBundle` fetches whatever differs (or is missing) and writes it
// next to SELF. It is how a node updated from an older version (which only
// fetched the main script) picks up the rest.

function nodeDir() { return path.dirname(SELF); }

async function syncBundle(cfg, { log = () => {} } = {}) {
  const r = await hub(cfg, '/api/version/bundle');
  if (!r.ok || !r.body || !Array.isArray(r.body.files)) {
    throw new Error(`bundle manifest HTTP ${r.status}${r.body && r.body.error ? ' ' + r.body.error : ''}`);
  }
  const base = cfg.hub.replace(/\/+$/, '');
  let fetched = 0, skipped = 0;
  for (const f of r.body.files) {
    if (!f || !f.path || !f.url) continue;
    const rel = String(f.path);
    if (rel.startsWith('/') || rel.split('/').includes('..')) continue;   // no traversal (also canonical guard below)
    const dest = path.join(nodeDir(), rel);
    const rd = path.resolve(dest);
    if (rd !== nodeDir() && !rd.startsWith(nodeDir() + path.sep)) continue; // reject `..`, backslash, %2e%2e, symlink escapes
    try {
      const cur = fs.existsSync(dest) ? sha256Hex(fs.readFileSync(dest)) : null;
      if (cur && f.sha256 && cur === f.sha256) { skipped++; continue; }
      const url = f.url.startsWith('http') ? f.url : base + f.url;
      const res = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (f.size != null && Number.isFinite(Number(f.size)) && buf.length !== Number(f.size)) throw new Error(`size mismatch (got ${buf.length}, manifest ${f.size})`);
      if (f.sha256) {
        if (sha256Hex(buf) !== f.sha256) throw new Error('sha256 mismatch');
      } else {
        log('bundle file missing sha256 — accepting unverified bytes', rel);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = dest + '.new';
      fs.writeFileSync(tmp, buf);
      try { fs.chmodSync(tmp, 0o755); } catch {}
      fs.renameSync(tmp, dest);
      fetched++;
      log('bundle file', rel, buf.length, 'bytes');
    } catch (e) { log('bundle file error', rel, e.message); }
  }
  return { fetched, skipped, total: r.body.files.length, version: r.body.version };
}

// Returns {available, latest, sha256, script_url} (never throws).
async function checkUpdate(cfg) {
  try {
    const r = await hub(cfg, '/api/version');
    if (!r.ok || !r.body || !r.body.version) return { available: false, error: r.body && r.body.error || `HTTP ${r.status}` };
    return { available: semverCmp(r.body.version, VERSION) > 0, latest: r.body.version, sha256: r.body.sha256, script_url: r.body.script_url || '/api/version/script', bundle_url: r.body.bundle_url || '/api/version/bundle' };
  } catch (e) { return { available: false, error: e.message }; }
}

// Download the new script, verify sha256, atomically replace SELF, restart.
async function applyUpdate(cfg, info) {
  const url = (info.script_url.startsWith('http') ? info.script_url : cfg.hub.replace(/\/+$/, '') + info.script_url);
  const r = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
  if (!r.ok) throw new Error(`script download HTTP ${r.status}`);
  const text = await r.text();
  const got = sha256Hex(Buffer.from(text, 'utf8'));
  if (info.sha256 && got !== info.sha256) throw new Error(`sha256 mismatch (got ${got.slice(0, 12)}… expected ${info.sha256.slice(0, 12)}…)`);
  const target = SELF;
  const backup = target + '.bak';
  try { fs.copyFileSync(target, backup); } catch {}
  const tmp = target + '.new';
  fs.writeFileSync(tmp, text);
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, target);
  // the main script is only part of the node: pull the rest (dht.mjs,
  // replica.mjs, vendor/) so a node updated from an older version works
  let bundle = null;
  try { bundle = await syncBundle(cfg); }
  catch (e) { bundle = { error: e.message }; }
  return { version: info.latest, bytes: Buffer.byteLength(text), bundle };
}

// ── changelog ────────────────────────────────────────────────────────────
// CHANGELOG.md ships next to the script (and in the bundle). The hub serves
// it at /api/version/changelog so a node without the file (or checking a
// version it doesn't have yet) can still read the notes.
const CHANGELOG_FILE = path.join(path.dirname(SELF), 'CHANGELOG.md');

// Parse a Keep-a-Changelog markdown into [{version, date, body}] (newest
// first in the file). Section headers: "## [0.7.4] — 2026-12-19" (or "## 0.7.4").
function parseChangelog(md) {
  const out = [];
  let cur = null;
  for (const line of String(md || '').split('\n')) {
    const m = line.match(/^##\s+\[?v?([0-9][0-9A-Za-z.+-]*)\]?(?:\s*[—–-]\s*(.*))?\s*$/);
    if (m) {
      cur = { version: m[1], date: (m[2] || '').trim(), lines: [] };
      out.push(cur);
    } else if (cur) cur.lines.push(line);
  }
  return out.map(s => ({ version: s.version, date: s.date, body: s.lines.join('\n').trim() }));
}

function localChangelog() {
  try { return fs.readFileSync(CHANGELOG_FILE, 'utf8'); } catch { return null; }
}

async function fetchChangelog(cfg) {
  try {
    const r = await fetch(cfg.hub.replace(/\/+$/, '') + '/api/version/changelog', { headers: { 'cache-control': 'no-cache' } });
    if (r.ok) { const t = await r.text(); if (t && t.trim()) return t; }
  } catch {}
  return null;
}

// `datom-maps-node changelog`         all versions (local file, else hub)
// `datom-maps-node changelog 0.7.2`   one version's notes
// Accepts "0.7.2" or "v0.7.2"; also "latest"/"current".
async function cmdChangelog(cfg, args = []) {
  const want = String(args[0] || '').replace(/^v/i, '');
  let md = localChangelog();
  let source = CHANGELOG_FILE;
  if (!md) { md = await fetchChangelog(cfg); source = (cfg.hub || '') + '/api/version/changelog'; }
  if (!md) { console.log(`${C.yellow}no changelog available${C.reset} (not in ${CHANGELOG_FILE} and the hub did not serve it)`); return; }
  const entries = parseChangelog(md);
  if (!entries.length) { console.log(md); return; }
  if (!want || want === 'all') {
    console.log(`${C.gray}${source}${C.reset}\n`);
    console.log(md.split('\n').filter(l => !/^#\s/.test(l)).join('\n').trim());
    return;
  }
  const v = want === 'latest' ? entries[0].version : want === 'current' ? VERSION : want;
  const e = entries.find(x => x.version === v) || entries.find(x => x.version.startsWith(v));
  if (!e) {
    console.log(`${C.yellow}no changelog entry for v${v}${C.reset} ${C.gray}(known: ${entries.map(x => x.version).join(', ')})${C.reset}`);
    return;
  }
  console.log(`${C.bold}datom-maps-node v${e.version}${C.reset}${e.date ? `  ${C.gray}${e.date}${C.reset}` : ''}`);
  console.log(e.body);
}

async function cmdUpdate(cfg) {
  console.log(`${C.bold}checking for updates${C.reset}  ${C.gray}(local v${VERSION})${C.reset}`);
  const info = await checkUpdate(cfg);
  if (info.error) { console.log(`${C.yellow}⚠ could not check: ${info.error}${C.reset}`); return false; }
  if (!info.available) { console.log(`${C.green}✓ up to date (v${VERSION})${C.reset}  ${C.gray}hub: v${info.latest}${C.reset}`); return false; }
  console.log(`${C.cyan}new version available: v${info.latest}${C.reset} (you have v${VERSION})`);
  // show what changed in the new version (from the hub changelog, or the
  // local one if it got here first)
  try {
    const md = await fetchChangelog(cfg) || localChangelog();
    const e = md ? parseChangelog(md).find(x => x.version === info.latest) : null;
    if (e) {
      console.log(`${C.gray}── v${e.version}${e.date ? ' (' + e.date + ')' : ''} ──${C.reset}`);
      console.log(e.body);
      console.log(`${C.gray}──${C.reset}`);
    }
  } catch {}
  const hadPid = pidAlive();
  const out = await applyUpdate(cfg, info);
  console.log(`${C.green}✓ updated to v${out.version}${C.reset} (${out.bytes} bytes; backup at ${SELF}.bak)`);
  if (hadPid) { cmdStop(); await new Promise(r => setTimeout(r, 400)); await cmdStart(cfg); }
  console.log(`${C.gray}restart the menu/CLI to use the new version${C.reset}`);
  return true;
}

async function cmdBundle(cfg) {
  try {
    const b = await syncBundle(cfg, { log: (...a) => console.log(' ', ...a) });
    console.log(`${C.green}✓ bundle synced${C.reset} ${b.fetched} fetched, ${b.skipped} up to date (${b.total} files, hub v${b.version || '?'})`);
    return b;
  } catch (e) { console.log(`${C.red}bundle sync failed: ${e.message}${C.reset}`); return null; }
}

// ────────────────────────────────────────────────────────────────────────
// configuration UI (datom-maps symlink)

function flag(name) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : undefined;
}

async function cmdConfigure(cfg) {
  // Non-interactive: any of --hub / --label / --copy / --heartbeat sets the value
  // directly (no prompts) — handy for scripts and for a fresh clone.
  const fHub = flag('hub'), fLabel = flag('label'), fCopy = flag('copy'), fHb = flag('heartbeat');
  const fDhtPeers = flag('dht-peers'), fDhtPort = flag('dht-port'), fDhtStore = flag('dht-store'), fDhtPublish = flag('dht-publish'), fDhtMaxMb = flag('dht-max-message-bytes');
  const fSyncEnabled = flag('sync-enabled'), fSyncPull = flag('sync-pull-from-peers'), fSyncLimit = flag('sync-peers-limit'), fSyncBatch = flag('sync-pull-batch');
  const fPeerEnabled = flag('peer-enabled'), fPeerHost = flag('peer-host'), fPeerPort = flag('peer-port'), fPeerAddrs = flag('peer-addrs'), fGossipMs = flag('sync-gossip-ms');
  const fStorage = flag('storage');
  if (fStorage !== undefined) {
    const mb = parseStorageMb(fStorage);
    if (Number.isNaN(mb) || mb < 0) { console.log(`${C.red}bad --storage value: ${fStorage}${C.reset} (use e.g. 500, 500MB, 2GB)`); return cfg; }
    cfg = { ...cfg, storage_mb: mb };
    saveConfig(cfg);
    console.log(`${C.green}✓ saved${C.reset}  storage cap ${C.cyan}${mb > 0 ? fmtMb(mb) : 'unlimited'}${C.reset}`);
    return cfg;
  }
  if (fHub !== undefined || fLabel !== undefined || fCopy !== undefined || fHb !== undefined ||
      fDhtPeers !== undefined || fDhtPort !== undefined || fDhtStore !== undefined || fDhtPublish !== undefined || fDhtMaxMb !== undefined ||
      fSyncEnabled !== undefined || fSyncPull !== undefined || fSyncLimit !== undefined || fSyncBatch !== undefined ||
      fPeerEnabled !== undefined || fPeerHost !== undefined || fPeerPort !== undefined || fPeerAddrs !== undefined || fGossipMs !== undefined) {
    cfg = { ...cfg,
      ...(fHub !== undefined ? { hub: fHub } : {}),
      ...(fLabel !== undefined ? { label: fLabel } : {}),
      ...(fCopy !== undefined ? { copy_dir: expandHome(fCopy) } : {}),
      ...(fHb !== undefined ? { heartbeat_ms: Number(fHb) || cfg.heartbeat_ms } : {}),
      ...(fDhtPeers !== undefined ? { dht_peers: fDhtPeers } : {}),
      ...(fDhtPort !== undefined ? { dht_bind_port: Number(fDhtPort) } : {}),
      ...(fDhtStore !== undefined ? { dht_store: expandHome(fDhtStore) } : {}),
      ...(fDhtPublish !== undefined ? { dht_publish: fDhtPublish !== 'false' && fDhtPublish !== '0' } : {}),
      ...(fDhtMaxMb !== undefined ? { dht_max_message_bytes: Number(fDhtMaxMb) } : {}),
      ...(fSyncEnabled !== undefined ? { sync_enabled: fSyncEnabled !== 'false' && fSyncEnabled !== '0' } : {}),
      ...(fSyncPull !== undefined ? { sync_pull_from_peers: fSyncPull !== 'false' && fSyncPull !== '0' } : {}),
      ...(fSyncLimit !== undefined ? { sync_peers_limit: Number(fSyncLimit) } : {}),
      ...(fSyncBatch !== undefined ? { sync_pull_batch: Number(fSyncBatch) } : {}),
      ...(fPeerEnabled !== undefined ? { peer_enabled: fPeerEnabled !== 'false' && fPeerEnabled !== '0' } : {}),
      ...(fPeerHost !== undefined ? { peer_host: fPeerHost } : {}),
      ...(fPeerPort !== undefined ? { peer_port: Number(fPeerPort) } : {}),
      ...(fPeerAddrs !== undefined ? { peer_addrs: fPeerAddrs } : {}),
      ...(fGossipMs !== undefined ? { sync_gossip_ms: Number(fGossipMs) } : {}),
    };
    saveConfig(cfg);
    const st = nodeIdentity(cfg);
    console.log(`${C.green}✓ saved${C.reset}  node ${C.bold}${st.node_id}${C.reset}  hub ${cfg.hub}`);
    return cfg;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  // Line queue so piped stdin works as well as an interactive TTY.
  const lines = [];
  let waiter = null, ended = false;
  rl.on('line', l => { if (waiter) { const w = waiter; waiter = null; w(l); } else lines.push(l); });
  rl.on('close', () => { ended = true; if (waiter) { const w = waiter; waiter = null; w(''); } });
  const ask = (q, def) => new Promise(res => {
    process.stdout.write(`${q} [${def}]: `);
    if (lines.length) return res((lines.shift() || '').trim() || def);
    if (ended) return res(def);
    waiter = l => res((l || '').trim() || def);
  });

  console.log(`\n${C.bold}${C.magenta}datom.maps-node — configuration${C.reset}\n`);
  const hub = await ask('Hub URL', cfg.hub);
  const label = await ask('Node label', cfg.label);
  const copy = await ask('Datom copy dir (blank = none)', cfg.copy_dir || '');
  const hb = await ask('Heartbeat ms', String(cfg.heartbeat_ms));
  const stStr = await ask('Storage cap for the replica (e.g. 2GB; 0/blank = unlimited)', Number(cfg.storage_mb) > 0 ? fmtMb(Number(cfg.storage_mb)) : '0');
  const syncEnabled = await ask('Sync enabled? (true/false)', String(cfg.sync_enabled !== false));
  const syncPull = await ask('Pull missing segments from peers? (true/false)', String(cfg.sync_pull_from_peers !== false));
  const syncLimit = await ask('Sync peers limit', String(cfg.sync_peers_limit));
  const syncBatch = await ask('Sync pull batch size', String(cfg.sync_pull_batch));
  const dhtPeers = await ask('DHT bootstrap peers host:port,host:port (blank = solo)', cfg.dht_peers || '');
  const dhtPort = await ask('DHT UDP port', String(cfg.dht_bind_port));
  const dhtPublish = await ask('DHT publish? (true/false)', String(cfg.dht_publish !== false));
  const peerEnabled = await ask('Peer endpoint enabled? (true/false)', String(cfg.peer_enabled !== false));
  const peerHost = await ask('Peer bind host', cfg.peer_host);
  const peerPort = await ask('Peer TCP port', String(cfg.peer_port));
  const peerAddrs = await ask('Peer addresses host:port,host:port (tailnet first; blank = none)', cfg.peer_addrs || '');
  const gossipMs = await ask('Gossip sync interval ms', String(cfg.sync_gossip_ms));
  cfg = { ...cfg, hub, label, copy_dir: expandHome(copy), heartbeat_ms: Number(hb) || 20000,
          storage_mb: Number.isNaN(parseStorageMb(stStr)) ? (Number(cfg.storage_mb) || 0) : parseStorageMb(stStr),
          sync_enabled: !(syncEnabled === 'false' || syncEnabled === '0'),
          sync_pull_from_peers: !(syncPull === 'false' || syncPull === '0'),
          sync_peers_limit: Number(syncLimit) || cfg.sync_peers_limit,
          sync_pull_batch: Number(syncBatch) || cfg.sync_pull_batch,
          dht_peers: dhtPeers, dht_bind_port: Number(dhtPort) || 8794, dht_publish: !(dhtPublish === 'false' || dhtPublish === '0'),
          peer_enabled: !(peerEnabled === 'false' || peerEnabled === '0'),
          peer_host: peerHost || '0.0.0.0',
          peer_port: Number(peerPort) || 8790,
          peer_addrs: peerAddrs,
          sync_gossip_ms: Number(gossipMs) || 30000 };
  saveConfig(cfg);
  const st = nodeIdentity(cfg);
  console.log(`\n${C.green}✓ saved${C.reset}  ${C.gray}${CONFIG_FILE}${C.reset}`);
  console.log(`  node id  ${C.bold}${st.node_id}${C.reset}`);
  console.log(`  hub      ${cfg.hub}`);
  rl.close();
  return cfg;
}

// ────────────────────────────────────────────────────────────────────────
// manage datoms (sync / offer / clear)

async function cmdDatoms(cfg) {
  const s = copyStats(cfg.copy_dir);
  console.log(`\n${C.bold}manage datoms${C.reset}`);
  if (!s) console.log(`${C.gray}  no local copy${C.reset}`);
  else console.log(`  ${C.green}${s.datoms}${C.reset} datoms · ${s.segments} segments · ${(s.bytes / 1e6).toFixed(1)} MB · head ${String(s.head).slice(0, 20)}…`);

  const { ask, close } = prompter();
  try {
    const opt = await ask(
      `\n  ${C.cyan}1${C.reset} download from hub   ${C.cyan}2${C.reset} offer to hub (fallback)   ${C.cyan}3${C.reset} clear local copy   ${C.cyan}4${C.reset} back\n> `);
    if (opt === '1') {
      const dir = await ask(`  destination dir`, cfg.copy_dir || path.join(HOME, 'datoms'));
      const dest = expandHome(dir || cfg.copy_dir || path.join(HOME, 'datoms'));
      close();
      await runSync(cfg, dest);
      if (!cfg.copy_dir) { cfg.copy_dir = dest; saveConfig(cfg); }
      return;
    }
    if (opt === '2') { close(); await offerToHub(cfg, s); return; }
    if (opt === '3') {
      if (s && cfg.copy_dir) {
        const ok = await ask(`  delete ${cfg.copy_dir}? type yes`, '');
        if (ok === 'yes') { fs.rmSync(cfg.copy_dir, { recursive: true, force: true }); console.log('  cleared'); }
        else console.log('  cancelled');
      }
      close();
      return;
    }
  } finally { close(); }
}

// Shared line prompter (works on a TTY and on piped stdin; closed stdin ends
// the prompt instead of hanging).
let _prompter = null;
function prompter() {
  if (_prompter) return _prompter;
  if (onboarding) { _prompter = onboarding.makePrompter(process.stdin, process.stdout); return _prompter; }
  // Fallback for a node whose bundle is incomplete (no onboarding.mjs):
  // minimal queue-based prompter with the same shape.
  const lines = [];
  let waiter = null, ended = false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('line', (l) => { if (waiter) { const w = waiter; waiter = null; w(l); } else lines.push(l); });
  rl.on('close', () => { ended = true; if (waiter) { const w = waiter; waiter = null; w(''); } });
  const ask = (q, def = '') => new Promise((res) => {
    process.stdout.write(`${q}${def ? ` [${def}]` : ''}: `);
    if (lines.length) return res((lines.shift() || '').trim() || def);
    if (ended) return res(def);
    waiter = (l) => res((l || '').trim() || def);
  });
  _prompter = { ask, yes: async (q, d = true) => { const a = (await ask(q, d ? 'y' : 'n')).toLowerCase(); return a === 'y' || a === 'yes'; }, close: () => rl.close() };
  return _prompter;
}

function runSync(cfg, dest) {
  return new Promise((resolve) => {
    const sync = path.join(path.dirname(SELF), 'datom-sync.mjs');
    // If a sibling datom-sync.mjs exists use it; otherwise instruct.
    if (fs.existsSync(sync)) {
      const args = ['--out', dest, '--source', cfg.hub.replace(/\/+$/, '') + '/api'];
      if (process.env.DATOM_SYNC_LIMIT) args.push('--limit', process.env.DATOM_SYNC_LIMIT);
      const p = spawn(process.execPath, [sync, ...args], { stdio: 'inherit' });
      p.on('exit', () => resolve());
    } else {
      console.log(`  ${C.yellow}datom-sync.mjs not found next to this install — copy it from the datom-maps repo${C.reset}`);
      resolve();
    }
  });
}

async function offerToHub(cfg, s) {
  const st = nodeIdentity(cfg);
  if (!s) { console.log('  nothing to offer'); return; }
  try {
    const n = await offerPlaces(cfg, st, s.head);
    console.log(`  ${C.green}✓ offered ${n} places${C.reset}`);
  } catch (e) { console.log(`  ${C.red}offer failed: ${e.message}${C.reset}`); }
}

// Rename this node: the label shown on the hub's /nodes page.
async function cmdRename(cfg) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = q => new Promise(res => rl.question(q, a => res(a.trim())));
  const cur = cfg.label || os.hostname();
  const a = await ask(`node name [${cur}]: `);
  rl.close();
  const name = (onboarding ? onboarding.cleanName(a) : a.trim()) || cur;
  cfg = { ...cfg, label: name };
  saveConfig(cfg);
  nodeIdentity(cfg);
  console.log(`${C.green}✓${C.reset} node is now ${C.bold}${name}${C.reset} ${C.gray}(${nodeIdentity(cfg).node_id})${C.reset}`);
  console.log(`${C.gray}  the hub shows the new name on the next hello (start/restart)${C.reset}`);
  return cfg;
}

// ────────────────────────────────────────────────────────────────────────
// onboarding (first run) — see onboarding.mjs

function onboardingApi(cfg) {
  return {
    cfg,
    configFile: CONFIG_FILE,
    selfDir: path.dirname(SELF),
    defaults: { hub: defaultConfig().hub, copyDir: path.join(HOME, 'datoms'), label: os.hostname() },
    save: (next) => { saveConfig(next); return next; },
    identity: (c) => nodeIdentity(c),
    ping: async (c) => { try { const r = await hub(c, '/health'); return r.ok; } catch { return false; } },
    start: async (c) => { await cmdStart(c); },
  };
}

// `datom-maps-node sync` — build the copy manifest (via sync-manifest.mjs) and
// optionally materialize + announce it on the DHT. Local-only and safe when the
// bundle is incomplete (no sync-manifest.mjs) or the bridge is missing
// (Node < 22 / dht.mjs absent): it degrades instead of throwing.
async function cmdSync(cfg) {
  const s = copyStats(cfg.copy_dir);
  if (!s) {
    console.log(`${C.yellow}no local copy to manifest${C.reset} — set copy_dir (downloaded via \`datoms\`) first`);
    return;
  }

  let syncMan = null;
  try { syncMan = await import('./sync-manifest.mjs'); } catch { /* module not present yet (bundle sync) */ }

  let manifest = null;
  try {
    manifest = syncMan
      ? syncMan.buildManifest(cfg.copy_dir, { head: s.head, shards: cfg.shards || 16 })
      : { format: 'datom-copy-manifest', version: 1, head: s.head, count: s.datoms, generated_at: new Date().toISOString(), segments: {} };
  } catch (e) {
    console.log(`${C.yellow}manifest build failed: ${e.message}${C.reset} (local summary only)`);
  }

  const segCount = manifest && manifest.segments ? Object.keys(manifest.segments).length : s.segments;
  const shardN = cfg.shards || 16;
  console.log(`${C.bold}copy manifest${C.reset}`);
  console.log(`  head       ${C.cyan}${String(s.head || '(none)').slice(0, 28)}${s.head ? '…' : ''}${C.reset}`);
  if (!syncMan) console.log(`  ${C.gray}sync-manifest.mjs not present — full manifest unavailable (run \`bundle\`)${C.reset}`);
  console.log(`  segments   ${C.green}${segCount}${C.reset}   ${C.gray}shards ${shardN}${C.reset}`);
  if (manifest && manifest.segments) {
    const ids = Object.keys(manifest.segments).slice(0, 3);
    for (const id of ids) console.log(`             ${C.gray}${id} → shard ${manifest.segments[id]}${C.reset}`);
    if (ids.length < segCount) console.log(`             ${C.gray}… ${segCount - ids.length} more${C.reset}`);
  }

  // Materialize + announce the manifest root when both the bridge and a peer
  // are configured; otherwise report local-only. Never breaks on any error.
  const peers = dht ? (dht.parsePeers(cfg.dht_peers) || []) : [];
  if (!dht || !dht.bridge() || !peers.length || !manifest) {
    const why = !manifest ? 'no manifest' : !dht ? 'dht.mjs missing (Node < 22 bundle)' : !dht.bridge() ? (dht.bridgeError() || 'bridge unavailable') : 'no DHT peers (solo)';
    console.log(`  ${C.gray}p2p: local only — ${why}${C.reset}`);
    return;
  }
  try {
    const h = dht.open(cfg);
    if (!h) { console.log(`  ${C.gray}p2p: could not open DHT store (local only)${C.reset}`); return; }
    try {
      const root = syncMan && typeof syncMan.publishManifest === 'function'
        ? syncMan.publishManifest(manifest, (json) => dht.serveSegment(h.handle, json))
        : dht.serveSegment(h.handle, JSON.stringify(manifest));
      if (root) console.log(`  ${C.green}✓ published${C.reset}  blake3 root ${C.cyan}${root}${C.reset}`);
      else console.log(`  ${C.yellow}p2p publish returned no address${C.reset}`);
    } finally { dht.close(h.handle); }
  } catch (e) {
    console.log(`  ${C.yellow}p2p publish failed: ${e.message}${C.reset} — ${C.gray}manifest built locally only${C.reset}`);
  }
}

// `datom-maps-node manifest` (menu: f) — build the copy manifest (v2 stable
// content address when available, else v1) and print a human summary. Local-only
// and non-throwing: degrades gracefully when the bundle is incomplete (no
// sync-manifest.mjs / peer-client.mjs) instead of breaking.
async function cmdManifest(cfg) {
  const s = copyStats(cfg.copy_dir);
  try {
    let syncMan = null;
    try { syncMan = await import('./sync-manifest.mjs'); } catch { /* module not present yet */ }
    let peerClient = null;
    try { peerClient = await import('./peer-client.mjs'); } catch { /* module not present yet */ }

    const st = nodeIdentity(cfg);
    const nodeId = st.node_id;
    const peerAddrs = peerClient && typeof peerClient.peerAddrs === 'function'
      ? (peerClient.peerAddrs(cfg) || [])
      : [];
    const shards = cfg.shards || 16;

    let manifest = null, version = null, format = null;
    if (syncMan && typeof syncMan.buildManifestV2 === 'function') {
      try {
        manifest = syncMan.buildManifestV2(cfg.copy_dir, { head: s ? s.head : '', nodeId, peerAddrs, shards });
        format = manifest && manifest.format;
        version = manifest && manifest.version;
      } catch (e) {
        console.log(`${C.yellow}manifest v2 build failed: ${e.message}${C.reset} (falling back to v1)`);
      }
    }
    if (!manifest) {
      if (syncMan && typeof syncMan.buildManifest === 'function') {
        manifest = syncMan.buildManifest(cfg.copy_dir, { head: s ? s.head : '', shards });
        format = manifest && manifest.format;
        version = manifest && manifest.version;
      } else {
        // neither v2 nor v1 available: still print a minimal summary.
        manifest = s
          ? { format: 'datom-copy-manifest', version: 1, head: s.head, count: s.datoms, generated_at: new Date().toISOString(), segments: {} }
          : null;
        format = manifest && manifest.format;
        version = manifest && manifest.version;
      }
    }

    console.log(`${C.bold}copy manifest${C.reset}`);
    if (!syncMan) console.log(`  ${C.yellow}sync-manifest.mjs missing${C.reset} — ${C.gray}run \`bundle\` to pull it${C.reset}`);

    const segCount = manifest && manifest.segments ? Object.keys(manifest.segments).length : (s ? s.segments : 0);
    console.log(`  format      ${C.cyan}${format || '(none)'}${C.reset}`);
    console.log(`  version     ${C.cyan}${version != null ? version : '(none)'}${C.reset}`);
    console.log(`  head        ${C.cyan}${String((manifest && manifest.head) || (s && s.head) || '(none)').slice(0, 28)}${((manifest && manifest.head) || (s && s.head)) ? '…' : ''}${C.reset}`);
    console.log(`  segments    ${C.green}${segCount}${C.reset}   ${C.gray}shards ${shards}${C.reset}`);
    console.log(`  node_id     ${C.cyan}${nodeId}${C.reset}`);
    console.log(`  peer_addrs  ${peerAddrs.length ? peerAddrs.map(a => `${C.cyan}${a}${C.reset}`).join(', ') : C.gray + '(none)' + C.reset}`);
  } catch (e) {
    console.log(`${C.red}manifest error: ${e.message}${C.reset}`);
  }
}

// `datom-maps-node send <file>` — content-address a file into d5 fragments,
// record a local sync fact, and (when the peer transport is available) serve
// the fragments via peer-server so the gossip loop distributes them.
// `send --junk <size>` (e.g. `send --junk 5MB`) skips the file and generates a
// deterministic junk buffer. blob.mjs / ledger.mjs / peer-server.mjs are loaded
// dynamically so a node whose bundle lacks them degrades instead of throwing.
async function cmdSend(cfg, args = []) {
  const arg = args[0];

  let blob = null, ledger = null;
  try { blob = await import('./blob.mjs'); } catch { /* module not present yet */ }
  try { ledger = await import('./ledger.mjs'); } catch { /* module not present yet */ }

  // --junk <size> → generate deterministic bytes instead of reading a file.
  let buf = null, label = '';
  if (arg === '--junk') {
    const sizeStr = args[1];
    if (!sizeStr) {
      console.log(`usage: datom-maps-node send --junk <size>   ${C.gray}(e.g. 5MB, 1MB, 64KB)${C.reset}`);
      return;
    }
    // parseStorageMb returns MEGABYTES; makeJunk takes BYTES, so convert.
    const mb = parseStorageMb(sizeStr);
    if (Number.isNaN(mb) || mb <= 0) {
      console.log(`${C.red}bad --junk size: ${sizeStr}${C.reset} ${C.gray}(use e.g. 5MB, 1MB, 64KB)${C.reset}`);
      return;
    }
    const bytes = mb * 1024 * 1024;
    if (!blob || typeof blob.makeJunk !== 'function') {
      console.log(`${C.yellow}blob.mjs missing${C.reset} — ${C.gray}run \`bundle\` to pull it${C.reset}`);
      return;
    }
    buf = blob.makeJunk(bytes);
    label = `junk ${sizeStr} (${bytes} bytes)`;
  } else {
    if (!arg) {
      console.log(`usage: datom-maps-node send <file>   ${C.gray}(or send --junk <size>)${C.reset}`);
      return;
    }
    const p = path.resolve(arg);
    let st;
    try { st = fs.statSync(p); } catch {
      console.log(`${C.red}file not found: ${arg}${C.reset}`);
      return;
    }
    if (!st.isFile()) {
      console.log(`${C.red}not a file: ${arg}${C.reset}`);
      return;
    }
    try { buf = fs.readFileSync(p); } catch (e) {
      console.log(`${C.red}could not read ${arg}: ${e.message}${C.reset}`);
      return;
    }
    label = `${arg} (${buf.length} bytes)`;
  }

  if (!blob || typeof blob.chunkBlob !== 'function') {
    console.log(`${C.yellow}blob.mjs missing${C.reset} — ${C.gray}run \`bundle\` to pull it${C.reset}`);
    return;
  }

  let chunked;
  try { chunked = await blob.chunkBlob(buf); } catch (e) {
    console.log(`${C.red}chunkBlob failed: ${e.message}${C.reset}`);
    return;
  }
  const root = chunked && chunked.root;
  const fragments = (chunked && Array.isArray(chunked.fragments) && chunked.fragments) || [];
  console.log(`${C.bold}send${C.reset}  ${C.cyan}${label}${C.reset}`);
  console.log(`  fragments  ${C.green}${fragments.length}${C.reset}`);
  console.log(`  root       ${C.cyan}${String(root || '(none)')}${C.reset}`);

  // Record a local sync fact (append-only; ledger is observability — never a
  // hard dependency, so every failure is swallowed).
  if (ledger && typeof ledger.appendLedger === 'function') {
    try {
      const st = nodeIdentity(cfg);
      const ledgerDir = path.join(HOME, 'ledger');
      const tuples = typeof ledger.encodeSyncEvent === 'function'
        ? ledger.encodeSyncEvent({ nodeId: st.node_id, segment: root || '', file: root || '', fromNode: st.node_id, fromAddr: '', size: buf.length, verified: true, ts: Math.floor(Date.now() / 1000) })
        : null;
      if (tuples) ledger.appendLedger(ledgerDir, tuples);
      // Also push the fact to the hub's shared ledger so it lands in the
      // network-wide nodes-events.d5.jsonl (best-effort; never throws).
      try {
        if (tuples && typeof ledger.postSyncEvent === 'function') {
          ledger.postSyncEvent(cfg, tuples, { log: () => {} });
        }
      } catch { /* hub post is best-effort */ }
    } catch { /* ledger is best-effort */ }
  } else {
    console.log(`  ${C.gray}ledger.mjs missing — local sync fact not recorded${C.reset}`);
  }

  // Serve via peer-server: materialize each fragment into copy_dir/segments/
  // (file named by its 64-hex content address) so the gossip loop picks the
  // segments up and distributes them. Requires a copy_dir + peer transport.
  const peerOk = peerEnabled(cfg) && cfg.copy_dir && !!(dht);
  if (!peerOk) {
    console.log(`  ${C.gray}peer transport unavailable — enable peer_enabled (and set copy_dir) to distribute${C.reset}`);
    return;
  }
  if (!fragments.length) {
    console.log(`  ${C.gray}no fragments to serve${C.reset}`);
    return;
  }
  try {
    let peerServer = null;
    try { peerServer = await import('./peer-server.mjs'); } catch { /* not present yet */ }
    if (!peerServer || typeof peerServer.handleSegment !== 'function') {
      console.log(`  ${C.gray}peer-server.mjs missing — write fragments locally but cannot serve${C.reset}`);
    }
    const segDir = path.join(cfg.copy_dir, 'segments');
    fs.mkdirSync(segDir, { recursive: true });
    let written = 0, skipped = 0;
    for (const frag of fragments) {
      // key is the content address: `blake3-<64hex>` — the segment file on disk
      // is named by the bare 64-hex (peer-server's segments/<hex>.json layout).
      let hex = String((frag && frag.key) || '');
      hex = hex.replace(/^blake3-/, '');
      if (!/^[0-9a-f]{64}$/.test(hex)) continue;
      const target = path.join(segDir, `${hex}.json`);
      if (fs.existsSync(target)) { skipped++; continue; }
      // The fragment carries base64 bytes; write them raw so handleSegment can
      // serve the exact segment. If no base64, fall back to the raw key only.
      let body = null;
      if (frag && typeof frag.base64 === 'string' && frag.base64) {
        try { body = Buffer.from(frag.base64, 'base64'); } catch { body = null; }
      }
      if (body == null) body = Buffer.from(String(hex), 'utf8');
      const tmp = path.join(segDir, `.${hex}.json.tmp`);
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, target);
      written++;
    }
    console.log(`  served     ${C.green}${written}${C.reset} fragments written to segments/${C.gray} (${skipped} already present)${C.reset}`);

    // Also persist the blob layer: a compressed full copy + an ordered manifest
    // so any node can reassemble the whole file from its root via /blob/<root>.
    if (blob && typeof blob.writeBlob === 'function') {
      try {
        const contentType = guessContentType(arg, buf);
        const wb = await blob.writeBlob(cfg.copy_dir, buf, { name: arg === '--junk' ? 'junk' : path.basename(arg), contentType });
        console.log(`  full copy  ${C.cyan}${path.basename(wb.fullCopyPath)}${C.reset} ${C.gray}(${wb.bytes}->${fs.statSync(wb.fullCopyPath).size} gz)${C.reset}`);
        console.log(`  manifest   ${C.cyan}${path.basename(wb.manifestPath)}${C.reset}`);
        console.log(`  temp url   ${C.bold}http://<peer>/blob/${wb.root}${C.reset}`);
      } catch (e) {
        console.log(`  ${C.yellow}blob persistence failed: ${e.message}${C.reset}`);
      }
    }
  } catch (e) {
    console.log(`  ${C.yellow}materialize fragments failed: ${e.message}${C.reset}`);
  }
}

// Guess a content-type for a blob before it's fragmented, so /blob/<root> can
// serve it with the right MIME (image/jpeg etc.). Falls back to octet-stream.
function guessContentType(arg, buf) {
  const ext = typeof arg === 'string' ? arg.split('.').pop().toLowerCase() : '';
  const map = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', avif: 'image/avif',
    txt: 'text/plain; charset=utf-8', json: 'application/json', html: 'text/html',
    pdf: 'application/pdf', mp4: 'video/mp4', mp3: 'audio/mpeg',
  };
  if (map[ext]) return map[ext];
  // Fall back to magic-byte sniffing for common image formats.
  if (buf && buf.length >= 4) {
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  }
  return 'application/octet-stream';
}

// `datom-maps-node ledger [--since ts] [--type sync]` — read the local ledger
// (sync facts) and print each line human-readable, or filter to `--type sync`.
async function cmdLedger(cfg, args = []) {
  let ledger = null;
  try { ledger = await import('./ledger.mjs'); } catch { /* module not present yet */ }
  if (!ledger || typeof ledger.readLedger !== 'function') {
    console.log(`${C.yellow}ledger.mjs missing${C.reset} — ${C.gray}run \`bundle\` to pull it${C.reset}`);
    return;
  }
  const since = (() => {
    const i = args.indexOf('--since');
    if (i >= 0 && args[i + 1] !== undefined) { const n = Number(args[i + 1]); return Number.isFinite(n) ? n : 0; }
    return 0;
  })();
  const type = (() => {
    const i = args.indexOf('--type');
    return i >= 0 && args[i + 1] !== undefined ? String(args[i + 1]) : undefined;
  })();
  const st = nodeIdentity(cfg);
  const ledgerDir = path.join(HOME, 'ledger');
  let res;
  try { res = ledger.readLedger(ledgerDir, { since, type }); } catch (e) {
    console.log(`${C.red}could not read ledger: ${e.message}${C.reset} ${C.gray}(${ledgerDir})${C.reset}`);
    return;
  }
  const lines = (res && Array.isArray(res.lines) && res.lines) || [];
  console.log(`${C.bold}ledger${C.reset}  ${C.cyan}${st.node_id}${C.reset}  ${C.gray}${ledgerDir}${C.reset}`);
  if (type) console.log(`  ${C.gray}filter type=${type}${C.reset}`);
  if (since > 0) console.log(`  ${C.gray}since ${since}${C.reset}`);
  if (!lines.length) {
    console.log(`  ${C.gray}(no entries${type ? ' for type=' + type : ''}${since ? ' since ' + since : ''})${C.reset}`);
    return;
  }
  for (const line of lines) {
    // A line is one JSON array of d5 5-tuples for one event; print a readable
    // summary of its type/segment/file when parseable, else the raw line.
    let arr = line;
    try { if (typeof line === 'string') arr = JSON.parse(line); } catch { /* keep raw */ }
    if (Array.isArray(arr)) {
      const d = {};
      for (const t of arr) {
        if (Array.isArray(t) && t.length >= 3) {
          const k = String(t[1]);
          if (k === 'event/type' || k === 'event/ts' || k === 'event/node' || k === 'sync/segment' || k === 'sync/file' || k === 'sync/from_node' || k === 'sync/size') d[k] = t[2];
        }
      }
      const ts = d['event/ts'] != null ? new Date(Number(d['event/ts'])).toISOString() : '—';
      const bits = [
        ts,
        d['event/type'] || '(line)',
        d['event/node'] || '',
        d['sync/segment'] ? `seg ${String(d['sync/segment']).slice(0, 20)}…` : '',
        d['sync/file'] ? `file ${String(d['sync/file']).slice(0, 20)}…` : '',
        d['sync/size'] != null ? `${d['sync/size']}B` : '',
      ].filter(Boolean);
      console.log(`  ${bits.join('  ')}`);
    } else {
      console.log(`  ${String(line)}`);
    }
  }
}

async function runOnboarding(cfg) {
  if (!onboarding) {
    // Old install without onboarding.mjs: fall back to the plain config UI.
    console.log(`${C.yellow}onboarding module not present (onboarding.mjs) — run \`datom-maps-node bundle\` to pull it${C.reset}`);
    return await cmdConfigure(cfg);
  }
  const { ask, yes, close } = onboarding.makePrompter(process.stdin, process.stdout);
  try {
    const out = await onboarding.onboard(onboardingApi(cfg), { ask, yes, close });
    cfg = { ...cfg, ...out, onboarded: true };
    saveConfig(cfg);
    // refresh node.json so the label lands in state too
    nodeIdentity(cfg);
    return cfg;
  } finally { close(); }
}

// ────────────────────────────────────────────────────────────────────────
// interactive menu

function banner() {
  console.log(C.cyan + ART + C.reset);
  console.log(`${C.gray}   outbound-only node client · no ports · ${os.hostname()}${C.reset}\n`);
}

function menuHeader(cfg) {
  const st = nodeIdentity(cfg);
  const pid = pidAlive();
  const s = copyStats(cfg.copy_dir);
  const name = st.label || os.hostname();
  console.log(`  ${C.bold}${C.cyan}${name}${C.reset} ${C.gray}·${C.reset} ${st.node_id} ${C.gray}·${C.reset} ${pid ? `${C.green}running${C.reset}` : `${C.gray}stopped${C.reset}`}`);
  const copy = s ? `${C.green}${s.datoms}${C.reset} datoms ${C.gray}(${s.segments} segments, ${(s.bytes / 1e6).toFixed(1)} MB)${C.reset}` : `${C.gray}no copy yet${C.reset}`;
  console.log(`  ${C.gray}copy${C.reset} ${copy}${s ? ` ${C.gray}${s.head ? '· head ' + String(s.head).slice(0, 12) + '…' : ''}${C.reset}` : ''}`);
  console.log(`  ${C.gray}storage${C.reset} ${storageLine(cfg)}`);
}

// `S` in the menu: set the storage cap (affects the node's shard share).
async function askStorageCap(cfg, ask) {
  const cur = Number(cfg.storage_mb) || 0;
  const def = cur > 0 ? (cur >= 1024 ? (cur / 1024).toFixed(cur % 1024 ? 1 : 0) + 'GB' : cur + 'MB') : '0';
  console.log(`\n  ${C.bold}storage cap${C.reset} ${C.gray}— how much disk this node may use for the replica.${C.reset}`);
  console.log(`  ${C.gray}A bigger cap earns a bigger share of the active map data (the hub weights shard assignment by it).${C.reset}`);
  const a = await ask(`  cap (e.g. 2GB, 500MB, 0 = unlimited) [${def}]: `);
  const mb = parseStorageMb(a || def);
  if (Number.isNaN(mb)) { console.log(`  ${C.yellow}not a size — try 500MB, 2GB or 0${C.reset}`); return cfg; }
  cfg = { ...cfg, storage_mb: mb };
  saveConfig(cfg);
  console.log(`  ${C.green}✓ storage cap ${mb > 0 ? fmtMb(mb) : 'unlimited'}${C.reset} ${C.gray}(restart the node to report it to the hub)${C.reset}`);
  return cfg;
}

async function menu(cfg) {
  banner();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let closed = false;
  rl.on('close', () => { closed = true; });
  const ask = q => new Promise(res => {
    if (closed) return res('0');
    rl.question(q, a => res(a.trim()));
  });
  for (;;) {
    console.clear?.();
    banner();
    menuHeader(cfg);
    console.log(`\n${C.bold} run${C.reset}
  ${C.cyan}s${C.reset}  start ${C.gray}· start the daemon${C.reset}
  ${C.cyan}x${C.reset}  stop  ${C.gray}· stop the daemon${C.reset}
  ${C.cyan}r${C.reset}  restart

${C.bold} data${C.reset}
  ${C.cyan}d${C.reset}  datoms ${C.gray}· download / offer / clear the map copy${C.reset}
  ${C.cyan}h${C.reset}  dht    ${C.gray}· dao.jing.dht status${C.reset}
  ${C.cyan}b${C.reset}  bundle ${C.gray}· sync the node bundle from the hub${C.reset}
  ${C.cyan}y${C.reset}  sync   ${C.gray}· build + publish the copy manifest${C.reset}
  ${C.cyan}f${C.reset}  manifest ${C.gray}· build the copy manifest (v2) + summary${C.reset}
  ${C.cyan}e${C.reset}  send   ${C.gray}· content-address a file into fragments${C.reset}
  ${C.cyan}L${C.reset}  ledger ${C.gray}· read the local sync ledger${C.reset}

${C.bold} node${C.reset}
  ${C.cyan}n${C.reset}  name   ${C.gray}· rename this node${C.reset}
  ${C.cyan}m${C.reset}  metrics ${C.gray}· local state snapshot: copy, replica, dht, storage${C.reset}
  ${C.cyan}w${C.reset}  setup  ${C.gray}· re-run onboarding${C.reset}
  ${C.cyan}c${C.reset}  config ${C.gray}· hub, key settings${C.reset}
  ${C.cyan}S${C.reset}  storage ${C.gray}· how much disk the node may use (affects contribution)${C.reset}
  ${C.cyan}p${C.reset}  ping
  ${C.cyan}P${C.reset}  peers  ${C.gray}· DHT peers: ip:port, node id, state${C.reset}
  ${C.cyan}u${C.reset}  update ${C.gray}· check the hub for a new version${C.reset}
  ${C.cyan}g${C.reset}  changelog ${C.gray}· what changed (changelog [version])${C.reset}
  ${C.cyan}i${C.reset}  info   ${C.gray}· status + last log lines${C.reset}
  ${C.cyan}q${C.reset}  quit`);
    // The ask promise can reject if readline throws while the interface is
    // being torn down on close (the resolved-elsewhere handler only fires when
    // `closed` was already set before the question). Let a rejection quit
    // rather than crash the loop.
    const c = await ask('> ').catch(() => 'q');
    if (c === 'q' || c === '0' || c === '') break;
    try {
      if (c === 's' || c === '1') await cmdStart(cfg);
      else if (c === 'x' || c === '2') cmdStop();
      else if (c === 'r' || c === '3') await cmdRestart(cfg);
      else if (c === 'd' || c === '6') await cmdDatoms(cfg);
      else if (c === 'h' || c === '9') await cmdDht(cfg, []);
      else if (c === 'b') await cmdBundle(cfg);
      else if (c === 'y') { await cmdSync(cfg); await ask('\n[enter] '); }
      else if (c === 'f') { await cmdManifest(cfg); await ask('\n[enter] '); }
      else if (c === 'e') {
        const p = await ask('  file (or --junk 5MB): ').catch(() => '');
        if (p) await cmdSend(cfg, p.split(/\s+/).filter(Boolean));
        await ask('\n[enter] ');
      }
      else if (c === 'L') { await cmdLedger(cfg, []); await ask('\n[enter] '); }
      else if (c === 'n') cfg = await cmdRename(cfg);
      else if (c === 'm') { cmdMetrics(cfg); await ask('\n[enter] '); }
      else if (c === 'w') { cfg = await runOnboarding(cfg); }
      else if (c === 'c' || c === '4') cfg = await cmdConfigure(cfg);
      else if (c === 'p' || c === '5') await cmdPing(cfg);
      else if (c === 'P') { await cmdPeers(cfg); await ask('\n[enter] '); }
      else if (c === 'S') { cfg = await askStorageCap(cfg, ask); await ask('\n[enter] '); }
      else if (c === 'u' || c === '8') await cmdUpdate(cfg);
      else if (c === 'g') { await cmdChangelog(cfg, []); await ask('\n[enter] '); }
      else if (c === 'i' || c === '7') { cmdStatus(cfg); console.log(); cmdLogs(); await ask('\n[enter] '); }
      else console.log(`${C.gray}?${C.reset}`);
    } catch (e) { console.log(`${C.red}error: ${e.message}${C.reset}`); }
  }
  rl.close();
}

// ────────────────────────────────────────────────────────────────────────
// entry

const argv = process.argv.slice(2);
let cfg = loadConfig();
// Invoked through the `datom-maps` symlink or with `configure`/`config`, or
// with no args from the symlink -> the configuration UI.
const invokedAs = path.basename(process.argv[1] || '');
const isConfigUi = invokedAs === 'datom-maps' || invokedAs === 'datom-maps.mjs';

if (argv.includes('--daemon')) {
  const st = nodeIdentity(cfg);
  daemonLoop(cfg, st);
} else {
  const cmd = argv[0];
  // A node that has never been onboarded goes straight into onboarding when
  // invoked without a command — that is the first thing a new install sees.
  const needsOnboarding = !cfg.onboarded;
  if (isConfigUi && (!cmd || cmd === 'configure')) { banner(); await cmdConfigure(cfg); }
  else if (cmd === 'onboard' || cmd === 'onboarding' || cmd === 'setup') { banner(); cfg = await runOnboarding(cfg); }
  else if (cmd === 'name' || cmd === 'rename') cfg = await cmdRename(cfg);
  else if (!cmd && needsOnboarding && process.stdin.isTTY) cfg = await runOnboarding(cfg);
  else if (cmd === 'start') await cmdStart(cfg);
  else if (cmd === 'stop') cmdStop();
  else if (cmd === 'restart') await cmdRestart(cfg);
  else if (cmd === 'configure' || cmd === 'config') await cmdConfigure(cfg);
  else if (cmd === 'ping') await cmdPing(cfg);
  else if (cmd === 'datoms') await cmdDatoms(cfg);
  else if (cmd === 'dht') await cmdDht(cfg, argv.slice(1));
  else if (cmd === 'peers') await cmdPeers(cfg);
  else if (cmd === 'bundle') await cmdBundle(cfg);
  else if (cmd === 'sync') await cmdSync(cfg);
  else if (cmd === 'manifest') await cmdManifest(cfg);
  else if (cmd === 'send') await cmdSend(cfg, argv.slice(1));
  else if (cmd === 'ledger') await cmdLedger(cfg, argv.slice(1));
  else if (cmd === 'status') cmdStatus(cfg);
  else if (cmd === 'metrics') cmdMetrics(cfg);
  else if (cmd === 'logs') cmdLogs();
  else if (cmd === 'update' || cmd === 'upgrade') await cmdUpdate(cfg);
  else if (cmd === 'changelog' || cmd === 'changes' || cmd === 'whatsnew') await cmdChangelog(cfg, argv.slice(1));
  else if (cmd === 'version') console.log(`datom-maps-node v${VERSION}`);
  else if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(ART);
    console.log(`\nusage: datom-maps-node <command>

  onboard        first-run wizard: name the node, get a map copy, register
  start          start the node daemon
  stop           stop it
  restart        stop + start
  status         node, copy and dht status
  metrics        compact local metrics: copy, replica, dht, storage
  logs           last log lines
  datoms         download / offer / clear the local map copy
  dht            dao.jing.dht status (dht get <address>)
  name [label]   rename this node
  configure      hub URL, heartbeat, dht peers, storage cap (--storage 2GB; flags ok)
  ping           hub + node + dht reachability
  peers          DHT peers: ip:port, node id, label, state
  bundle         sync the node bundle from the hub
  sync           build the copy manifest (and publish it on the DHT)
  manifest       build the copy manifest (v2) and print a summary
  send <file>    content-address a file into fragments (or send --junk 5MB) + record/announce
  ledger         read the local sync ledger (ledger [--since ts] [--type sync])
  update         self-update from the hub (shows the new version's notes)
  changelog [v]  what changed — all versions, or one version's notes
  version        print the version

  with no command: the interactive menu (or onboarding on a fresh install)`);
  } else await menu(cfg);
}
