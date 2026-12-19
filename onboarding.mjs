// onboarding.mjs — the first-run wizard for a new datom.maps node.
//
// A fresh install has no name, no map copy and no identity yet. Onboarding
// walks through the three things that make a node *this* node:
//
//   1. name  — what the hub shows for it on https://map.datom.world/nodes
//              (defaults to the hostname; you choose it, it is saved as
//              `label` in config.json and `node.json`)
//   2. copy  — the local datom copy (the d5 segments). Either download one
//              from the hub (datom-sync.mjs, verified, resumable) or point
//              at a directory you already have.
//   3. hello — register with the hub (ed25519 key is generated on the spot;
//              node id = n1_ + base32(sha256(pubkey))[0:10]) and start the
//              daemon.
//
// Everything is plain stdin/stdout so it works over SSH and with piped input.
// It is also the default entry point: running the CLI with no arguments on a
// node that has not been onboarded yet starts this wizard.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

// ── tiny ANSI (kept local so onboarding.mjs has no cycle with the CLI) ──
const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m',
  magenta: '\x1b[35m', gray: '\x1b[90m',
};

// ── line reader: works on a TTY and on piped stdin ──────────────────────
export function makePrompter(stream = process.stdin, out = process.stdout) {
  const lines = [];
  let waiter = null, ended = false;
  const rl = readline.createInterface({ input: stream, output: out });
  rl.on('line', (l) => {
    if (waiter) { const w = waiter; waiter = null; w(l); } else lines.push(l);
  });
  rl.on('close', () => { ended = true; if (waiter) { const w = waiter; waiter = null; w(''); } });

  const ask = (q, def = '') => new Promise((res) => {
    out.write(`${q}${def ? ` ${C.gray}[${def}]${C.reset}` : ''}: `);
    if (lines.length) return res((lines.shift() || '').trim() || def);
    if (ended) return res(def);
    waiter = (l) => res((l || '').trim() || def);
  });
  const yes = async (q, def = true) => {
    const a = (await ask(`${q} ${def ? '(Y/n)' : '(y/N)'}`, def ? 'y' : 'n')).toLowerCase();
    return a === 'y' || a === 'yes' || a === '1' || a === 'true';
  };
  return { ask, yes, close: () => rl.close(), out };
}

function expandHome(p) {
  if (typeof p !== 'string' || !p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// ── steps ────────────────────────────────────────────────────────────────

// Validate a node name: 1..40 chars, printable, no control chars.
export function cleanName(s) {
  const n = String(s || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40);
  return n;
}

// Ask for a name until it is acceptable. `defaultName` is the hint.
export async function askName(ask, defaultName, out = process.stdout) {
  let name = '';
  while (!name) {
    const a = await ask(`\n${C.bold}Name this node${C.reset} — shown on the hub's /nodes page`, defaultName);
    name = cleanName(a);
    if (!name) out.write(`${C.yellow}  a name is required (something like "luna" or "garage-box")${C.reset}\n`);
  }
  return name;
}

// Ask for the copy directory until it is usable. Blank → default.
export async function askCopyDir(ask, cfg, defaultDir) {
  const def = cfg.copy_dir || defaultDir;
  const a = await ask(`\n${C.bold}Datom copy directory${C.reset} — where the map data lives`, def);
  return expandHome(a || def);
}

// Parse a storage cap ("500", "500MB", "2GB") -> MB; 0 = unlimited; NaN = bad.
export function parseStorageMb(s) {
  if (s == null) return 0;
  const m = String(s).trim().toLowerCase().match(/^([0-9]+(?:\.[0-9]+)?)\s*(tb|t|gb|g|mb|m|kb|k)?$/);
  if (!m) return NaN;
  const n = Number(m[1]);
  const u = m[2] || 'mb';
  const f = u.startsWith('t') ? 1024 * 1024 : u.startsWith('g') ? 1024 : u.startsWith('k') ? 1 / 1024 : 1;
  return Math.round(n * f);
}

// Ask how much disk the node may use. Bigger caps earn a bigger share of the
// active map data (the hub weights shard assignment by it).
export async function askStorage(ask, cfg, out = process.stdout) {
  const cur = Number(cfg.storage_mb) || 0;
  const def = cur > 0 ? (cur >= 1024 ? (cur / 1024).toFixed(cur % 1024 ? 1 : 0) + 'GB' : cur + 'MB') : '0';
  for (;;) {
    const a = await ask(`\n${C.bold}Storage cap${C.reset} — how much disk this node may use for the replica (e.g. 2GB; 0 = unlimited)`, def);
    const mb = parseStorageMb(a);
    if (!Number.isNaN(mb) && mb >= 0) return mb;
    out.write(`${C.yellow}  not a size — try 500MB, 2GB, 50GB or 0${C.reset}\n`);
  }
}

// Progress-aware child run: spawns `datom-sync.mjs` and prints its output.
function startsWithStdin(script, args, env = process.env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [script, ...args], { stdio: 'inherit', env });
    p.on('exit', (code) => resolve(code));
    p.on('error', () => resolve(-1));
  });
}

