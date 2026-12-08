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
  'packages/rab-server/src/modules/ai/services/ai-retention.service.ts',
];

/** Protected tables that exist in the schema today — the patterns must cover each of them. */
const PROTECTED_TODAY = [
  'core.audit_log',
  'core.attendance',
  'core.attendance_correction',
  'core.payroll_calendar',
  'core.payroll_calendar_period',
  'core.payroll_record',
  'core.payroll_run',
  'core.shift',
  'core.shift_assignment',
  'core.shift_report',
  'core.staff_profile',
  'core.venue_role_rate',
  'core.user',
  'core."user"',
  'core.organisation',
  'core.stored_file',
  'workspace_0123456789abcdef0123456789abcdef.attendance',
  'workspace_0123456789abcdef0123456789abcdef.payroll_record',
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
        'core.email_outbox',
        'core.oauth_transaction_state',
        'core.password_reset_token',
        'core.push_delivery',
        'core.realtime_event',
        'core.refresh_token',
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
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    expect(code).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(code).not.toMatch(/\bTRUNCATE\b/i);
    expect(code).not.toMatch(/\bDROP\s+(TABLE|SCHEMA)\b/i);
    const allowed = new Set(DAILY_RETENTION_TARGETS.map((t) => t.fn.replace(/\(.*$/, '')));
    // Every purge / cleanup function the code names must be on the allow-list.
    const called = [...code.matchAll(/core\.([a-z_]*(?:purge|cleanup)[a-z_]*)/g)].map((m) => `core.${m[1]}`);
    for (const fn of called) expect([rel, fn, allowed.has(fn)]).toEqual([rel, fn, true]);
  });

  it('the outbox step can only reach its four definer functions (no dynamic table name)', () => {
    const source = read('packages/rab-worker/src/queues/rab-maintenance/outbox-retention.job.ts');
    const fns = [...source.matchAll(/purgeFn: '([a-z_.]+)'/g)].map((m) => m[1]).sort();
    expect(fns).toEqual(['core.purge_terminal_email_outbox', 'core.purge_terminal_push_delivery', 'core.purge_terminal_realtime_event', 'core.purge_terminal_worker_event']);
  });
});
