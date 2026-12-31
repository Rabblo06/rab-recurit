// Statement families of an idle pg_stat_statements window: which Worker scan (or framing, or the API's health ping) each
// statement belongs to, so "Worker-scan SQL" can be counted per scan instead of as one total (Phase X P0-H, ST-08 / J3).
// Owner-login architecture: the API and the Worker log in as the SAME role (crewflow_owner), so pg_stat_statements cannot
// split them by role; at idle the only API statements are its health-check ping (TypeORM pingCheck: `SELECT 1`, which
// pg_stat_statements normalises to `SELECT $1`), which has its own family.
// Which rows count: every TOP-LEVEL row except the harness's own superuser (`rab` / `postgres`). On an owner-login stack
// crewflow_owner is the only application login, so every such row came from a crewflow_owner session, also when that
// session ran it after SET ROLE (the in-process provisioner's statements are recorded under `crewflow`); topLevelByRole
// shows the split. Statements inside SECURITY DEFINER functions run as the definer (rab_secure_owner) with toplevel=false;
// they are reported as nested, never added to the top-level totals.
//
// Classification is by query text, first match wins, from the scan SQL the Worker sends (rab-worker/src/queues/**). A
// statement no rule matches is `other` and is listed, so a new scan shows up instead of being silently folded in.
//
//   node lib/sql-families.js <pgss.tsv> <window seconds>
//     <pgss.tsv>: role<TAB>toplevel(t|f)<TAB>calls<TAB>rows<TAB>total_exec_ms<TAB>query (run-system.sh `idle`, dcf idle.sh)
'use strict';
const fs = require('fs');

