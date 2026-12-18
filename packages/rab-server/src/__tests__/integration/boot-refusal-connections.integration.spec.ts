import { Client } from 'pg';

import { DatabaseBootGateError, runDatabaseBootGates, RunBootGatesOptions } from '../../database/boot-checks/database-boot-gates';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { BootRefusalRedisClient, waitAfterBootRefusal } from '../../engine/utils/boot-refusal-backoff';

/**
 * Perf step 7: a refused start must not hammer the database. On the REAL test database:
 *   - the API's boot gates, run with PRODUCTION decisions against the test login (no verified TLS, the CI bootstrap's
 *     CREATEROLE state, no production identity marker), are refused — over exactly ONE database connection (every pg
 *     connection this process opens is counted at the client: pg.Client.prototype.connect). Which production rule refuses
 *     first depends on how the test database was bootstrapped (CI marks crewflow_owner "createrole-until-schema-current",
 *     so the CREATEROLE rule only warns there and a later production gate refuses); the connection count is the same for
 *     every gate, because they all run on the one gate session. The CREATEROLE wording itself (and the Neon lines) is
 *     pinned by database-boot-gate-rules.spec.ts;
 *   - a deterministic refusal (the Worker with an invalid WORKER_CLAIM_MODE, refused by the gate before its first query)
 *     is also exactly ONE connection;
 *   - the growing back-off that follows opens NO database connection at all (Redis only; a fake here).
 * The gate's connection itself is the test URL (`connectionEnv`), so no production database is involved. Nothing here
 * changes a role or any other database state.
 */
const { appUrl } = resolveIntegrationTestDatabase(process.env);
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

async function refusalOf(run: Promise<unknown>): Promise<DatabaseBootGateError> {
  let error: unknown;
  try {
    await run;
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(DatabaseBootGateError);
  return error as DatabaseBootGateError;
}

describe('perf step 7: a refused start uses at most one database connection (real PostgreSQL)', () => {
  let connects: jest.SpyInstance;

  beforeEach(() => {
    connects = jest.spyOn(Client.prototype, 'connect');
  });
  afterEach(() => jest.restoreAllMocks());

  it('the API boot gates with production decisions refuse the test login over exactly ONE connection', async () => {
    const error = await refusalOf(runDatabaseBootGates('api', productionDecisions()));
    // A gate DECISION, never the unreachable-database path (which is the only one that retries).
    expect(error.gate).not.toBe('connect');
    expect(error.message).not.toMatch(/postgres(ql)?:\/\//);
    expect(connects).toHaveBeenCalledTimes(1);
  });

  it('the same refusal with the default retry options is still ONE connection (a gate decision is never retried)', async () => {
    const error = await refusalOf(runDatabaseBootGates('api', productionDecisions({ retry: undefined })));
    expect(error.gate).not.toBe('connect');
    expect(connects).toHaveBeenCalledTimes(1);
  });

  it('a deterministic Worker refusal (invalid WORKER_CLAIM_MODE) is ONE connection and the config gate', async () => {
    const error = await refusalOf(
      runDatabaseBootGates('worker', {
        env: { NODE_ENV: 'test', WORKER_CLAIM_MODE: 'not-a-mode' },
        connectionEnv: { NODE_ENV: 'test', PG_DATABASE_URL: appUrl },
        log: quiet,
      }),
    );
    expect(error.gate).toBe('config');
    expect(error.message).toMatch(/WORKER_CLAIM_MODE must be exactly per_scope or global/);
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

  it('control: outside production the same login passes the gates over ONE connection (the refusals above are decisions)', async () => {
    await expect(runDatabaseBootGates('api', { connectionEnv: { NODE_ENV: 'test', PG_DATABASE_URL: appUrl }, env: { NODE_ENV: 'test' }, retry: { attempts: 1 }, log: quiet })).resolves.toMatchObject({
      role: 'crewflow_owner',
    });
    expect(connects).toHaveBeenCalledTimes(1);
  });
});
