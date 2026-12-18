// report.mjs: turns run.mjs's results into report.json + report.md: one row per scenario and run (latency, errors,
// correctness, SQL statements and database bytes per request), the spread over the runs (min / median / max), the idle
// cost per hour, and the release-gate verdict.
//
// The gate (owner brief, Step 8), checked in EVERY run, not on an average:
//   read / write scenarios (hold-fresh, hold-aged, rush, writes, isolation)
//     p95 < 500 ms, p99 < 1 s, HTTP errors < 1 % (and failed write actions < 1 % of write actions),
//     zero wrong access, zero lost committed actions, zero duplicate business effects, zero harness gaps
//   fault scenarios (Redis cache cut, queue cut, Worker restart)
//     correctness only: availability while a dependency is down is reported, not gated
//   database invariants after every write / fault window (verify-db.mjs)
//     zero duplicate seats, zero duplicate attendance rows, zero FAILED e-mails, and zero undelivered e-mails when the
//     drain budget covered the Worker's dispatch sweep (otherwise reported as inconclusive, never as a pass)
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const P95 = Number(process.env.P95_MS || 500);
const P99 = Number(process.env.P99_MS || 1000);
const ERR = Number(process.env.MAX_ERROR_RATE || 0.01);

const f = (x, d = 0) =>
  x === null || x === undefined || Number.isNaN(x)
    ? 'n/a'
    : Number(x).toFixed(d);
const kb = (x) =>
  x === null || x === undefined || Number.isNaN(x)
    ? 'n/a'
    : (x / 1024).toFixed(2);