const FAMILIES = [
  // The in-process provisioner's role switch on its crewflow_owner session (was workspace-provisioning.loops.ts; since Part C4 only the daily checks, workspace-daily-checks.loops.ts).
  // Before framing: `SET LOCAL ROLE` must not fall into the `set local` framing rule.
  ['provisioner-set-role', /^set (local |session )?role\b/i],
  // Transaction and tenant-context framing (TenantContextService, the pool-checkout RESET ROLE, READ ONLY transactions).
  ['framing', /^(begin|start transaction|commit|rollback|end|savepoint|release savepoint|reset role|set transaction|set local|set session)\b/i],
  ['framing', /^select (pg_catalog\.)?set_config\(/i],
  ['framing', /^select pg_catalog\.current_setting\(/i],
  // The API's readiness check (/readyz: TypeORM pingCheck and the fresh-login probe, cached 15-30 s per process). /healthz runs
  // no SQL since idle-quiet (perf/idle-health-readyz); the container health check uses it.
  ['api-health-ping', /^select (1|\$1)$/i],
  ['advisory-lock', /pg_(try_)?advisory_(xact_)?(un)?lock/i],
  // Phase D global claims (WORKER_CLAIM_MODE=global): one claim per dispatch kind across every scope, and its release.
  ['global-claim-email', /worker_claim_email_dispatch/i],
  ['global-claim-push', /worker_claim_push_dispatch/i],
  ['global-claim-realtime', /worker_claim_realtime_publish/i],
  ['global-claim-statement', /worker_claim_statement_dispatch/i],
  ['global-claim-release', /worker_release_dispatch_claim/i],
  ['workspace-discovery', /worker_list_workspaces|worker_list_organisations|from core\.manager_workspace mw where \(p_after|from core\.organisation o where \(p_after/i],
  ['provisioner', /worker_list_pending_workspace_schemas|pg_catalog\.pg_proc|current_user::text as who|from core\.migrations|mw\.schema_status/i],
  ['statement-dispatch', /\bpayroll_record\b/i],
  ['email-outbox', /\bemail_outbox\b/i],
  ['push-delivery', /\bpush_delivery\b|\bpush_token\b/i],
  ['realtime-outbox', /\brealtime_event\b/i],
  ['timer-triggers', /worker_due_work|worker_claim_due_work/i],
  // Offer expiry, manager confirmation, replacement requests and the assignment-level shift-monitor queries.
  ['offer-and-assignment-scans', /\bjob_offer\b|\breplacement_request\b|\bshift_assignment\b/i],
  ['attendance-scans', /\battendance\b/i],
  // Shift monitor, report scheduler and final timesheet: bare or workspace-schema-qualified `shift` (and TypeORM's "Shift"
  // alias). §84 C5: there is no core.shift any more; the runtime reads "workspace_<32 hex>".shift.
  ['shift-scans', /\bshift_report\b|\bfrom ("?workspace_[0-9a-f]{32}"?\.)?shift\b|"shift"/i],
  ['storage', /\bstored_file\b|\bfile_object\b|\bfile\b.*\bstorage_key\b/i],
];

/** Roles whose top-level rows are the application's on an owner-login stack: the one login plus the role its sessions
 * SET ROLE into (the provisioner, `crewflow`). Older result directories also had the separated logins. One list, used by
 * every harness pg_stat_statements filter: the JS libs require it, the shell scripts read it through lib/common.sh
 * `app_roles_sql` (which prints it as an SQL list). The definer role rab_secure_owner is NOT in it: its rows are nested. */
const APPLICATION_ROLES = ['crewflow_owner', 'crewflow', 'crewflow_app', 'crewflow_worker'];

function family(query) {
  // Classified on the FULL statement text; only the display is truncated.
  const q = String(query || '').trim();
  for (const [name, re] of FAMILIES) if (re.test(q)) return name;
  return 'other';
}

const HARNESS_ROLES = ['rab', 'postgres'];

/** rows: [{ role, toplevel, calls, ms, query }] -> per-family top-level calls (and per minute), plus nested definer rows. */
function summarize(rows, seconds, harnessRoles = HARNESS_ROLES) {
  const mins = seconds / 60;
  const per = (n) => +(n / mins).toFixed(1);
  const app = rows.filter((r) => !harnessRoles.includes(r.role));
  const top = app.filter((r) => r.toplevel);
  const nested = app.filter((r) => !r.toplevel);
  const byFamily = {};
  const byRole = {};
  for (const r of top) {
    const f = family(r.query);
    (byFamily[f] ||= { calls: 0, ms: 0 });
    byFamily[f].calls += r.calls;
    byFamily[f].ms += r.ms;
    byRole[r.role] = (byRole[r.role] || 0) + r.calls;
  }
  const total = top.reduce((s, r) => s + r.calls, 0);
  const ping = byFamily['api-health-ping']?.calls || 0;
  return {
    windowSeconds: +seconds.toFixed(1),
    topLevelCalls: total,
    topLevelPerMin: per(total),
    topLevelByRole: Object.fromEntries(Object.entries(byRole).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, { calls: v, perMin: per(v) }])),
    nestedDefinerPerMin: per(nested.reduce((s, r) => s + r.calls, 0)),
    // Everything except the API's own health ping. An UPPER bound for the Worker: the ping's pool checkout also runs one
    // RESET ROLE, which is counted under framing and cannot be told apart from the Worker's by text.
    workerScanUpperBoundPerMin: per(total - ping),
    apiHealthPingPerMin: per(ping),
    families: Object.fromEntries(
      Object.entries(byFamily)
        .sort((a, b) => b[1].calls - a[1].calls)
        .map(([k, v]) => [k, { calls: v.calls, perMin: per(v.calls), share: total ? +(v.calls / total).toFixed(3) : 0, execMs: +v.ms.toFixed(1) }]),
    ),
    unclassified: top.filter((r) => family(r.query) === 'other').slice(0, 10).map((r) => ({ role: r.role, calls: r.calls, query: r.query.slice(0, 160) })),
  };
}

/** The roles as an SQL list for `rolname in (...)` / `userid in (select oid from pg_roles where rolname in (...))`. */
const APPLICATION_ROLES_SQL = APPLICATION_ROLES.map((r) => `'${r}'`).join(',');

/** pg_stat_statements CSV (`copy (select role, toplevel, calls, total_exec_time, rows, ..., query) to stdout with csv header`,
 * measure.sh pgss-raw.csv): FULL statement texts, quoted fields may span lines. */
function readPgssCsv(file) {
  const text = fs.readFileSync(file, 'utf8');
  const records = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') records.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); records.push(row); }
  const [header, ...data] = records;
  const at = (name) => header.indexOf(name);
  return data.map((r) => ({ role: r[at('role')], toplevel: r[at('toplevel')] === 't', calls: Number(r[at('calls')]), ms: Number(r[at('total_exec_time')]), rows: Number(r[at('rows')]), query: r[at('query')] }));
}

function readTsv(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => {
      const [role, tl, calls, rows, ms, ...q] = l.split('\t');
      return { role, toplevel: tl === 't', calls: Number(calls), rows: Number(rows), ms: Number(ms), query: q.join('\t') };
    });
}

module.exports = { family, summarize, readTsv, readPgssCsv, FAMILIES, HARNESS_ROLES, APPLICATION_ROLES, APPLICATION_ROLES_SQL };

if (require.main === module) {
  const [file, secs] = process.argv.slice(2);
  if (!file || !(Number(secs) > 0)) {
    console.error('usage: node sql-families.js <pgss.tsv> <window seconds>');
    process.exit(64);
  }
  console.log(JSON.stringify(summarize(readTsv(file), Number(secs)), null, 1));
}
