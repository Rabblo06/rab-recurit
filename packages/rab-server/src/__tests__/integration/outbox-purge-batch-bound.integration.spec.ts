import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { boundedPurgeBody, previousPurgeBody, PURGE_FUNCTION_STATE_SQL } from '../../database/typeorm/core/outbox-purge-batch-bound-sql';
import { OUTBOX_PURGE_SPECS } from '../../database/typeorm/core/outbox-retention-sql';

/**
 * BUG-046 (OutboxPurgeBatchBound1786724535000): one call of core.purge_terminal_<table>(p_retention, p_batch) deletes at most
 * p_batch rows, whatever join plan PostgreSQL picks.
 *
 * Before the fix the DELETE used `id IN (SELECT ... LIMIT p_batch FOR UPDATE SKIP LOCKED)`. Planned as a Nested Loop Semi
 * Join, the LIMIT subquery re-ran for each outer row and skipped the rows the DELETE had already removed, so one call deleted
 * every eligible row (measured on PostgreSQL 16.15: batch 2, 5 eligible rows, one call deleted 5). The daily retention job's
 * integration test caught it as "capped = false" (ci-worker run 52231143760).
 *
 * For each of the four tables, on its own connection and inside ONE transaction that is always rolled back (nothing is left
 * for other suites): the test cluster's superuser seeds a synthetic organisation with 7 eligible rows (terminal, 40 days
 * old) plus rows that must survive (non-terminal and old, terminal and young, another organisation's). Then, with the
 * tenant bound and as the runtime login (the role production calls the function as):
 *
 *  - planner as configured, and planner forced to a nested loop (`SET LOCAL enable_hashjoin / enable_mergejoin /
 *    enable_hashagg / enable_sort = off`): purge(30 days, 2) returns 2, 2, 2, 1, 0, and the rows that must survive are all still there;
 *  - the forced plan really is the one that broke the old body: the PREVIOUS body, created as a temporary function in the
 *    same rolled-back transaction, deletes more than 2 rows in one call under it (so a planner change that stops forcing the
 *    nested loop fails this test instead of silently proving nothing). For that step only (inside a savepoint) materialization,
 *    sequential and bitmap scans are also off, the table's other indexes (and the constraints they back) are dropped, and
 *    the plan is checked to be a Nested Loop Semi Join with no Materialize whose outer side is an index scan on
 *    <table>_terminal_purge_idx (so the outer rows come in age order);
 *  - the deployed functions are exactly the migration's bodies (definer, owner crewflow, pinned search_path);
 *  - worker_event keeps BUG-014 (WorkerEventNoShowRetention1786724510000): a terminal `no_show` row older than the window
 *    (the provisional no-show flag, an attendance record kept 6 years) survives the bounded purge, under the forced plan.
 *
 * CI runs this file on PostgreSQL 16 (ci-server) and on 16, 17 and 18 (ci-twenty-tests, catalogue matrix).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(120_000);

const ORG = 'b0460000-0000-4000-8000-000000000001';
const OTHER = 'b0460000-0000-4000-8000-000000000002';
const ELIGIBLE = 7;
const BATCH = 2;
const EXPECTED = [2, 2, 2, 1, 0];

type Spec = (typeof OUTBOX_PURGE_SPECS)[number];

/** One synthetic row of `table` per g (superuser, replica mode: the synthetic parents are not checked); row g is g seconds older. */
function insertSql(s: Spec): string {
  switch (s.table) {
    case 'email_outbox':
      return `INSERT INTO core.email_outbox (organisation_id, job_type, status, recipient_email, rendered_subject, sent_at, failed_at, created_at, updated_at)
              SELECT $1, 'NOTIFICATION', $2, 'bug046-' || g || '@example.test', 's',
                     CASE WHEN $2 = 'SENT' THEN now() - make_interval(days => $3) - g * interval '1 second' END,
                     CASE WHEN $2 = 'FAILED' THEN now() - make_interval(days => $3) - g * interval '1 second' END,
                     now() - make_interval(days => $3 + 1), now() - make_interval(days => $3) - g * interval '1 second'
                FROM generate_series($4, 1, -1) g`;
    case 'push_delivery':
      return `INSERT INTO core.push_delivery (organisation_id, notification_id, push_device_id, status, accepted_at, created_at, updated_at)
              SELECT $1, gen_random_uuid(), gen_random_uuid(), $2,
                     CASE WHEN $2 = 'ACCEPTED' THEN now() - make_interval(days => $3) - g * interval '1 second' END,
                     now() - make_interval(days => $3 + 1), now() - make_interval(days => $3) - g * interval '1 second'
                FROM generate_series($4, 1, -1) g`;
    default:
      return `INSERT INTO core.${s.table} (organisation_id, workspace_id, event_key, event_type, entity_type, entity_id, status, processed_at, updated_at)
              SELECT $1, NULL, 'bug046-' || gen_random_uuid(), 't', 'e', gen_random_uuid(), $2,
                     CASE WHEN $2 = 'completed' THEN now() - make_interval(days => $3) - g * interval '1 second' END,
                     now() - make_interval(days => $3) - g * interval '1 second'
                FROM generate_series($4, 1, -1) g`;
  }
}
const pendingStatus = (s: Spec) => (s.table === 'email_outbox' || s.table === 'push_delivery' ? 'PENDING' : 'pending');

