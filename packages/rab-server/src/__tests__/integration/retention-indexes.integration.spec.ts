import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { RetentionIndexes1786724550000 } from '../../database/typeorm/core/migrations/1786724550000-RetentionIndexes';
import { RETENTION_INDEX_PROBE_SQL, RETENTION_INDEXES, retentionIndexMismatches } from '../../database/typeorm/core/retention-indexes-sql';

/**
 * Phase D-1 retention (SQL-REVIEW §93.0, RetentionIndexes1786724550000), on the CI database built from migrations
 * (PostgreSQL 16/17/18):
 *  - both indexes exist, valid and ready, with exactly the approved definition, owned by their table's owner;
 *  - the migration is re-runnable outside a transaction (no CREATE or DROP on the built state);
 *  - the purge scans can use them: the per-organisation notification age range and the system-wide login_history age range
 *    plan an index scan on them with sequential scans disabled (a reachability check, not a cost claim).
 * Nothing is deleted; no row is written.
 */
jest.setTimeout(120_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('Phase D-1 retention indexes (§93.0)', () => {
  const resolved = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: resolved.adminUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin?.end();
  });

  it('both indexes exist with the approved definition, valid and ready, owned by the table owner', async () => {
    for (const index of RETENTION_INDEXES) {
      const rows = (await admin.query(RETENTION_INDEX_PROBE_SQL, [index.name])).rows;
      expect(rows).toHaveLength(1);
      expect(retentionIndexMismatches(index, rows[0])).toEqual([]);
      expect(rows[0]).toMatchObject({ valid: true, ready: true, index_owner: index.owner, table_owner: index.owner });
    }
  });

  it('the migration is re-runnable outside a transaction: up() on the built state sends no CREATE or DROP', async () => {
    const sent: string[] = [];
    const runner = {
      isTransactionActive: false,
      query: async (sql: string, params?: unknown[]) => {
        sent.push(sql.replace(/\s+/g, ' ').trim());
        return (await admin.query(sql, params)).rows;
      },
    };
    await new RetentionIndexes1786724550000().up(runner as never);
    expect(sent.filter((s) => /^(CREATE|DROP) INDEX/.test(s))).toEqual([]);
  });

  it('the purge predicates can use the indexes (sequential scans off, inside a rolled-back transaction)', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL enable_seqscan = off');
      const plan = async (sql: string) => JSON.stringify((await admin.query(`EXPLAIN (FORMAT JSON) ${sql}`)).rows);
      expect(
        await plan(`SELECT n.id FROM core.notification n WHERE n.organisation_id = '00000000-0000-4000-8000-000000000001' AND n.created_at < now() - interval '90 days' ORDER BY n.created_at LIMIT 1000`),
      ).toContain('notification_org_created_idx');
      expect(await plan(`SELECT h.id FROM core.login_history h WHERE h.created_at < now() - interval '365 days' ORDER BY h.created_at LIMIT 1000`)).toContain(
        'login_history_created_at_idx',
      );
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
