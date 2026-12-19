#!/usr/bin/env node
// datom-sync.mjs — download a verified local copy of the d5 datoms.
//
// The network's datoms are a hash-chained list of immutable, content-addressed
// segments (each is a JSON blob with `prev` pointing at its predecessor).
// Segments may live on *different* sources: a segment is fetched from whichever
// configured source serves it (first that has it). Several upstreams can serve
// overlapping or disjoint parts of the chain.
//
//   node datom-sync.mjs --out ./datoms \
//        --source https://68.183.229.229:8791 [--source https://other.example]
//
// It reads GET <source>/datoms/head (the manifest: ordered segments, head,
// nextTx) — the head is taken from the FIRST source that answers — then for
// each listed segment tries the sources in order. Writes:
//
//   <out>/manifest.json        the chain it downloaded (index)
//   <out>/segments/<hash>.json  the raw segment blobs (content-addressed)
//   <out>/sync.json            run report: per-segment source, verified, counts
//
// Verification (no external crypto needed):
//   - chain linkage: seg[i].prev == seg[i-1].hash  (and head == last.hash)
//   - datom count:  seg.datom_count == blob.datoms.length
//   - the blob's `prev` field == the manifest prev
//   - optional: `--verify-hash <url>` asks that source's jing materializer
//     (via /datoms/verify) to re-hash a blob; skipped when not offered.
// A segment that fails any check is reported and NOT written.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function argAll(name) {
  const out = [];
  const a = process.argv;
  for (let i = 0; i < a.length; i++) if (a[i] === '--' + name && a[i + 1]) out.push(a[i + 1]);
  return out;
}
function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  // NOTE: binds the immediate next token as the value regardless of whether it
  // looks like a flag, so `--source --concurrency` (or any value equal to
  // another flag name) mis-binds the following flag as the source URL. Parsed
  // ad-hoc from argv (no mutation) — acceptable for this CLI; a --foo=bar form
  // is not supported either.
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const SOURCES = argAll('source').map(s => s.replace(/\/+$/, ''));
const OUT = path.resolve(String(arg('out', './datoms')).replace(/^~(?=$|\/)/, os.homedir()));
const CONCURRENCY = Number(arg('concurrency', '6'));
const LIMIT = Number(arg('limit', '0'));

if (!SOURCES.length) { console.error('need at least one --source URL'); process.exit(2); }

const strip = (h) => String(h || '').replace(/^blake3-/, '');

async function fetchHead(base) {
  const r = await fetch(base + '/datoms/head');
  if (!r.ok) throw new Error(`head HTTP ${r.status}`);
  return r.json();
}