const median = (a) => {
  const s = a
    .filter((x) => typeof x === 'number' && !Number.isNaN(x))
    .sort((x, y) => x - y);
  if (!s.length) return NaN;
  return s.length % 2
    ? s[(s.length - 1) / 2]
    : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const spread = (a) => {
  const s = a.filter((x) => typeof x === 'number' && !Number.isNaN(x));
  return s.length
    ? {
        min: Math.min(...s),
        median: median(s),
        max: Math.max(...s),
        n: s.length,
      }
    : { min: NaN, median: NaN, max: NaN, n: 0 };
};

/** Why one run fails the gate ([] = it passes). */
function failures(r) {
  const why = [];
  if (r.harness_error) return ['harness error'];
  const k = r.k6;
  if (!k) return ['no k6 summary'];
  const c = k.correctness || {};
  if (c.wrong_access) why.push(`wrong access ${c.wrong_access}`);
  if (c.lost_action) why.push(`lost actions ${c.lost_action}`);
  if (c.duplicate_effect) why.push(`duplicate effects ${c.duplicate_effect}`);
  if (c.harness_gap) why.push(`harness gaps ${c.harness_gap}`);
  const v = r.verify;
  if (v) {
    if (v.duplicate_assignments)
      why.push(`duplicate seats in the database ${v.duplicate_assignments}`);
    if (v.duplicate_attendance)
      why.push(`duplicate attendance rows ${v.duplicate_attendance}`);
    if (v.outbox_failed) why.push(`FAILED e-mails ${v.outbox_failed}`);
    if (v.outbox_undelivered && v.drain_conclusive)
      why.push(`undelivered e-mails ${v.outbox_undelivered}`);
  }
  if (r.gated) {
    if (!(k.p95_ms < P95)) why.push(`p95 ${f(k.p95_ms)} ms`);
    if (!(k.p99_ms < P99)) why.push(`p99 ${f(k.p99_ms)} ms`);
    if (!(k.error_rate < ERR)) why.push(`errors ${f(k.error_rate * 100, 2)} %`);
    if (k.write_actions && k.write_action_failed / k.write_actions >= ERR)
      why.push(
        `failed write actions ${k.write_action_failed}/${k.write_actions}`,
      );
  }
  return why;
}

export function writeReport(out, results, profile) {
  const rows = results.runs.map((r) =>
    Object.assign({}, r, { failures: failures(r) }),
  );
  const harnessError =
    Boolean(results.harness_error) || rows.some((r) => r.harness_error);
  const inconclusive = rows.filter(
    (r) =>
      r.verify && r.verify.outbox_undelivered && !r.verify.drain_conclusive,
  );
  const scenarios = [...new Set(rows.map((r) => r.scenario))];
  const spreads = {};
  for (const s of scenarios) {
    const rs = rows.filter((r) => r.scenario === s && r.k6);
    spreads[s] = {
      runs: rs.length,
      p95_ms: spread(rs.map((r) => r.k6.p95_ms)),
      p99_ms: spread(rs.map((r) => r.k6.p99_ms)),
      error_rate: spread(rs.map((r) => r.k6.error_rate)),
      rps: spread(rs.map((r) => r.k6.rps)),
      statements_per_request: spread(
        rs.map((r) => r.db.statements_per_request),
      ),
      db_bytes_down_per_request: spread(
        rs.map((r) => r.db.db_bytes_down_per_request),
      ),
      db_bytes_up_per_request: spread(
        rs.map((r) => r.db.db_bytes_up_per_request),
      ),
      pass: rs.length > 0 && rs.every((r) => r.failures.length === 0),
    };
  }
  const pass =
    !harnessError &&
    rows.length > 0 &&
    rows.every((r) => r.failures.length === 0) &&
    inconclusive.length === 0;
  const verdict = {
    pass,
    harnessError,
    inconclusive: inconclusive.map((r) => r.label),
    criteria: { p95_ms: P95, p99_ms: P99, max_error_rate: ERR },
  };
  writeFileSync(
    path.join(out, 'report.json'),
    JSON.stringify(
      {
        verdict,
        spreads,
        idle: results.idle,
        results: Object.assign({}, results, { runs: rows }),
      },
      null,
      2,
    ),
  );

  const L = [];
  L.push(`# k6 load harness: ${results.profile} profile`, '');
  L.push(
    `Commit \`${results.commit || 'unknown'}\`, ${results.started_at} to ${results.finished_at}. Disposable stack: two API replicas, one consume-only Worker, PostgreSQL and Redis containers; every byte count through harness/proxy.mjs.`,
    '',
  );
  if (results.harness_error)
    L.push(`**Harness error:** ${results.harness_error}`, '');
  L.push(
    `**Release gate: ${harnessError ? 'HARNESS ERROR (nothing gated)' : pass ? 'PASS' : 'FAIL'}**${profile.reportOnly ? ' (report only: this profile never fails the check on a measurement)' : ''}`,
    '',
  );
  L.push(
    `Criteria, every run: p95 < ${P95} ms, p99 < ${P99} ms, errors < ${f(ERR * 100, 2)} %, zero wrong access, zero lost committed actions, zero duplicate business effects. Fault scenarios gate correctness only.`,
    '',
  );
  if (!results.queue_url_supported) {
    L.push(
      'Topology note: this build has no REDIS_QUEUE_URL, so the API reaches Redis (cache, rate limits AND the BullMQ producer) through one link; "Redis cache failure" cuts that whole link, "queue outage" cuts the Worker\'s link.',
      '',
    );
  }
  L.push('## Runs', '');
  L.push(
    '| scenario | run | requests | req/s | p50 ms | p95 ms | p99 ms | errors % | SQL stmts / req | DB KB down / req | DB KB up / req | wrong access | lost | duplicate | verdict |',
  );
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const k = r.k6 || {};
    const c = k.correctness || {};
    L.push(
      `| ${r.scenario} | ${r.run} | ${k.requests ?? 'n/a'} | ${f(k.rps, 1)} | ${f(k.p50_ms)} | ${f(k.p95_ms)} | ${f(k.p99_ms)} | ${f((k.error_rate ?? NaN) * 100, 2)} | ${f(r.db?.statements_per_request, 1)} | ${kb(r.db?.db_bytes_down_per_request)} | ${kb(r.db?.db_bytes_up_per_request)} | ${c.wrong_access ?? 'n/a'} | ${c.lost_action ?? 'n/a'} | ${c.duplicate_effect ?? 'n/a'} | ${r.failures.length ? `FAIL: ${r.failures.join('; ')}` : r.gated ? 'pass' : 'pass (correctness)'} |`,
    );
  }
  L.push('');
  if (scenarios.length && rows.some((r) => r.run > 1)) {
    L.push('## Spread over the runs (min / median / max)', '');
    L.push(
      '| scenario | runs | p95 ms | p99 ms | errors % | SQL stmts / req | DB KB down / req |',
    );
    L.push('|---|---|---|---|---|---|---|');
    const m3 = (s, d = 0, mul = 1) =>
      `${f(s.min * mul, d)} / ${f(s.median * mul, d)} / ${f(s.max * mul, d)}`;
    for (const [s, x] of Object.entries(spreads)) {
      L.push(
        `| ${s} | ${x.runs} | ${m3(x.p95_ms)} | ${m3(x.p99_ms)} | ${m3(x.error_rate, 2, 100)} | ${m3(x.statements_per_request, 1)} | ${m3(x.db_bytes_down_per_request, 2, 1 / 1024)} |`,
      );
    }
    L.push('');
  }
  const writes = rows.filter(
    (r) => r.verify || r.k6?.write_actions !== undefined,
  );
  if (writes.length) {
    L.push('## Writes and faults', '');
    L.push(
      '| scenario | run | write actions | failed actions | duplicate taps both 2xx | DB duplicate seats | DB duplicate attendance | e-mails (by status) | undelivered | duplicate send attempts | faults |',
    );
    L.push('|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of writes) {
      const v = r.verify || {};
      const o = r.k6?.observed || {};
      const outbox =
        Object.entries(v.outbox || {})
          .map(([k2, n]) => `${k2} ${n}`)
          .join(', ') || 'none';
      const faults =
        (r.faults || [])
          .map((x) => `${x.kind} ${x.on ? 'on' : 'off'} ${x.at.slice(11, 19)}`)
          .join(', ') || '-';
      L.push(
        `| ${r.scenario} | ${r.run} | ${r.k6?.write_actions ?? 'n/a'} | ${r.k6?.write_action_failed ?? 'n/a'} | ${o.duplicate_tap_both_2xx ?? 0} | ${v.duplicate_assignments ?? 'n/a'} | ${v.duplicate_attendance ?? 'n/a'} | ${outbox} | ${v.outbox_undelivered ?? 'n/a'}${v.outbox_undelivered && !v.drain_conclusive ? ' (drain shorter than the sweep: inconclusive)' : ''} | ${v.duplicate_send_attempts ?? 'n/a'} | ${faults} |`,
      );
    }
    L.push('');
  }
  if (results.idle) {
    const i = results.idle;
    L.push('## Idle (API A + API B + Worker running, no users)', '');
    L.push(
      `Window ${f(i.seconds)} s: ${f(i.statements_per_hour)} SQL statements / hour, ${f(i.transactions_per_hour)} transactions / hour, DB ${kb(i.db_bytes_down_per_hour)} KB down + ${kb(i.db_bytes_up_per_hour)} KB up / hour, WAL ${kb(i.wal_bytes_per_hour)} KB / hour, Redis ${kb(i.redis_bytes_per_hour)} KB / hour.`,
      '',
    );
  }
  L.push(
    'Statements: pg_stat_statements top-level calls in the application database (what the API and the Worker sent; nested statements inside SECURITY DEFINER functions are in report.json). DB bytes: PostgreSQL wire bytes through the harness proxy (down = database to apps). Per request = window total / k6 requests, so background work (Worker sweeps, schedulers) in the window is included, as a hosted database would bill it.',
    '',
  );
  writeFileSync(path.join(out, 'report.md'), L.join('\n') + '\n');
  return verdict;
}
