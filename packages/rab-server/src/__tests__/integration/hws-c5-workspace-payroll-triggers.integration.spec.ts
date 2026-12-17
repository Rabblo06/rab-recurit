import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { CORE_WORKSPACE_COPY_TABLES } from '../../database/typeorm/core/drop-core-workspace-copies-sql';
import { dispatchTriggerProblems, STATEMENT_TRIGGER_FUNCTION } from '../../database/typeorm/core/worker-dispatch-pointer-sql';
import { MIGRATION_LOCK_KEY } from '../../database/typeorm/scripts/migrate/migration-lock';
import { createUpgradeCommandHost } from '../../engine/core-modules/upgrade/upgrade-command-host';
import { HWS_CUTOVER_CORE_COPIES_SQL, runHwsCutover } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/hws-cutover';
import { assertCutoverFixtureDatabase } from './helpers/hws-fixtures';
import { provisionServerPath, provisionTypeScript, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * §84 C5, owner condition 2 (2026-12-17): once DropCoreWorkspaceCopies1786724500000 has dropped core.payroll_record and
 * core.payroll_run (and with them the core copies of their triggers), the payroll protection lives ONLY in each workspace
 * schema. On a real database, after C5 and after the HwsCutover step, with two workspaces (one built by the server path
 * core.provision_workspace, one by the TypeScript provisioner), every workspace schema's payroll tables carry exactly the
 * reviewed payroll triggers, ENABLED (tgenabled 'O'), each firing its reviewed function:
 *   - payroll_run: payroll_run_transition_guard → core.payroll_run_transition_guard() (review C-1, the guard the 0.7.0
 *     cutover gate read on core.payroll_run before C5 dropped it), plus the three owner-login grant-parity guards;
 *   - payroll_record: the statement-pointer set payroll_record_statement_pointer_{del,ins,trunc,upd} →
 *     core.worker_dispatch_pointer_statement_trg(), payroll_record_guard → core.payroll_record_guard(), plus the three
 *     grant-parity guards;
 *   - payroll_run_line, payslip, payslip_document: the three grant-parity guards each.
 * The list is pinned to the reviewed security posture golden (its `ws|trigger|` lines for these tables), so neither can
 * drift alone. dispatchTriggerProblems() (what check-rls-coverage runs in CI) reports nothing in that state. Denials, each in
 * a rolled-back transaction: a statement-pointer trigger disabled or dropped in ONE workspace is reported for that schema
 * (only) by both this test's check and dispatchTriggerProblems(); the transition guard and the record guard dropped or
 * disabled are reported by this test's check (dispatchTriggerProblems covers the dispatch pointers only).
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const WS_SCHEMA_RE = '^workspace_[0-9a-f]{32}$';

const PAYROLL_TABLES = ['payroll_record', 'payroll_run', 'payroll_run_line', 'payslip', 'payslip_document'] as const;
const GRANT_PARITY = 'core.owner_login_grant_parity_guard()';
const parity = (t: string) => ['delete', 'truncate', 'update'].map((op) => `${t}|_${t}_grant_parity_${op}|enabled=O|${GRANT_PARITY}`);
/** table|trigger|enabled|function, sorted as the golden posture sorts them. */
const EXPECTED_PAYROLL_TRIGGERS: readonly string[] = [
  ...parity('payroll_record'),
  'payroll_record|payroll_record_guard|enabled=O|core.payroll_record_guard()',
  ...['del', 'ins', 'trunc', 'upd'].map((s) => `payroll_record|payroll_record_statement_pointer_${s}|enabled=O|${STATEMENT_TRIGGER_FUNCTION}`),
  ...parity('payroll_run_line'),
  ...parity('payroll_run'),
  'payroll_run|payroll_run_transition_guard|enabled=O|core.payroll_run_transition_guard()',
  ...parity('payslip_document'),
  ...parity('payslip'),
];

type Query = (sql: string, params?: readonly unknown[]) => Promise<Array<Record<string, unknown>>>;

/** This test's check: per workspace schema, the payroll triggers differ from the expected set → one problem naming it. */
async function workspacePayrollTriggerProblems(query: Query): Promise<string[]> {
  const schemas = (await query(`SELECT nspname::text AS s FROM pg_namespace WHERE nspname ~ $1 ORDER BY 1`, [WS_SCHEMA_RE])).map((r) => String(r.s));
  const problems: string[] = [];
  for (const schema of schemas) {
    const rows = await query(
      `SELECT c.relname::text || '|' || t.tgname::text || '|enabled=' || t.tgenabled::text || '|' || t.tgfoid::regprocedure::text AS line
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = ANY ($2::text[]) AND NOT t.tgisinternal`,
      [schema, [...PAYROLL_TABLES]],
    );
    const got = rows.map((r) => String(r.line)).sort();
    const want = [...EXPECTED_PAYROLL_TRIGGERS].sort();
    if (got.join('\n') !== want.join('\n')) {
      const missing = want.filter((l) => !got.includes(l));
      const extra = got.filter((l) => !want.includes(l));
      problems.push(`${schema}: payroll triggers differ (missing or changed [${missing.join(', ')}]; unexpected [${extra.join(', ')}])`);
    }
  }
  return problems;
}

describeIfDb('§84 C5, owner condition 2: every workspace schema carries the payroll protection triggers after the cutover', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let a: SeededWorkspace;
  let b: SeededWorkspace;
  let sentinelAtStart = false;
  const adminQuery: Query = async (sql, params) => (await admin.query(sql, params as unknown[] | undefined)).rows;
  const rolledBack = async (fn: () => Promise<void>) => {
    await admin.query('BEGIN');
    try {
      await fn();
    } finally {
      await admin.query('ROLLBACK');
    }
  };
  const activeNow = async () => Number((await admin.query('SELECT count(*)::int AS n FROM core.hws_cutover_activation')).rows[0].n) === 1;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    sentinelAtStart = await activeNow();
    a = await seedWorkspace(admin, `c5-trg-a-${SFX}`);
    b = await seedWorkspace(admin, `c5-trg-b-${SFX}`);
    expect(await provisionServerPath(appUrl, a)).toBe('READY');
    expect(await provisionTypeScript(adminUrl, b)).toBe('READY');
    // The cutover, as the migrate-on-start child runs it: the runtime login holding the migration lock.
    await app.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY.toString()]);
    try {
      const report = await runHwsCutover(
        { query: (async (sql: string, params?: unknown[]) => (await app.query(sql, params)).rows) as never, log: () => undefined, host: createUpgradeCommandHost({ env: {} }) },
        { workspaceIds: [a.id, b.id] },
      );
      expect(report.workspaces.map((w) => w.status).every((s) => s === 'nothing-to-copy' || s === 'already-verified')).toBe(true);
      expect(report.workspaces).toHaveLength(2);
    } finally {
      await app.query('SELECT pg_advisory_unlock_all()');
    }
  });

  afterAll(async () => {
    // The workspaces are removed by the per-file fixture environment. The one-way sentinel is put back as it was (this
    // disposable TEST database only, through the same guard as the cutover spec).
    if (admin && !sentinelAtStart) {
      await assertCutoverFixtureDatabase({ query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params as unknown[])).rows });
      await admin.query('DELETE FROM core.hws_cutover_activation');
    }
    await app?.end();
    await admin?.end();
  });

  it('C5 has run on this database: its migration is recorded and none of the 23 old core copies (core.payroll_record, core.payroll_run among them) exists', async () => {
    expect((await admin.query(`SELECT count(*)::int AS n FROM core.migrations WHERE name = 'DropCoreWorkspaceCopies1786724500000'`)).rows[0].n).toBe(1);
    expect((await app.query(HWS_CUTOVER_CORE_COPIES_SQL, [[...CORE_WORKSPACE_COPY_TABLES]])).rows).toEqual([]);
    expect(CORE_WORKSPACE_COPY_TABLES).toEqual(expect.arrayContaining(['payroll_record', 'payroll_run']));
    for (const ws of [a, b]) expect((await admin.query('SELECT state FROM core.hws_cutover_state WHERE workspace_id = $1', [ws.id])).rows[0]?.state).toBe('verified');
  });

  it('the expected list is exactly the reviewed posture golden for these tables (all three PG goldens)', () => {
    const dir = join(__dirname, '../../database/typeorm/core');
    const tables = new Set<string>(PAYROLL_TABLES);
    for (const file of ['security-posture.golden.txt', 'security-posture.workspace.pg17.golden.txt', 'security-posture.workspace.pg18.golden.txt']) {
      const lines = readFileSync(join(dir, file), 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.startsWith('ws|trigger|') && tables.has(l.split('|')[2]!))
        .map((l) => l.slice('ws|trigger|'.length));
      expect([...lines].sort()).toEqual([...EXPECTED_PAYROLL_TRIGGERS].sort());
    }
  });

  it('every workspace schema (both new ones among them) carries exactly the payroll triggers, enabled, each firing its function; dispatchTriggerProblems() is []', async () => {
    const schemas = (await adminQuery(`SELECT nspname::text AS s FROM pg_namespace WHERE nspname ~ $1`, [WS_SCHEMA_RE])).map((r) => r.s);
    expect(schemas).toEqual(expect.arrayContaining([a.schema, b.schema]));
    expect(await workspacePayrollTriggerProblems(adminQuery)).toEqual([]);
    expect(await dispatchTriggerProblems(adminQuery)).toEqual([]);
  });

  const reportedFor = (problems: string[], schema: string, prefix = `${schema}.payroll_record: dispatch pointer triggers are [`) => problems.some((p) => p.startsWith(prefix));

  it.each([
    ['DISABLE', (s: string) => `ALTER TABLE "${s}".payroll_record DISABLE TRIGGER payroll_record_statement_pointer_ins`],
    ['DROP', (s: string) => `DROP TRIGGER payroll_record_statement_pointer_del ON "${s}".payroll_record`],
  ] as const)('denial: %s one statement-pointer trigger in ONE workspace → reported for that schema only, by both checks', async (_verb, ddl) => {
    await rolledBack(async () => {
      await admin.query(ddl(a.schema));
      const mine = await workspacePayrollTriggerProblems(adminQuery);
      expect(reportedFor(mine, a.schema, `${a.schema}: payroll triggers differ`)).toBe(true);
      expect(reportedFor(mine, b.schema, `${b.schema}: `)).toBe(false);
      const dispatch = await dispatchTriggerProblems(adminQuery);
      expect(reportedFor(dispatch, a.schema)).toBe(true);
      expect(reportedFor(dispatch, b.schema)).toBe(false);
    });
    // Rolled back: the state is clean again.
    expect(await workspacePayrollTriggerProblems(adminQuery)).toEqual([]);
    expect(await dispatchTriggerProblems(adminQuery)).toEqual([]);
  });

  it.each([
    ['DROP the transition guard', (s: string) => `DROP TRIGGER payroll_run_transition_guard ON "${s}".payroll_run`],
    ['DISABLE the transition guard', (s: string) => `ALTER TABLE "${s}".payroll_run DISABLE TRIGGER payroll_run_transition_guard`],
    ['DROP the record guard', (s: string) => `DROP TRIGGER payroll_record_guard ON "${s}".payroll_record`],
    ['DISABLE the record guard', (s: string) => `ALTER TABLE "${s}".payroll_record DISABLE TRIGGER payroll_record_guard`],
  ] as const)('denial: %s in ONE workspace → reported for that schema only', async (_what, ddl) => {
    await rolledBack(async () => {
      await admin.query(ddl(b.schema));
      const mine = await workspacePayrollTriggerProblems(adminQuery);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatch(new RegExp(`^${b.schema}: payroll triggers differ`));
    });
    expect(await workspacePayrollTriggerProblems(adminQuery)).toEqual([]);
  });

  it('denial: the transition guard re-pointed at another function (same name, enabled) is reported', async () => {
    await rolledBack(async () => {
      await admin.query(`DROP TRIGGER payroll_run_transition_guard ON "${a.schema}".payroll_run`);
      await admin.query(`CREATE TRIGGER payroll_run_transition_guard BEFORE UPDATE ON "${a.schema}".payroll_run FOR EACH ROW EXECUTE FUNCTION core.payroll_record_guard()`);
      expect((await workspacePayrollTriggerProblems(adminQuery)).some((p) => p.startsWith(`${a.schema}: payroll triggers differ`))).toBe(true);
    });
  });
});