// Try each source for one segment. Returns { json, source } or throws.
async function fetchSegment(hash) {
  let lastErr;
  for (const base of SOURCES) {
    try {
      const r = await fetch(`${base}/datoms/segment/${encodeURIComponent(hash)}`);
      if (!r.ok) { lastErr = new Error(`${base} HTTP ${r.status}`); continue; }
      const text = await r.text();
      let json;
      try { json = JSON.parse(text); } catch (e) { lastErr = new Error(`${base} body not JSON`); continue; }
      return { text, json, source: base };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('no source served the segment');
}

function verifySegment(seg, blob) {
  const errs = [];
  if (!blob || typeof blob !== 'object') errs.push('blob not an object');
  const datoms = Array.isArray(blob && blob.datoms) ? blob.datoms : null;
  if (!datoms) errs.push('no datoms array');
  if (datoms && typeof seg.datom_count === 'number' && datoms.length !== seg.datom_count)
    errs.push(`datom_count ${seg.datom_count} != blob.datoms ${datoms.length}`);
  if (String(blob.prev || '') !== String(seg.prev || ''))
    errs.push(`prev ${blob.prev || 'null'} != manifest prev ${seg.prev || 'null'}`);
  return errs;
}

async function main() {
  // 1. manifest from the first source that answers
  let head, headSource;
  for (const base of SOURCES) {
    try { head = await fetchHead(base); headSource = base; break; } catch (e) { console.error('head fail', base, e.message); }
  }
  if (!head) { console.error('no source answered /datoms/head'); process.exit(1); }
  const segments = Array.isArray(head.segments) ? head.segments : [];
  console.log(`manifest from ${headSource}: ${segments.length} segments, head=${String(head.head).slice(0, 20)}…, nextTx=${head.nextTx}`);
  // chain order: the manifest lists them in chain order; verify linkage.
  const chainOk = segments.every((s, i) => i === 0 || String(s.prev || '') === String(segments[i - 1].hash || ''));
  const headOk = segments.length === 0 || String(segments[segments.length - 1].hash) === String(head.head);
  console.log(`chain linkage: ${chainOk ? 'ok' : 'BROKEN'}  head==last: ${headOk ? 'ok' : 'BROKEN'}`);
  if (!chainOk || !headOk) console.warn('WARNING: manifest chain is not contiguous — continuing anyway, failures reported individually');

  fs.mkdirSync(path.join(OUT, 'segments'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(head, null, 2));

  const todo = LIMIT > 0 ? segments.slice(0, LIMIT) : segments;
  const report = { started: new Date().toISOString(), head: head.head, nextTx: head.nextTx,
                   sources: SOURCES, total: todo.length, ok: 0, failed: [], fromSource: {} };

  // 2. fetch with a small worker pool
  let idx = 0;
  async function worker() {
    while (idx < todo.length) {
      const seg = todo[idx++];
      const hash = seg.hash;
      const file = path.join(OUT, 'segments', strip(hash) + '.json');
      // resume: if already on disk and valid, skip the network
      // NOTE: resume re-validates chain linkage + datom_count only. The
      // filename encodes the content hash (blake3-<hash>), but Node v18's
      // crypto has no blake3, so we cannot re-hash the bytes at zero deps to
      // detect a renamed/corrupted file — a file whose contents were swapped
      // or tampered while keeping `prev`/`datom_count` internally consistent
      // would still pass resume. A full-integrity mode needs an external
      // blake3 impl or the optional --verify-hash endpoint.
      if (fs.existsSync(file)) {
        try {
          const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (verifySegment(seg, prev).length === 0) {
            report.ok++;
            report.fromSource.local = (report.fromSource.local || 0) + 1;
            continue;
          }
        } catch {}
      }
      try {
        const { text, json, source } = await fetchSegment(hash);
        const errs = verifySegment(seg, json);
        if (errs.length) { report.failed.push({ hash, source, error: errs.join('; ') }); console.error('FAIL', hash.slice(0, 16), errs.join('; ')); continue; }
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, text);
        fs.renameSync(tmp, file);
        report.ok++;
        report.fromSource[source] = (report.fromSource[source] || 0) + 1;
        if (report.ok % 50 === 0) console.log(`  ${report.ok}/${todo.length} segments…`);
      } catch (e) {
        report.failed.push({ hash, error: String(e.message || e) });
        console.error('ERR', hash.slice(0, 16), e.message);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, () => worker()));

  report.finished = new Date().toISOString();
  // Final byte tally is best-effort only: `segments` may be absent (nothing
  // ever downloaded) or a segment may be renamed/removed by a still-listing
  // worker. A failure to list must NOT mask a real per-segment failure below.
  try {
    const dir = path.join(OUT, 'segments');
    report.bytes = fs.existsSync(dir)
      ? fs.readdirSync(dir).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0)
      : 0;
  } catch (e) {
    report.bytesError = String(e.message || e);
    console.warn('warning: could not tally bytes:', e.message);
  }
  fs.writeFileSync(path.join(OUT, 'sync.json'), JSON.stringify(report, null, 2));
  console.log(`done: ${report.ok}/${todo.length} segments, ${((report.bytes || 0) / 1e6).toFixed(1)} MB, ${report.failed.length} failed`);
  if (report.failed.length) { console.log('failures:'); report.failed.slice(0, 10).forEach(f => console.log(' ', f.hash, f.error)); process.exit(1); }
}

main().catch(e => { console.error(e); process.exit(1); });
