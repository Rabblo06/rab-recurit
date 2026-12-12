import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * M9 load-test index fix (LoadTestListIndexes1786724310000; packages/rab-docker/docs/hardening/LOAD-TEST.md §5): EXPLAIN
 * regression test for the statement it serves, planned as the RUNTIME LOGIN. (Batch D, after Part C4: the core.attendance
 * index and its tests are gone; the runtime reads attendance only from the workspace schemas.)
 *
 *  - The shift-report list's per-report delivery count (`eo.attachment_file_id = b.final_file_id`, ShiftReportService) must be
 *    an index probe of email_outbox_attachment_file_idx, never a sequential scan of the outbox per report.
 *
 * Method as index-fix-claim-plans (rab-worker): the test cluster's superuser seeds synthetic rows in ONE transaction that is
 * always rolled back (replica mode skips the foreign-key and trigger checks of the synthetic parents), ANALYZEs inside it,
 * then `SET LOCAL ROLE crewflow_owner` (NOBYPASSRLS; FORCE RLS) with the transaction-local GUCs
 * TenantContextService binds, so the plans carry the production RLS predicates. Asserted on SHAPE only (the index, no Sort,
 * no sequential scan of the outbox); timings are printed, never asserted.
 *
 * The statement fragment the index depends on are COPIES of the service source; the first test proves they still occur
 * there verbatim, so a change of the delivery join fails here instead of silently losing the index.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(300_000);

const ORG = '1e000000-0000-4000-8000-000000000001';
const WS_BIG = '1e000000-0000-4000-8000-0000000000b1';
const WS_SMALL = '1e000000-0000-4000-8000-0000000000b2';
const FILE = '1e000000-0000-4000-8000-0000000000f1';
/** One internal manager per workspace (manager_profile.user_id is unique). */
const MANAGER: Record<string, string> = { [WS_BIG]: '1e000000-0000-4000-8000-0000000000c1', [WS_SMALL]: '1e000000-0000-4000-8000-0000000000c2' };
const OUTBOX = 40_000;

const usesIndex = (name: string) => new RegExp(`(Index Scan( Backward)? using|Index Only Scan using|Bitmap Index Scan on) ${name}( |$)`, 'm');
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const source = (rel: string) => squash(readFileSync(join(__dirname, '..', '..', rel), 'utf8'));

describeIfDb('M9 load-test index: report delivery probe as the runtime login (EXPLAIN regression)', () => {
  let admin: Client;

  const explain = async (label: string, sql: string, params: unknown[] = []): Promise<string> => {
    await admin.query('SAVEPOINT plan');
    let plan = '';
    try {
      const { rows } = await admin.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params);
      plan = rows.map((r: Record<string, string>) => r['QUERY PLAN']).join('\n');
    } finally {
      await admin.query('ROLLBACK TO SAVEPOINT plan');
    }
    // eslint-disable-next-line no-console
    console.log(`--- ${label}\n${plan}`);
    return plan;
  };

  /** TenantContextService.bindGucs, as the runtime login (transaction-local); the workspace's internal manager. */
  const asRuntime = async (workspaceId: string) => {
    await admin.query('SET LOCAL ROLE crewflow_owner');
    await admin.query(
      `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true),
              set_config('rab.role', 'manager', true), set_config('rab.actor_type', 'user', true), set_config('rab.team_shift_id', '', true),
              set_config('rab.team_staff_id', '', true), set_config('rab.admin_scope', '', true), set_config('rab.upgrade_scope', '', true),
              set_config('search_path', 'core', true), set_config('jit', 'off', true)`,
      [ORG, workspaceId, MANAGER[workspaceId]],
    );
  };

  beforeAll(async () => {
    admin = new Client({ connectionString: integrationTestDatabase().adminUrl });
    await admin.connect();
    await admin.query('BEGIN');
    // Synthetic rows only, never committed. Replica mode skips the FK / trigger checks of the synthetic parents (superuser).
    await admin.query(`SET LOCAL session_replication_role = replica`);
    await admin.query(`INSERT INTO core.organisation (id, name, slug) VALUES ($1, 'idx-m9', 'idx-m9-load-test')`, [ORG]);
    for (const [workspaceId, userId] of Object.entries(MANAGER)) {
      await admin.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'internal', $3)`, [ORG, userId, workspaceId]);
    }
    // Outbox: 2 % of the rows carry an attachment (final timesheets, statements), two of them the report file under test.
    await admin.query(
      `INSERT INTO core.email_outbox (organisation_id, job_type, status, recipient_email, rendered_subject, created_at, updated_at, sent_at, attachment_file_id)
       SELECT $1, 'NOTIFICATION', 'SENT', 'idx' || g || '@example.test', 's', now() - make_interval(mins => g), now() - make_interval(mins => g), now() - make_interval(mins => g),
              CASE WHEN g <= 2 THEN $2::uuid WHEN g % 50 = 0 THEN gen_random_uuid() END
         FROM generate_series(1, $3) g`,
      [ORG, FILE, OUTBOX],
    );
    await admin.query(`SET LOCAL session_replication_role = origin`);
    await admin.query('ANALYZE core.email_outbox');
  });

  afterAll(async () => {
    await admin?.query('ROLLBACK').catch(() => undefined);
    await admin?.end().catch(() => undefined);
  });

  it('the delivery join the index serves still occurs verbatim in the service', () => {
    // The per-report delivery LATERAL (the alias of the report row differs between the one-statement and the page-first list).
    expect(source('modules/attendance/services/shift-report.service.ts')).toMatch(/eo\.attachment_file_id = [a-z]+\.final_file_id/);
  });

  it('the index exists and is VALID', async () => {
    const { rows } = await admin.query(
      `SELECT c.relname, i.indisvalid AND i.indisready AS ok FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relnamespace = 'core'::regnamespace AND c.relname = ANY($1) ORDER BY 1`,
      [['email_outbox_attachment_file_idx']],
    );
    expect(rows).toEqual([{ relname: 'email_outbox_attachment_file_idx', ok: true }]);
  });

  it('report delivery count for one final timesheet: an index probe of email_outbox_attachment_file_idx, no Seq Scan of the outbox', async () => {
    await admin.query('SAVEPOINT ctx');
    await asRuntime(WS_BIG);
    const plan = await explain(
      'delivery count',
      `SELECT count(*) FILTER (WHERE eo.status = 'SENT') AS d_sent FROM core.email_outbox eo WHERE eo.attachment_file_id = $1 AND eo.status <> 'CANCELLED'`,
      [FILE],
    );
    await admin.query('ROLLBACK TO SAVEPOINT ctx');
    expect(plan).toMatch(usesIndex('email_outbox_attachment_file_idx'));
    expect(plan).not.toMatch(/Seq Scan on email_outbox/);
  });
});
