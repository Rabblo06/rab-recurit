import * as fs from 'fs';
import * as path from 'path';

import {
  assertNoProtectedTargets,
  DAILY_RETENTION_STEPS,
  DAILY_RETENTION_TARGETS,
  isNeverDeleteTable,
  NEVER_DELETE_TABLE_PATTERNS,
} from './daily-retention.job';

/**
 * Idle-quiet E — STATIC never-delete guard for the daily retention job. audit_log is insert-only; attendance and payroll
 * records (and what they depend on) have a 6-year legal retention: the job must never delete them, now or after a later
 * edit. Three checks, no database:
 *   1. the allow-list (DAILY_RETENTION_TARGETS) names no protected table, and the module refuses to load if it ever does;
 *   2. the protected-name patterns really match every protected table this schema has today (so a typo in a pattern
 *      cannot silently stop protecting it);
 *   3. the source of every file the job's steps run contains no DELETE / TRUNCATE / DROP statement of its own and calls
 *      no database function outside the allow-list — deletion happens ONLY inside the reviewed definer functions.
 * The database-side proof (function bodies and FK cascades on a real PostgreSQL) is daily-retention.integration.spec.ts.
 */
const REPO = path.resolve(__dirname, '../../../../..');
const read = (rel: string) => fs.readFileSync(path.join(REPO, rel), 'utf8');

/** Every file whose code runs inside the daily job's steps (the Worker side and the shared AI service). */
const STEP_SOURCES = [
  'packages/rab-worker/src/queues/rab-maintenance/daily-retention.job.ts',
  'packages/rab-worker/src/queues/rab-maintenance/token-cleanup.job.ts',
  'packages/rab-worker/src/queues/rab-maintenance/outbox-retention.job.ts',
  'packages/rab-worker/src/queues/rab-maintenance/personal-data-retention.job.ts',
  'packages/rab-server/src/modules/ai/services/ai-retention.service.ts',
];

/** Core functions the step code calls that write nothing (they read the bound tenant context). */
const STEP_READ_ONLY_FUNCTIONS = new Set([
  'core.current_workspace',
  // Phase D-1 §102 A1: the STABLE count functions of the 10 % guard (candidates and total; no write). The first one's name
  // contains "expire", so the destructive-verb check below accepts this list too.
  'core.count_expired_notifications',
  'core.worker_count_user_session_retention',
  'core.worker_count_login_history_retention',
]);

/** A core function whose name says it removes data. */
const DESTRUCTIVE_VERB = /purge|cleanup|delete|remove|prune|erase|truncate|drop|expire|sweep/;

/**
 * Destructive core functions OTHER Worker jobs call today, each reviewed with its own job and gate. Not part of the daily
 * retention job; listed so a NEW destructive call anywhere in the Worker fails this spec until it is reviewed.
 */
const OTHER_REVIEWED_DESTRUCTIVE_FUNCTIONS = new Set([
  'core.login_handoff_cleanup', // login-handoff-cleanup scan, single-use sign-in hand-offs 1 h past expiry
  'core.report_export_file_purge', // report exports (owner decision 29): the export's own file
  'core.report_export_file_sweep_expired',
  'core.worker_account_invite_cleanup_candidates', // account-invite cleanup, WORKER_INVITE_AUTO_DELETE_ENABLED (default false)
  'core.worker_delete_expired_invited_user',
  'core.worker_expire_account_invites',
]);

/**
 * `file:table` sites outside the daily job that DELETE from a table matching a protected pattern today. One, flagged for
 * the owner by idle-quiet E: the account-invite cleanup deletes a never-activated invited `user` row (owner-gated by
 * WORKER_INVITE_AUTO_DELETE_ENABLED, default false; an invited user who never signed in has no attendance or payroll rows).
 * A new site fails here.
 */
const KNOWN_PROTECTED_DELETE_SITES = new Set(['packages/rab-worker/src/queues/rab-maintenance/account-invite-cleanup.job.ts:core.user']);