describeIfDb('BUG-046: a purge call deletes at most p_batch rows, under any join plan (integration)', () => {
  const db = integrationTestDatabase();
  let runtimeRole: string;

  beforeAll(async () => {
    const app = new Client({ connectionString: db.appUrl });
    await app.connect();
    try {
      runtimeRole = (await app.query('SELECT current_user AS r')).rows[0].r as string;
    } finally {
      await app.end();
    }
  });

  it('the deployed functions are the migration bodies (definer, owner crewflow, pinned search_path)', async () => {
    const admin = new Client({ connectionString: db.adminUrl });
    await admin.connect();
    try {
      const rows = (await admin.query(PURGE_FUNCTION_STATE_SQL, [OUTBOX_PURGE_SPECS.map((s) => `purge_terminal_${s.table}`), OUTBOX_PURGE_SPECS.map(boundedPurgeBody)])).rows;
      expect(rows).toEqual(
        OUTBOX_PURGE_SPECS.map((s) => ({ name: `purge_terminal_${s.table}`, n: 1, definer: true, owner_ok: true, config_ok: true, body_ok: true })).sort((a, b) => a.name.localeCompare(b.name)),
      );
    } finally {
      await admin.end();
    }
  });

  it(`worker_event, planner nested loop forced: a no_show row older than the window survives the bounded purge (BUG-014)`, async () => {
    const c = new Client({ connectionString: db.adminUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      if (!(await c.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows[0].rolsuper) throw new Error('needs the test cluster superuser');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`INSERT INTO core.organisation (id, name, slug) VALUES ($1, 'bug046-a', 'bug046-a')`, [ORG]);
      // 3 eligible events of another type, and one old no_show flag in each terminal status (all 40 days old).
      await c.query(
        `INSERT INTO core.worker_event (organisation_id, workspace_id, event_key, event_type, entity_type, entity_id, status, processed_at, last_error_at, updated_at)
         SELECT $1, NULL, 'bug046-' || gen_random_uuid(), t.event_type, 'e', gen_random_uuid(), t.status,
                CASE WHEN t.status = 'completed' THEN now() - interval '40 days' - g * interval '1 second' END,
                CASE WHEN t.status = 'failed' THEN now() - interval '40 days' - g * interval '1 second' END,
                now() - interval '40 days' - g * interval '1 second'
           FROM (VALUES ('t', 'completed', 3), ('no_show', 'completed', 1), ('no_show', 'failed', 1), ('no_show', 'cancelled', 1)) AS t(event_type, status, k),
                generate_series(1, t.k) g`,
        [ORG],
      );
      await c.query('SET LOCAL session_replication_role = origin');
      const count = async (type: string) => Number((await c.query(`SELECT count(*)::int AS n FROM core.worker_event WHERE organisation_id = $1 AND event_type = $2`, [ORG, type])).rows[0].n);
      expect([await count('t'), await count('no_show')]).toEqual([3, 3]);
      await c.query('SET LOCAL enable_hashjoin = off');
      await c.query('SET LOCAL enable_mergejoin = off');
      await c.query('SET LOCAL enable_hashagg = off');
      await c.query('SET LOCAL enable_sort = off');
      await c.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', '', true), set_config('rab.user_id', '', true)`, [ORG]);
      await c.query(`SELECT set_config('role', $1, true)`, [runtimeRole]);
      const calls: number[] = [];
      for (let i = 0; i < 3; i++) calls.push(Number((await c.query(`SELECT core.purge_terminal_worker_event(interval '30 days', $1) AS n`, [BATCH])).rows[0].n));
      // The largest batch finds nothing more: a no_show row is never a candidate.
      calls.push(Number((await c.query(`SELECT core.purge_terminal_worker_event(interval '30 days', 10000) AS n`)).rows[0].n));
      expect(calls).toEqual([2, 1, 0, 0]);
      await c.query('RESET role');
      expect([await count('t'), await count('no_show')]).toEqual([0, 3]);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end().catch(() => undefined);
    }
  });

  for (const plan of ['as configured', 'nested loop forced'] as const) {
    it.each(OUTBOX_PURGE_SPECS.map((s) => [s.table, s] as const))(`%s, planner ${plan}: purge(30 days, ${BATCH}) returns ${EXPECTED.join(', ')}; nothing else is deleted`, async (table, s) => {
      const c = new Client({ connectionString: db.adminUrl });
      await c.connect();
      try {
        await c.query('BEGIN');
        if (!(await c.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows[0].rolsuper) throw new Error('needs the test cluster superuser');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(`INSERT INTO core.organisation (id, name, slug) VALUES ($1, 'bug046-a', 'bug046-a'), ($2, 'bug046-b', 'bug046-b')`, [ORG, OTHER]);
        const terminal = s.terminal[0]!;
        await c.query(insertSql(s), [ORG, terminal, 40, ELIGIBLE]); // eligible
        await c.query(insertSql(s), [ORG, terminal, 2, 2]); // terminal but inside the window
        await c.query(insertSql(s), [ORG, pendingStatus(s), 40, 2]); // old but not terminal
        await c.query(insertSql(s), [OTHER, terminal, 40, 3]); // another organisation's
        await c.query('SET LOCAL session_replication_role = origin');
        // sql-injection-reviewed: table names come from OUTBOX_PURGE_SPECS (code constants)
        const count = async (org: string) => Number((await c.query(`SELECT count(*)::int AS n FROM core.${table} WHERE organisation_id = $1`, [org])).rows[0].n);
        expect([await count(ORG), await count(OTHER)]).toEqual([ELIGIBLE + 4, 3]);
        if (plan === 'nested loop forced') {
          await c.query('SET LOCAL enable_hashjoin = off');
          await c.query('SET LOCAL enable_mergejoin = off');
          await c.query('SET LOCAL enable_hashagg = off');
          await c.query('SET LOCAL enable_sort = off'); // also rules out a sort-unique of the subquery as the outer side
        }

        await c.query('SAVEPOINT fresh');
        if (plan === 'nested loop forced') {
          // The forced plan reproduces the bug on the previous body (temporary copy, superuser, same transaction).
          // The old body over-deletes only when the LIMIT subquery is re-run for each outer row AND the outer rows come in
          // age order (each one is then among the p_batch oldest left). The planner can lose either, depending on the
          // table's statistics (as in a ci-server shard where other suites have used the table; reproduced on PostgreSQL 16):
          //  - a Materialize node over the subquery runs it once: so materialization is turned off here;
          //  - an outer Seq Scan, Bitmap Heap Scan or plain organisation_id index scan walks the rows in physical order, and
          //    physical order is not insertion order on a shared table (a new row can land on a page the free space map
          //    offers, or reuse a freed line pointer, after other suites' deletes and vacuum): so sequential and bitmap scans
          //    are turned off, and the outer side is checked to be an index scan on <table>_terminal_purge_idx, the
          //    (organisation_id, <age>) index of exactly the terminal rows, which returns them in age order;
          //  - another index that also serves the outer filter (realtime_event_org_idx / worker_event_org_idx on
          //    organisation_id, worker_event_status_idx on status) walks the rows in its own key order, then physical
          //    order, and the planner picks it over <table>_terminal_purge_idx when the shared table's statistics make it
          //    look cheaper (ci-server, #499's batch: realtime_event_org_idx), and a full scan of the primary key (id
          //    order, which the join on id makes look useful) can win on a small table (reproduced on PostgreSQL 16:
          //    email_outbox_pkey): so every other index of the table is dropped, a constraint's index by dropping the
          //    constraint (no foreign key references these four tables), and the test checks that
          //    <table>_terminal_purge_idx is then the table's only index. With sequential, bitmap and other index scans
          //    gone, it is the one outer path left that is not disabled, whatever the statistics.
          // All of this happens inside the savepoint only: ROLLBACK TO SAVEPOINT below undoes the settings and restores
          // every dropped index and constraint (DDL is transactional; the subtransaction's locks are released with it), so
          // the bounded body's assertions run under exactly the GUCs above and on the table as migrated. The plan of the
          // previous DELETE is checked before the count.
          await c.query('SET LOCAL enable_material = off');
          await c.query('SET LOCAL enable_seqscan = off');
          await c.query('SET LOCAL enable_bitmapscan = off');
          const otherIndexes = async () =>
            (
              await c.query(
                `SELECT i.relname AS index_name, k.conname AS constraint_name
                   FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid
                   LEFT JOIN pg_catalog.pg_constraint k ON k.conindid = x.indexrelid AND k.conrelid = x.indrelid
                  WHERE x.indrelid = $1::regclass AND i.relname <> $2
                  ORDER BY i.relname`,
                [`core.${table}`, `${table}_terminal_purge_idx`],
              )
            ).rows as { index_name: string; constraint_name: string | null }[];
          const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
          for (const { index_name, constraint_name } of await otherIndexes()) {
            // sql-injection-reviewed: table name from OUTBOX_PURGE_SPECS; index and constraint names read from pg_catalog, quoted as identifiers
            await c.query(constraint_name ? `ALTER TABLE core.${table} DROP CONSTRAINT ${ident(constraint_name)}` : `DROP INDEX core.${ident(index_name)}`);
          }
          expect(await otherIndexes()).toEqual([]);
          const previousDelete = /DELETE FROM[\s\S]*?(?=;)/
            .exec(previousPurgeBody(s))![0]
            .replace(/\bv_org\b/g, `'${ORG}'::uuid`)
            .replace(/\bp_batch\b/g, String(BATCH))
            .replace(/\bp_retention\b/g, `interval '30 days'`);
          // sql-injection-reviewed: the frozen previous body (code constant) with the test's own constants substituted
          const shape = (await c.query(`EXPLAIN (COSTS OFF) ${previousDelete}`)).rows.map((r: Record<string, string>) => r['QUERY PLAN']).join('\n');
          expect(shape).toMatch(/Nested Loop Semi Join/);
          expect(shape).not.toMatch(/Materialize/);
          expect(shape).toMatch(new RegExp(`Index Scan using ${table}_terminal_purge_idx on ${table} o\\b`));
          await c.query(`CREATE FUNCTION pg_temp.bug046_previous(p_retention interval, p_batch integer) RETURNS integer LANGUAGE plpgsql AS $f$${previousPurgeBody(s).replace(/core\.current_org\(\)/, `'${ORG}'::uuid`)}$f$`);
          const once = Number((await c.query(`SELECT pg_temp.bug046_previous(interval '30 days', ${BATCH}) AS n`)).rows[0].n);
          expect(once).toBeGreaterThan(BATCH);
          await c.query('ROLLBACK TO SAVEPOINT fresh');
        }

        await c.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', '', true), set_config('rab.user_id', '', true)`, [ORG]);
        await c.query(`SELECT set_config('role', $1, true)`, [runtimeRole]);
        const calls: number[] = [];
        for (let i = 0; i < EXPECTED.length; i++) {
          // sql-injection-reviewed: table name from OUTBOX_PURGE_SPECS; values are bound
          calls.push(Number((await c.query(`SELECT core.purge_terminal_${table}(interval '30 days', $1) AS n`, [BATCH])).rows[0].n));
        }
        expect(calls).toEqual(EXPECTED);
        await c.query('RESET role');
        expect([await count(ORG), await count(OTHER)]).toEqual([4, 3]); // young + non-terminal kept; the other organisation untouched
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end().catch(() => undefined);
      }
    });
  }
});
