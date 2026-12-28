import 'reflect-metadata';
import { randomBytes } from 'node:crypto';

import { Client } from 'pg';
import { MigrationInterface, QueryRunner } from 'typeorm';

import { coreDataSourceOptions } from '../../database/typeorm/core/core.datasource';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { GuardedTarget, runLockedMigrations } from '../../database/typeorm/scripts/migrate/locked-migration-runner';
import {
  assertMigrationApproval,
  LEGACY_MIGRATION_APPROVAL,
  MigrationApprovalError,
  migrationApprovalToken,
} from '../../database/typeorm/scripts/migrate/migration-approval';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Final review F5, on the real locked runner and the disposable test database: the approval gate runs on the pending set
 * read AFTER the migration lock, as the last gate before MigrationExecutor, so a refused approval applies nothing.
 *
 * One probe migration is added to the code's list (dataSourceOverrides), so at least that one is pending (on a database
 * that is behind this branch, the branch's own migrations are pending too; the refusal cases work either way and apply
 * nothing). Its up() only records that it ran. The approved case runs ONLY when the probe is the single pending migration
 * (a fully migrated harness database, as in CI): it lets the probe apply and deletes its ledger row again in `finally`, and
 * it never applies a real migration. Run in band, like schema-compatibility.integration.spec.ts.
 *
 * H140 / B3 review-591 N-1 (fix (a), lead ruling 2026-12-28): F5 runs as the cluster superuser, i.e. on the locked runner's
 * LEGACY branch, which since B3's M-1 checks the fresh-install floor too. On the SHARED harness database that made F5 depend on
 * file order (once another suite wrote tenant data the database is no longer a proven fresh install, so one pending probe and
 * no logbook row = FreshInstallRequiredError). F5 now runs on its OWN database: created EMPTY, then the whole chain installed
 * fresh by crewflow_owner through the real locked runner (no tenant data, so it stays a proven fresh install), then every case
 * as before. No floor opt-out. The probe is now always the single pending migration, so the approved case always runs (it used
 * to be skipped on a database behind this branch). The fixture statements are release-floor.integration.spec.ts's existing
 * createDatabase / DROP DATABASE statements, on this spec's own name pattern. Gated on the owner login (the fresh install
 * needs it), as release-floor is; ci-server's owner-login ci-db is where F5 runs.
 */
jest.setTimeout(900_000);

const RUN = integrationTestDatabaseReady() && integrationTestDatabase().app.login === 'crewflow_owner';
const describeIfDb = RUN ? describe : describe.skip;

const RUN_ID = randomBytes(4).toString('hex');
const F5_DB = `f5_approval_${RUN_ID}`;
const qi = (name: string) => {
  if (!/^f5_approval_[0-9a-f]{8}$/.test(name)) throw new Error('not a database this spec creates');
  return `"${name}"`;
};
const withDb = (base: string, db: string) => {
  const u = new URL(base);
  u.pathname = `/${db}`;
  return u.toString();
};

const PROBE = 'F5ApprovalProbe9999999999998';
let probeRuns = 0;

class F5ApprovalProbe9999999999998 implements MigrationInterface {
  name = PROBE;
  async up(queryRunner: QueryRunner): Promise<void> {
    probeRuns += 1;
    await queryRunner.query('SELECT 1');
  }
  async down(): Promise<void> {
    // Nothing to undo: up() changes no schema.
  }
}