const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

/**
 * Protected tables that exist in the schema today — the patterns must cover each of them. §84 C5 dropped the core copies of
 * the workspace tables: those are named in a workspace schema.
 */
const WS = 'workspace_0123456789abcdef0123456789abcdef';
const PROTECTED_TODAY = [
  'core.audit_log',
  'core.payroll_calendar',
  'core.payroll_calendar_period',
  'core.user',
  'core."user"',
  'core.organisation',
  'core.stored_file',
  ...['attendance', 'attendance_correction', 'payroll_record', 'payroll_run', 'shift', 'shift_assignment', 'shift_report', 'staff_profile', 'venue_role_rate'].map(
    (t) => `${WS}.${t}`,
  ),
];

describe('daily retention never deletes audit, attendance or payroll data (static allow-list)', () => {
  it('the target allow-list names no protected table; every step has at least one target', () => {
    expect(() => assertNoProtectedTargets()).not.toThrow();
    for (const t of DAILY_RETENTION_TARGETS) for (const table of t.tables) expect([table, isNeverDeleteTable(table)]).toEqual([table, false]);
    expect([...new Set(DAILY_RETENTION_TARGETS.map((t) => t.step))].sort()).toEqual([...DAILY_RETENTION_STEPS].sort());
  });

  it('the exact allow-list (a new target is a reviewed change of this list)', () => {
    expect(DAILY_RETENTION_TARGETS.flatMap((t) => t.tables).sort()).toEqual(
      [
        'core.ai_action_proposal',
        'core.ai_input_request',
        'core.ai_conversation',
        'core.ai_message',
        'core.ai_usage',
        'core.audit_ship_pending', // #432 O5 (a): unshipped outbox rows > 24 h, only while CREWFLOW_AUDIT_SINK=none
        'core.email_outbox',
        'core.login_handoff', // N3: cascade from core.user_session
        'core.login_history', // N4
        'core.notification', // N1/N2
        'core.oauth_transaction_state',
        'core.password_reset_token',
        'core.push_delivery',
        'core.push_delivery', // N1/N2: cascade from core.notification (also an outbox target)
        'core.realtime_event',
        'core.refresh_token',
        'core.user_session', // N3
        'core.worker_event',
      ].sort(),
    );
  });

  it('a protected table in the allow-list refuses (fail closed)', () => {
    for (const table of ['core.audit_log', 'core.attendance', 'core.payroll_record', 'workspace_x.attendance_correction']) {
      expect(() => assertNoProtectedTargets([{ step: 'outbox', fn: 'core.x()', tables: [table], window: 'x' }])).toThrow(/protected table/);
    }
  });

  it('the protected patterns cover every protected table of today', () => {
    expect(NEVER_DELETE_TABLE_PATTERNS.length).toBeGreaterThan(0);
    for (const table of PROTECTED_TODAY) expect([table, isNeverDeleteTable(table)]).toEqual([table, true]);
  });

  it.each(STEP_SOURCES)('%s: no DELETE / TRUNCATE / DROP of its own; only allow-listed definer functions are called', (rel) => {
    const source = read(rel);
    // Comments may describe what the definers do; strip them before looking at the code.
    const code = stripComments(source);
    expect(code).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(code).not.toMatch(/\bTRUNCATE\b/i);
    expect(code).not.toMatch(/\bDROP\s+(TABLE|SCHEMA)\b/i);
    const allowed = new Set(DAILY_RETENTION_TARGETS.map((t) => t.fn.replace(/\(.*$/, '')));
    // Review 3a: EVERY core function the step code calls — whatever its verb — is an allow-listed definer or a named
    // read-only helper. A new call (core.<anything>_*( ...)) fails here until it is reviewed into one of the two lists.
    const called = [...code.matchAll(/\bcore\.([a-z_][a-z0-9_]*)\s*\(/g)].map((m) => `core.${m[1]}`);
    expect(called.length).toBeGreaterThan(0);
    for (const fn of called) expect([rel, fn, allowed.has(fn) || STEP_READ_ONLY_FUNCTIONS.has(fn)]).toEqual([rel, fn, true]);
  });

  // Review 3a: the whole Worker source tree, not only the step files.
  it('across the whole Worker source: the allow-listed definers are called only by the daily job, every destructive core function is reviewed, and no DELETE / TRUNCATE reaches a protected table outside the listed exception', () => {
    const allowed = new Set(DAILY_RETENTION_TARGETS.map((t) => t.fn.replace(/\(.*$/, '')));
    const files = walk(path.join(REPO, 'packages/rab-worker/src')).filter((f) => f.endsWith('.ts') && !/\.spec\.ts$|[\/]__tests__[\/]/.test(f));
    expect(files.length).toBeGreaterThan(50);
    const stepFiles = new Set(STEP_SOURCES.map((r) => path.join(REPO, r)));
    const protectedSites = new Set<string>();
    for (const file of files) {
      const rel = path.relative(REPO, file).split(path.sep).join('/');
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      for (const m of code.matchAll(/\bcore\.([a-z_][a-z0-9_]*)\s*\(/g)) {
        const fn = `core.${m[1]}`;
        if (allowed.has(fn)) expect([rel, fn, stepFiles.has(file)]).toEqual([rel, fn, true]);
        if (DESTRUCTIVE_VERB.test(m[1]!)) {
          expect([rel, fn, allowed.has(fn) || OTHER_REVIEWED_DESTRUCTIVE_FUNCTIONS.has(fn) || STEP_READ_ONLY_FUNCTIONS.has(fn)]).toEqual([rel, fn, true]);
        }
      }
      for (const m of code.matchAll(/\b(?:DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?([A-Za-z_."]+)/gi)) {
        const table = m[1]!.replace(/"/g, '');
        if (!isNeverDeleteTable(table)) continue;
        protectedSites.add(`${rel}:${table}`);
        expect([rel, table, KNOWN_PROTECTED_DELETE_SITES.has(`${rel}:${table}`)]).toEqual([rel, table, true]);
      }
    }
    // The exception list only shrinks: a listed site that no longer exists must be removed from it.
    expect([...protectedSites].sort()).toEqual([...KNOWN_PROTECTED_DELETE_SITES].sort());
  });

  // Review 3b: the live-catalog cascade check (integration) sees every schema, but a CI database may hold few workspace
  // schemas. Statically: no workspace-schema structure (any level) declares a foreign key to a target table, so no
  // workspace table can cascade from, or be SET NULL by, a retention delete.
  it('no workspace-schema structure references a target table (no workspace dependents of what the job deletes)', () => {
    const dir = path.join(REPO, 'packages/rab-server/src/database/typeorm/workspace-schema');
    const files = walk(dir).filter((f) => /\.(ts|sql)$/.test(f) && !/\.spec\.ts$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    const targets = [...new Set(DAILY_RETENTION_TARGETS.flatMap((t) => t.tables))].map((t) => t.replace(/^core\./, ''));
    const re = new RegExp(String.raw`REFERENCES\s+(?:core\.)?"?(${targets.join('|')})"?\b`, 'i');
    for (const file of files) expect([path.relative(REPO, file), re.test(fs.readFileSync(file, 'utf8'))]).toEqual([path.relative(REPO, file), false]);
  });

  it('the outbox step can only reach its four definer functions (no dynamic table name)', () => {
    const source = read('packages/rab-worker/src/queues/rab-maintenance/outbox-retention.job.ts');
    const fns = [...source.matchAll(/purgeFn: '([a-z_.]+)'/g)].map((m) => m[1]).sort();
    expect(fns).toEqual(['core.purge_terminal_email_outbox', 'core.purge_terminal_push_delivery', 'core.purge_terminal_realtime_event', 'core.purge_terminal_worker_event']);
  });
});
