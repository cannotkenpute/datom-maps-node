// ledger.mjs — datom.world native d5 sync-fact ledger (append-only, outbound-only).
// Owned by ledger-core. Node 18, ESM, node:fs / node:crypto / node:path only.

import { mkdirSync, appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PROTOCOL = 'datom.world/d5';

// Build the flatted ARRAY of d5 5-tuples for ONE sync event, matching the plan
// schema exactly. `ts` is a unix-seconds number. `seq` defaults 0 and may be
// overridden by the caller via an extra `seq` field on the input object.
export function encodeSyncEvent({ nodeId, segment, file, fromNode, fromAddr, size, verified, ts, seq = 0 }) {
  const entity = `event:e${ts}-${seq}`;
  const meta = { protocol: PROTOCOL };
  return [
    [entity, 'event/type', 'sync', ts, meta],
    [entity, 'event/ts', ts, ts, meta],
    [entity, 'event/node', nodeId, ts, meta],
    [entity, 'sync/segment', segment, ts, meta],
    [entity, 'sync/file', file, ts, meta],
    [entity, 'sync/from_node', fromNode, ts, meta],
    [entity, 'sync/from_addr', fromAddr, ts, meta],
    [entity, 'sync/size', size, ts, meta],
    [entity, 'sync/verified', verified, ts, meta],
  ];
}

// Append one JSONL line to dir/ledger.d5.jsonl (mkdir -p). Returns byte length
// written (newline included); never throws (0 on any failure).
export function appendLedger(dir, tuples) {
  try {
    mkdirSync(dir, { recursive: true });
    let line = JSON.stringify(tuples) + '\n';
    const path = join(dir, 'ledger.d5.jsonl');
    appendFileSync(path, line, 'utf8');
    return Buffer.byteLength(line, 'utf8');
  } catch {
    return 0;
  }
}

// Read dir/ledger.d5.jsonl. Returns { lines, datoms } where lines is the parsed
// JSON array per line and datoms is the flattened list of 5-tuples.
//   since (unix-seconds) -> keep only tuples whose tx (4th elem) >= since
//   type                -> keep only lines containing event/type == type
export function readLedger(dir, { since = 0, type } = {}) {
  const lines = [];
  const datoms = [];
  let raw;
  try {
    raw = readFileSync(join(dir, 'ledger.d5.jsonl'), 'utf8');
  } catch {
    return { lines, datoms };
  }

  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let arr;
    try {
      arr = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(arr)) continue;

    let keep = true;
    if (type) {
      keep = arr.some((d) => d[1] === 'event/type' && d[2] === type);
    }
    if (!keep) continue;

    let keptTuples = arr;
    if (typeof since === 'number' && since > 0) {
      keptTuples = arr.filter((d) => typeof d[3] === 'number' && d[3] >= since);
    }

    lines.push(keptTuples);
    datoms.push(...keptTuples);
  }

  return { lines, datoms };
}

// POST cfg.hub + /api/nodes/sync-event with JSON body { node_id, datoms: tuples },
// extracting node_id from the event/node tuple. global fetch, 5s AbortSignal
// timeout. Returns true on r.ok, else false. NEVER throws.
export async function postSyncEvent(cfg, tuples, { log } = {}) {
  try {
    const nodeTuple = Array.isArray(tuples) && tuples.find((d) => d && d[1] === 'event/node');
    const nodeId = nodeTuple ? nodeTuple[2] : '';
    const url = `${cfg.hub}/api/nodes/sync-event`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ node_id: nodeId, datoms: tuples }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch (err) {
    if (log) log(err);
    return false;
  }
}