// Download the map data (d5 segments) into `dest`. Returns {ok, code}.
export async function downloadCopy(ask, hubUrl, dest, selfDir) {
  const script = path.join(selfDir, 'datom-sync.mjs');
  if (!fs.existsSync(script)) {
    console.log(`${C.red}datom-sync.mjs not found next to this install${C.reset} — cannot download`);
    return { ok: false, code: -1 };
  }
  // make sure there is a manifest first: the sync prints the head it got
  console.log(`\n${C.bold}Downloading the map copy${C.reset} → ${dest}`);
  console.log(`${C.gray}  (verified d5 segments; resumable — re-run to fill in any gaps)${C.reset}`);
  const args = ['--out', dest, '--source', `${hubUrl.replace(/\/+$/, '')}/api`];
  if (process.env.DATOM_SYNC_LIMIT) args.push('--limit', process.env.DATOM_SYNC_LIMIT); // test/debug
  const code = await startsWithStdin(script, args);
  if (code !== 0) {
    console.log(`${C.yellow}⚠ download did not finish cleanly (exit ${code})${C.reset} — the copy is still usable and re-running 'datoms' will resume it`);
  }
  return { ok: code === 0, code };
}

// Stats of a copy directory (segments/datoms/bytes/head).
export function copySummary(dir) {
  const segDir = dir && path.join(dir, 'segments');
  if (!segDir || !fs.existsSync(segDir)) return null;
  const segs = fs.readdirSync(segDir).filter((f) => f.endsWith('.json'));
  let bytes = 0;
  for (const f of segs) { try { bytes += fs.statSync(path.join(segDir, f)).size; } catch {} }
  let head = '';
  try { head = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).head || ''; } catch {}
  return { segments: segs.length, bytes, head };
}

// ── the wizard ───────────────────────────────────────────────────────────

// Run onboarding. `api` is supplied by the CLI so this module does not need
// to know about config files, keys, hub HTTP or daemon spawn.
//
//   api = {
//     cfg,                 // current config object (mutated by api.save)
//     defaults: { hub, copyDir, label },
//     save(cfg),           // persist config.json
//     identity(cfg),       // -> {node_id, label, created_at}
//     start(cfg),          // start daemon (registers with hub)
//     ping(cfg),           // hub reachability check -> bool
//   }
export async function onboard(api, { ask, yes, close, out }) {
  const { cfg, defaults } = api;
  const node = api.identity(cfg);

  console.log(`\n${C.magenta}${C.bold} welcome to datom.maps${C.reset}`);
  console.log(`${C.gray} a node keeps a copy of the map's datoms and shares them with the network.${C.reset}`);
  console.log(`${C.gray} this node's id is ${C.bold}${node.node_id}${C.reset}${C.gray} (derived from its key — it never changes).${C.reset}`);

  // 1. hub
  const hub = (await ask(`\n${C.bold}Hub URL${C.reset}`, cfg.hub || defaults.hub)).replace(/\/+$/, '');

  // 2. name
  const previous = cleanName(cfg.label);
  const suggested = previous && previous !== os.hostname() ? previous : (defaults.label || os.hostname());
  const name = await askName(ask, suggested, out);

  // 3. copy
  const copyDir = await askCopyDir(ask, cfg, defaults.copyDir);
  const existing = copySummary(copyDir);
  if (existing && existing.segments > 0) {
    console.log(`${C.gray}  a copy is already there: ${existing.segments} segments, ${(existing.bytes / 1e6).toFixed(1)} MB${C.reset}`);
  } else {
    const go = await yes(`\n${C.bold}Download a copy of the map data now?${C.reset}`, true);
    if (go) {
      await downloadCopy(ask, hub, copyDir, api.selfDir);
      const after = copySummary(copyDir);
      if (after) console.log(`${C.green}✓ copy: ${after.segments} segments, ${(after.bytes / 1e6).toFixed(1)} MB${C.reset}`);
    } else {
      console.log(`${C.gray}  no copy yet — you can download one later with  datom-maps-node datoms${C.reset}`);
    }
  }

  // 3b. storage cap — influences how many shards the hub gives this node
  const storageMb = await askStorage(ask, cfg, out);
  console.log(`${C.gray}  storage cap: ${storageMb > 0 ? (storageMb >= 1024 ? (storageMb / 1024).toFixed(1) + ' GB' : storageMb + ' MB') : 'unlimited'} — a bigger cap earns a bigger share of the active map data${C.reset}`);

  // 4. save + register
  api.save({ ...cfg, hub, label: name, copy_dir: copyDir, storage_mb: storageMb });
  console.log(`\n${C.gray}saved ${api.configFile}${C.reset}`);

  const online = await api.ping({ ...cfg, hub, label: name, copy_dir: copyDir });
  if (online) console.log(`${C.green}✓ hub reachable${C.reset}  ${C.gray}${hub}${C.reset}`);
  else console.log(`${C.yellow}⚠ hub not reachable (${hub}) — the node will keep retrying in the background${C.reset}`);

  // 5. start
  const startNow = await yes(`\n${C.bold}Start the node now?${C.reset}`, true);
  if (startNow) {
    await api.start({ ...cfg, hub, label: name, copy_dir: copyDir });
  } else {
    console.log(`${C.gray}  start it later with  datom-maps-node start${C.reset}`);
  }

  console.log(`\n${C.green}${C.bold}done${C.reset} — node ${C.bold}${name}${C.reset} ${C.gray}(${node.node_id})${C.reset}`);
  console.log(`${C.gray}  ${hub}/nodes${C.reset}`);
  return { hub, label: name, copy_dir: copyDir, storage_mb: storageMb };
}
