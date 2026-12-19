import 'reflect-metadata';
import { Pool, type PoolClient } from 'pg';
import { DataSource } from 'typeorm';

import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { installSessionRoleResetOnAcquire, installSessionRoleResetOnDataSource } from '../../database/postgres/session-role-reset';

/**
 * G-09 layer 1 fails closed (2026-12-17, with TO-1). Real PostgreSQL: a pooled connection on which the checkout
 * `RESET ROLE` fails is never handed to a caller as a usable connection. The caller's first statement fails with a clean
 * "Connection terminated" error (PostgreSQL never runs it: Terminate is sent first), the pool drops that client, and the
 * next checkout gets a NEW backend acting as the login itself. Nothing is retried.
 *
 * The failure is produced the honest way: a client released while its transaction is aborted goes back to the pool idle,
 * and on the next checkout `RESET ROLE` fails with 25P02. Works for any login (no owner login needed).
 * CI runs this file on PostgreSQL 16 (ci-server) and on 16, 17 and 18 (ci-twenty-tests, "TO-1 role reset" step).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

const IDENTITY_SQL = 'SELECT pg_backend_pid() AS pid, current_user::text AS cu, session_user::text AS su';
type Identity = { pid: number; cu: string; su: string };

/** Leaves `client` idle in the pool inside an ABORTED transaction, so the next checkout's RESET ROLE fails (25P02). */
async function releaseAborted(client: PoolClient): Promise<number> {
  const pid = ((await client.query(IDENTITY_SQL)).rows[0] as Identity).pid;
  await client.query('BEGIN');
  await client.query('SELECT 1/0').catch(() => undefined);
  client.release();
  return pid;
}

const messageOf = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'ok',
    (e: Error) => e.message,
  );

describeIfDb('G-09 layer 1: a failed checkout RESET ROLE fails closed (real PostgreSQL)', () => {
  const pools: Pool[] = [];
  const dataSources: DataSource[] = [];
  const newPool = (): { pool: Pool; lines: string[] } => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    pool.on('error', () => undefined); // an idle client's socket error is the pool's to drop; never an uncaught event here
    const lines: string[] = [];
    installSessionRoleResetOnAcquire(pool, (l) => lines.push(l));
    pools.push(pool);
    return { pool, lines };
  };

  afterAll(async () => {
    for (const ds of dataSources) if (ds.isInitialized) await ds.destroy();
    for (const pool of pools) await pool.end().catch(() => undefined);
  });

  it('pg Pool: the caller never gets that connection; its first statement fails cleanly; the pool replaces the client', async () => {
    const { pool, lines } = newPool();
    const poisonedPid = await releaseAborted(await pool.connect());
    expect(pool.totalCount).toBe(1);

    const caller = await pool.connect(); // the same pooled client (max 1); RESET ROLE is queued ahead of the caller
    expect(await messageOf(caller.query(IDENTITY_SQL))).toMatch(/Connection terminated/);
    expect(await messageOf(caller.query(IDENTITY_SQL))).not.toBe('ok'); // and stays unusable
    caller.release();
    expect(pool.totalCount).toBe(0); // dropped on release, never back in the idle list

    expect(lines).toEqual(['[pool-safety] RESET ROLE on checkout failed (driver code 25P02); connection discarded, this checkout fails closed']);

    const next = await pool.connect();
    const identity = (await next.query(IDENTITY_SQL)).rows[0] as Identity;
    next.release();
    expect(identity.pid).not.toBe(poisonedPid); // a new backend
    expect(identity.cu).toBe(identity.su);
    expect(lines).toHaveLength(1); // the new client's reset succeeded; nothing was retried
  });

  it('TypeORM DataSource (the API / Worker path): the query fails cleanly, the next one runs on a new backend', async () => {
    const ds = new DataSource({ type: 'postgres', url: process.env.TEST_DATABASE_URL, entities: [], synchronize: false, logging: false, extra: { max: 1 } });
    dataSources.push(ds);
    await ds.initialize();
    installSessionRoleResetOnDataSource(ds);
    const master = (ds.driver as unknown as { master: Pool }).master;

    const poisonedPid = await releaseAborted(await master.connect());
    expect(await messageOf(ds.query(IDENTITY_SQL))).toMatch(/Connection terminated/);
    const [identity] = (await ds.query(IDENTITY_SQL)) as Identity[];
    expect(identity!.pid).not.toBe(poisonedPid);
    expect(identity!.cu).toBe(identity!.su);
    expect(await ds.transaction((m) => m.query('SELECT 1 AS one'))).toEqual([{ one: 1 }]);
  });

  it('a backend killed while idle (an outage of that connection): one clean outcome per checkout, no retry, then a working connection', async () => {
    const { pool, lines } = newPool();
    const victim = await pool.connect();
    const victimPid = ((await victim.query(IDENTITY_SQL)).rows[0] as Identity).pid;
    victim.release();

    const killer = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    pools.push(killer);
    await killer.query('SELECT pg_terminate_backend($1)', [victimPid]);

    // Either the pool already dropped the dead idle client (a new connection answers), or the checkout reset hit the dead
    // socket and this checkout fails with a clean error. Never a hang, never a retry.
    const caller = await pool.connect();
    const outcome = await messageOf(caller.query(IDENTITY_SQL));
    caller.release();
    expect(outcome === 'ok' || /terminat/i.test(outcome)).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(1);

    const identity = (await pool.query(IDENTITY_SQL)).rows[0] as Identity;
    expect(identity.pid).not.toBe(victimPid);
    expect(identity.cu).toBe(identity.su);
  });
});