describeIfDb('F5: migration approval bound to the exact pending set (integration, disposable test database)', () => {
  const { adminUrl: clusterAdminUrl, appUrl: ownerUrl } = RUN ? resolveIntegrationTestDatabase(process.env) : ({} as never);
  // Every F5 run and read targets this spec's own database (N-1), never the shared harness database.
  const adminUrl = RUN ? withDb(clusterAdminUrl, F5_DB) : '';
  let admin: Client;
  const clusterQuery = async (db: string, sql: string) => {
    const c = new Client({ connectionString: withDb(clusterAdminUrl, db) });
    await c.connect();
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  };

  const migrations = [...((coreDataSourceOptions.migrations as Array<string | (new () => MigrationInterface)>) ?? []), F5ApprovalProbe9999999999998];
  const run = (mode: 'apply' | 'check', approval: string | null, log: string[] = []) =>
    runLockedMigrations({
      label: 'f5-approval-spec',
      env: { NODE_ENV: 'test', DB_TARGET: 'test', PG_DATABASE_URL: adminUrl },
      dotenvValues: {},
      mode,
      requireMigrationIdentity: true,
      approvePending: approval === null ? undefined : (pending) => assertMigrationApproval(approval, pending),
      dataSourceOverrides: { migrations } as never,
      log: (line) => log.push(line),
    });
  const ledgerHasProbe = async () => ((await admin.query('SELECT 1 FROM core.migrations WHERE name = $1', [PROBE])).rowCount ?? 0) > 0;

  beforeAll(async () => {
    // release-floor.integration.spec.ts createDatabase's statements (sql-injection-reviewed: F5_DB passes qi(), this spec's
    // own name pattern only, nothing else interpolated).
    await clusterQuery('postgres', `CREATE DATABASE ${qi(F5_DB)}`);
    await clusterQuery('postgres', `ALTER DATABASE ${qi(F5_DB)} SET crewflow.disposable_test_database = 'true'`);
    await clusterQuery(F5_DB, `GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${qi(F5_DB)} TO crewflow_owner WITH GRANT OPTION`);
    // A fresh install of the whole chain by crewflow_owner (the real locked runner, the test target): no tenant data.
    const built = await runLockedMigrations({
      label: 'f5-approval-fresh',
      env: { NODE_ENV: 'test', PG_DATABASE_URL: withDb(ownerUrl, F5_DB) },
      dotenvValues: {},
      mode: 'apply',
      approvalMode: 'none',
      requireOwnerLogin: true,
      assertTarget: async (): Promise<GuardedTarget> => ({ target: 'test', app: { database: F5_DB, host: '127.0.0.1' } }),
      log: () => undefined,
    });
    expect(built.applied.length).toBeGreaterThan(0);
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
  });

  afterAll(async () => {
    await admin?.end();
    // sql-injection-reviewed: F5_DB passes qi()
    await clusterQuery('postgres', `DROP DATABASE IF EXISTS ${qi(F5_DB)} WITH (FORCE)`).catch(() => undefined);
  });

  /** The set pending on this database (read by a check run), probe included. */
  let pendingNow: string[] = [];

  it('the check run applies nothing and reports the pending set (the probe included)', async () => {
    const result = await run('check', null);
    pendingNow = result.pendingBefore;
    expect(pendingNow).toContain(PROBE);
    expect(result.applied).toEqual([]);
    expect(await ledgerHasProbe()).toBe(false);
  });

  it('a stale token (another set), a malformed value and the retired constant are refused after the lock; nothing is applied', async () => {
    probeRuns = 0;
    const stale = pendingNow.filter((name) => name !== PROBE); // the set before the probe "release" arrived
    for (const approval of [migrationApprovalToken(stale), migrationApprovalToken(['AddThing1786000000001']), 'yes', LEGACY_MIGRATION_APPROVAL]) {
      const log: string[] = [];
      const error = await run('apply', approval, log).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(MigrationApprovalError);
      expect((error as Error).message).toContain(migrationApprovalToken(pendingNow));
      expect((error as Error).message).not.toMatch(/postgres:\/\//);
      // Refused under the lock (the lock line is logged), before MigrationExecutor ran.
      expect(log.join('\n')).toMatch(/migration lock acquired/);
      expect(log.join('\n')).not.toMatch(/gates passed after the lock/);
    }
    expect(probeRuns).toBe(0);
    expect(await ledgerHasProbe()).toBe(false);
  });

  it('the token of the set pending now applies exactly that set (the probe is the single pending migration on this fresh database)', async () => {
    // N-1: on this spec's own fully installed database the probe is always the only pending migration, so this case always runs.
    expect(pendingNow).toEqual([PROBE]);
    probeRuns = 0;
    try {
      const result = await run('apply', migrationApprovalToken([PROBE]));
      expect(result.pendingBefore).toEqual([PROBE]);
      expect(result.applied).toEqual([PROBE]);
      expect(probeRuns).toBe(1);
      expect(await ledgerHasProbe()).toBe(true);
      // A second identical run (one that waited behind the first) finds nothing pending: the token approves nothing.
      const again = await run('apply', migrationApprovalToken([PROBE]));
      expect(again.applied).toEqual([]);
      expect(probeRuns).toBe(1);
    } finally {
      await admin.query('DELETE FROM core.migrations WHERE name = $1', [PROBE]);
    }
  });
});
