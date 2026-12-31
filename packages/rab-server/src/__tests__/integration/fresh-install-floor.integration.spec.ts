import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { STARTUP_EXIT_CODES } from '../../database/owner-login/runtime-db-config';
import { runMigrateOnStart } from '../../database/typeorm/scripts/migrate/owner-login/migrate-on-start';
import { runSetupDb, setupDbExitCode } from '../../database/typeorm/scripts/setup-db';
import { FRESH_INSTALL_REQUIRED_MESSAGE, readAppVersion } from '../../engine/core-modules/upgrade/upgrade-version';

/**
 * H140 / BUG-045 (owner decision 2026-12-27 22:55, fresh install only), the real-database abuse case: the REAL migrate-on-start
 * child of THIS code (0.8.0, the fresh-install floor; no test seam) on a database whose upgrade logbook holds a row written by
 * 0.6.0 refuses with exactly the owner's message, outcome `behind` (exit 65), and writes nothing: the logbook row count and
 * core.migrations are unchanged, plain and under --force. The same start on the database this code installed (the shared CI
 * database is built by a fresh install of this code) is not refused by the floor. Review-591 M-1: setup-db (`migration:run`,
 * setup-db.js in the image), which passes no floor option, is refused the same way through the runner's default (exit 65).
 *
 * SQL: only statements that already exist in this repository's tests, reused verbatim (cross-upgrade-resume.integration.spec.ts:
 * the 0.6.0 seed and its attempt read, the row count, the row delete; migrate-on-start.ts: the core.migrations read). The
 * seeded row is removed in `finally`.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('fresh install only (H140): a 0.6.0-shaped database is refused at start, nothing written (integration)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  const lines: string[] = [];

  const allRowCount = async () => Number((await admin.query('SELECT count(*)::int AS n FROM core.upgrade_migration')).rows[0].n);
  const ledger = async () => ((await admin.query('SELECT name FROM core.migrations')).rows as Array<{ name: string }>).map((r) => r.name).sort();
  const start = (force = false) => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: 'test', PG_DATABASE_URL: appUrl, CREWFLOW_MIGRATE_ON_START: 'true' };
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    return runMigrateOnStart(
      { migrationApprovalMode: 'none' },
      { env, log: (l) => lines.push(l), cacheFlush: async () => undefined, ...(force ? { upgradeForce: true as const } : {}) },
    );
  };

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    expect(readAppVersion({})).toBe('0.8.0');
  });

  afterAll(async () => {
    await admin?.end();
  });

  it.each([false, true])('a row written by 0.6.0 in the logbook: refused 65 with the exact message, nothing written (force=%s)', async (force) => {
    const [latest] = (
      await admin.query(`SELECT status, attempt FROM core.upgrade_migration WHERE name = '0.6.0_TypeOrmMigrations' AND workspace_id IS NULL ORDER BY attempt DESC LIMIT 1`)
    ).rows as Array<{ status: string; attempt: number }>;
    const seeded = await admin.query(
      `INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial) VALUES ('0.6.0_TypeOrmMigrations', 'completed', $1, '0.6.0', false) RETURNING id`,
      [(latest?.attempt ?? 0) + 1],
    );
    try {
      const count = await allRowCount();
      const migrations = await ledger();
      const from = lines.length;
      const result = await start(force);
      const own = lines.slice(from);
      expect([result.outcome, STARTUP_EXIT_CODES[result.outcome]]).toEqual(['behind', 65]);
      expect(own).toContain(`FAILED (behind): FreshInstallRequiredError: ${FRESH_INSTALL_REQUIRED_MESSAGE}`);
      expect(own.some((l) => /fresh-install floor: refused: the upgrade logbook holds rows written by 0\.6\.0/.test(l))).toBe(true);
      // Nothing applied, bootstrapped or recorded.
      expect(await allRowCount()).toBe(count);
      expect(await ledger()).toEqual(migrations);
    } finally {
      await admin.query('DELETE FROM core.upgrade_migration WHERE id = $1', [seeded.rows[0].id]);
    }
  });

  it('review-591 M-1: setup-db (no floor option: the runner default) refuses the 0.6.0-row database, exit 65, nothing written', async () => {
    const [latest] = (
      await admin.query(`SELECT status, attempt FROM core.upgrade_migration WHERE name = '0.6.0_TypeOrmMigrations' AND workspace_id IS NULL ORDER BY attempt DESC LIMIT 1`)
    ).rows as Array<{ status: string; attempt: number }>;
    const seeded = await admin.query(
      `INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial) VALUES ('0.6.0_TypeOrmMigrations', 'completed', $1, '0.6.0', false) RETURNING id`,
      [(latest?.attempt ?? 0) + 1],
    );
    try {
      const count = await allRowCount();
      const migrations = await ledger();
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: 'test', DB_TARGET: 'test', PG_DATABASE_URL: appUrl };
      if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
      const error = await runSetupDb(env).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect([(error as Error).name, (error as Error).message]).toEqual(['FreshInstallRequiredError', FRESH_INSTALL_REQUIRED_MESSAGE]);
      expect(setupDbExitCode(error)).toBe(65);
      expect(await allRowCount()).toBe(count);
      expect(await ledger()).toEqual(migrations);
    } finally {
      await admin.query('DELETE FROM core.upgrade_migration WHERE id = $1', [seeded.rows[0].id]);
    }
  });

  it('the database this code installed (fresh) is not refused by the floor', async () => {
    const from = lines.length;
    const result = await start();
    const own = lines.slice(from);
    expect(result.outcome).not.toBe('behind');
    expect(own.some((l) => /FreshInstallRequiredError|fresh-install floor: refused/.test(l))).toBe(false);
  });
});
