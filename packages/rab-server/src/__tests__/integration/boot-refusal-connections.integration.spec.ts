import { Client } from 'pg';

import { DatabaseBootGateError, runDatabaseBootGates, RunBootGatesOptions } from '../../database/boot-checks/database-boot-gates';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { BootRefusalRedisClient, waitAfterBootRefusal } from '../../engine/utils/boot-refusal-backoff';

/**
 * Perf step 7: a refused start must not hammer the database. On the REAL test database (crewflow_owner, which the
 * migrations-only harness keeps CREATEROLE with no admin mark, like an un-hardened production database):
 *   - the API's boot gates, run with PRODUCTION decisions, refuse the CREATEROLE login at gate 1 — over exactly ONE database
 *     connection (every pg connection this process opens is counted at the client: pg.Client.prototype.connect);
 *   - the growing back-off that follows opens NO database connection at all (Redis only; a fake here).
 * The gate's connection itself is the test URL (`connectionEnv`), so no production database is involved.
 */
const { appUrl, adminUrl } = resolveIntegrationTestDatabase(process.env);
const PROD_ENV = {
  NODE_ENV: 'production',
  RAB_RUNTIME_ENV: 'production',
  CREWFLOW_DEPLOYMENT_ENVIRONMENT: 'production',
  CREWFLOW_DEPLOYMENT_ID: '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f',
};
const quiet = () => undefined;

function productionDecisions(extra: Partial<RunBootGatesOptions> = {}): RunBootGatesOptions {
  return { env: PROD_ENV, connectionEnv: { NODE_ENV: 'test', PG_DATABASE_URL: appUrl }, retry: { attempts: 1 }, log: quiet, ...extra };
}

describe('perf step 7: a refused start uses at most one database connection (real PostgreSQL)', () => {
  let connects: jest.SpyInstance;

  beforeAll(async () => {
    // Precondition, stated rather than assumed: the test login has CREATEROLE and no admin mark (else the gate would only warn).
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      const { rows } = await admin.query(
        `SELECT r.rolcreaterole AS createrole, pg_catalog.shobj_description(r.oid, 'pg_authid') AS mark FROM pg_catalog.pg_roles r WHERE r.rolname = 'crewflow_owner'`,
      );
      expect(rows).toEqual([{ createrole: true, mark: null }]);
    } finally {
      await admin.end();
    }
  });

  beforeEach(() => {
    connects = jest.spyOn(Client.prototype, 'connect');
  });
  afterEach(() => jest.restoreAllMocks());

  it('the API boot gates with production decisions refuse the CREATEROLE login at gate 1 over exactly ONE connection', async () => {
    let error: unknown;
    try {
      await runDatabaseBootGates('api', productionDecisions());
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DatabaseBootGateError);
    expect((error as DatabaseBootGateError).gate).toBe('role');
    expect((error as Error).message).toMatch(/"crewflow_owner" has CREATEROLE after the schema bootstrap, and no admin marked it/);
    expect((error as Error).message).toContain('ALTER ROLE crewflow_owner NOCREATEROLE; COMMENT ON ROLE crewflow_owner IS NULL;');
    expect((error as Error).message).not.toMatch(/postgres(ql)?:\/\//);
    expect(connects).toHaveBeenCalledTimes(1);
  });

  it('the same refusal with the default retry options is still ONE connection (a gate decision is never retried)', async () => {
    await expect(runDatabaseBootGates('api', productionDecisions({ retry: undefined }))).rejects.toBeInstanceOf(DatabaseBootGateError);
    expect(connects).toHaveBeenCalledTimes(1);
  });

  it('the growing back-off after the refusal opens NO database connection (it counts in Redis, then sleeps)', async () => {
    const calls: string[] = [];
    const fakeRedis = (): BootRefusalRedisClient => ({
      connect: async () => (calls.push('connect'), undefined),
      incr: async () => (calls.push('incr'), 3),
      expire: async () => (calls.push('expire'), 1),
      del: async () => (calls.push('del'), 1),
      disconnect: () => void calls.push('disconnect'),
    });
    const slept: number[] = [];
    const waited = await waitAfterBootRefusal({
      env: { NODE_ENV: 'production', REDIS_URL: 'redis://redis.invalid:6379' },
      redisFactory: fakeRedis,
      sleep: async (ms) => void slept.push(ms),
      log: quiet,
    });
    expect(waited).toBe(60); // the third refusal in a row: 15 s × 2²
    expect(slept).toEqual([60_000]);
    expect(calls).toEqual(['connect', 'incr', 'expire', 'disconnect']);
    expect(connects).not.toHaveBeenCalled();
  });

  it('control: outside production the same login passes the gates (the refusal above is the production CREATEROLE rule)', async () => {
    await expect(runDatabaseBootGates('api', { connectionEnv: { NODE_ENV: 'test', PG_DATABASE_URL: appUrl }, env: { NODE_ENV: 'test' }, retry: { attempts: 1 }, log: quiet })).resolves.toMatchObject({
      role: 'crewflow_owner',
    });
    expect(connects).toHaveBeenCalledTimes(1);
  });
});
