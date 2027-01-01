// H241 900-user load check: turns one run into the numbers the owner compares with 26 Dec, as Markdown (job summary) and
// JSON (artifact).
//
//   node packages/rab-e2e-testing/system/load-900/report.mjs --results <dir with the kit's hold JSON> --csv <k6 csv(.gz)>
//     --db <db.json> --out-md <report.md> --out-json <report.json> [--meta <meta.json>]
//
//  - latency and error rate: the kit's own handleSummary JSON (kit/lib.js holdSummary), the same figures its 26 Dec runs
//    printed;
//  - status counts (429, 503, other 5xx, network errors): every request row of the k6 CSV output (`metric_name` http_reqs);
//  - database time per request: pg_stat_statements total_exec_time for the app's database, reset just before k6 started,
//    divided by the k6 request count (db.json, written by the workflow with one read-only query).
// Reads files only; nothing here talks to the API or the database.
import { createReadStream, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import path from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
for (const k of ['results', 'csv', 'db', 'out-md', 'out-json']) if (!args[k]) throw new Error(`need --${k}`);

// The owner's 26 Dec runs (OWNER-DECISION-2027-01-01-2155.md, H241): the kit at 900 users, main 0c3f9a9c, a 2-core box
// with local PostgreSQL 16 + Redis, all six caches off versus on. DB ms = database time per request; p95 = whole run.
export const BASELINE_26_DEC = {
  off: { dbMsPerRequest: 15.0, p95Ms: 339 },
  on: { dbMsPerRequest: 9.2, p95Ms: 91 },
};

const meta = args.meta ? JSON.parse(readFileSync(args.meta, 'utf8')) : {};

// ---------------------------------------------------------------------------------------------- the kit's summary
const summaries = readdirSync(args.results).filter((f) => f.endsWith('.json'));
if (summaries.length !== 1) throw new Error(`expected exactly one kit summary JSON in ${args.results}, found ${summaries.length}`);
const kit = JSON.parse(readFileSync(path.join(args.results, summaries[0]), 'utf8'));
const r = kit.result;

// ---------------------------------------------------------------------------------------------- statuses from the CSV
/** One CSV line -> fields (RFC 4180 quoting, as Go's encoding/csv writes it). */
function splitCsv(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

async function statusCounts(file) {
  const input = createReadStream(file);
  const stream = file.endsWith('.gz') ? input.pipe(createGunzip()) : input;
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let idx;
  const byStatus = {};
  const byEndpoint = {};
  for await (const line of rl) {
    if (!line) continue;
    const f = splitCsv(line);
    if (!idx) {
      idx = Object.fromEntries(f.map((name, i) => [name, i]));
      for (const need of ['metric_name', 'status', 'name']) if (!(need in idx)) throw new Error(`k6 CSV has no ${need} column`);
      continue;
    }
    if (f[idx.metric_name] !== 'http_reqs') continue;
    const status = f[idx.status] || '0';
    const name = f[idx.name] || '(unnamed)';
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    const e = (byEndpoint[name] ??= {});
    e[status] = (e[status] ?? 0) + 1;
  }
  return { byStatus, byEndpoint };
}

const { byStatus, byEndpoint } = await statusCounts(args.csv);
const csvRequests = Object.values(byStatus).reduce((a, b) => a + b, 0);
const count = (pred) => Object.entries(byStatus).filter(([s]) => pred(Number(s))).reduce((a, [, n]) => a + n, 0);
const statuses = {
  ok2xx: count((s) => s >= 200 && s < 300),
  s429: byStatus['429'] ?? 0,
  s503: byStatus['503'] ?? 0,
  other5xx: count((s) => s >= 500 && s !== 503),
  other4xx: count((s) => s >= 400 && s < 500 && s !== 429),
  network: byStatus['0'] ?? 0,
};

// ---------------------------------------------------------------------------------------------- database time
const db = JSON.parse(readFileSync(args.db, 'utf8'));
const requests = r.requests;
const dbTotalMs = Number(db.total_exec_ms ?? 0);
const dbCalls = Number(db.calls ?? 0);
const dbMsPerRequest = requests ? dbTotalMs / requests : null;
const statementsPerRequest = requests ? dbCalls / requests : null;

// ---------------------------------------------------------------------------------------------- output
const f = (x, d = 1) => (x === null || x === undefined || Number.isNaN(Number(x)) ? '-' : Number(x).toFixed(d));
const pct = (n, of) => (of ? `${((100 * n) / of).toFixed(2)} %` : '-');
const delta = (now, then) => (now === null || now === undefined || !then ? '' : ` (${now >= then ? '+' : ''}${(((now - then) / then) * 100).toFixed(0)} %)`);

const compareWith = meta.caches === 'on' ? ['on'] : meta.caches === 'off' ? ['off'] : ['off', 'on'];
const lines = [
  `## 900-user load check (owner kit, hold.js): ${meta.vus ?? kit.meta?.vus} users, caches ${meta.caches ?? '?'}`,
  '',
  `Commit \`${meta.sha ?? '?'}\` · PostgreSQL ${meta.postgres ?? '?'} · server side on ${meta.cpus ?? '?'} CPU core(s) · staff accounts: ${meta.staff_accounts ?? '?'} · rate limits ${meta.rate_limits ?? '?'} · API only (no Worker) · all traffic from one IP (127.0.0.1)`,
  `Shape: ${kit.meta?.shape ?? '?'} · k6 ${meta.k6 ?? '?'} · kit verdict (p95 < ${kit.meta?.criteria?.p95} ms, p99 < ${kit.meta?.criteria?.p99} ms, errors < ${f((kit.meta?.criteria?.err ?? 0) * 100, 2)} %): **${r.pass ? 'PASS' : 'FAIL'}**`,
  '',
  '| | this run | ' + compareWith.map((k) => `26 Dec, caches ${k}`).join(' | ') + ' |',
  '|---|---:|' + compareWith.map(() => '---:').join('|') + '|',
  `| database time per request | ${f(dbMsPerRequest, 2)} ms | ` + compareWith.map((k) => `${f(BASELINE_26_DEC[k].dbMsPerRequest)} ms${delta(dbMsPerRequest, BASELINE_26_DEC[k].dbMsPerRequest)}`).join(' | ') + ' |',
  `| p95 | ${f(r.p95_ms)} ms | ` + compareWith.map((k) => `${f(BASELINE_26_DEC[k].p95Ms, 0)} ms${delta(r.p95_ms, BASELINE_26_DEC[k].p95Ms)}`).join(' | ') + ' |',
  `| p99 | ${f(r.p99_ms)} ms | ` + compareWith.map(() => '-').join(' | ') + ' |',
  '',
  `Requests ${requests} (${f(r.rps)} req/s; ${f(r.per_user_rps, 3)} per user) · p50 ${f(r.p50_ms)} ms · max ${f(r.max_ms)} ms · errors ${f(r.error_rate * 100, 2)} %`,
  `Statuses: 2xx ${statuses.ok2xx} · **429 ${statuses.s429}** · **503 ${statuses.s503}** · other 5xx ${statuses.other5xx} · other 4xx ${statuses.other4xx} · network/timeout ${statuses.network} (${csvRequests} request rows in the CSV)`,
  `Database: ${dbCalls} statements (${f(statementsPerRequest, 2)} per request), ${f(dbTotalMs / 1000, 1)} s statement time in all`,
  '',
  '<details><summary>Per endpoint</summary>',
  '',
  '| endpoint | requests | p50 | p95 | p99 | err % | non-200 statuses |',
  '|---|---:|---:|---:|---:|---:|---|',
  ...Object.entries(r.endpoints ?? {}).filter(([, s]) => s.count).map(([name, s]) => {
    const other = Object.entries(byEndpoint[name] ?? {}).filter(([st]) => st !== '200').map(([st, n]) => `${st}: ${n}`).join(', ');
    return `| \`${name}\` | ${s.count} | ${f(s.p50_ms)} | ${f(s.p95_ms)} | ${f(s.p99_ms)} | ${f((s.error_rate ?? 0) * 100, 2)} | ${other || '-'} |`;
  }),
  '',
  '</details>',
  '',
  '<details><summary>Top statements by total time (pg_stat_statements, normalised text, first 160 characters)</summary>',
  '',
  '| total ms | calls | mean ms | statement |',
  '|---:|---:|---:|---|',
  ...(db.top ?? []).map((t) => `| ${f(t.total_ms, 0)} | ${t.calls} | ${f(t.mean_ms, 3)} | \`${String(t.query).replace(/\s+/g, ' ').replace(/[|`]/g, ' ')}\` |`),
  '',
  '</details>',
  '',
  '> Not like-for-like with 26 Dec: a shared GitHub runner is not the owner\'s 2-core box (different CPU, disk and neighbours), ' +
    'the server side is only pinned to the chosen cores, and this job starts the API without the Worker. Read the change in ' +
    'database time per request first; it depends least on the machine.',
  '',
];
const md = lines.join('\n');
writeFileSync(args['out-md'], md);
writeFileSync(
  args['out-json'],
  JSON.stringify({ meta, baseline26Dec: BASELINE_26_DEC, kit: r, statuses, byStatus, byEndpoint, db: { calls: dbCalls, totalExecMs: dbTotalMs, msPerRequest: dbMsPerRequest, statementsPerRequest } }, null, 2),
);
console.log(md);
