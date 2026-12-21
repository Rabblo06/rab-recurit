import { DataSource, EntityManager, QueryRunner } from 'typeorm';
import { PostgresQueryRunner } from 'typeorm/driver/postgres/PostgresQueryRunner';

import { foldRepeatableReadIntoStart, repeatableReadTransaction, START_REPEATABLE_READ_SQL } from '../repeatable-read-transaction';

/**
 * M4 (SQL-4, layer 1 2026-12-17): the auth snapshot's REPEATABLE READ transaction opens with ONE statement. These cases run
 * TypeORM's OWN PostgresQueryRunner.startTransaction / commitTransaction / rollbackTransaction (the installed version), on a
 * runner whose wire is a recorder, so a TypeORM upgrade that changes how a transaction starts fails here, not in production.
 */
function fakeRunner(failOn?: string) {
  const sent: string[] = [];
  const runner = Object.create(PostgresQueryRunner.prototype) as QueryRunner & { transactionDepth: number; sent: string[] };
  Object.assign(runner, {
    sent,
    isReleased: false,
    isTransactionActive: false,
    transactionDepth: 0,
    broadcaster: { broadcast: async () => undefined },
    manager: { marker: 'tx-manager' } as unknown as EntityManager,
    release: jest.fn(async () => undefined),
  });
  // The runner's own wire (an own property, like a driver-level wrapper would be).
  (runner as { query: unknown }).query = jest.fn(async (sql: string) => {
    sent.push(sql);
    if (failOn && sql === failOn) throw Object.assign(new Error(`failed: ${sql}`), { code: '08006' });
    return [];
  });
  return runner;
}
const dataSourceOf = (runner: QueryRunner) => ({ createQueryRunner: () => runner }) as unknown as DataSource;

describe('repeatableReadTransaction (M4)', () => {
  it('sends ONE start statement with the level, runs the callback inside it, then COMMIT, and releases', async () => {
    const runner = fakeRunner();
    let activeInside = false;
    const result = await repeatableReadTransaction(dataSourceOf(runner), async (manager) => {
      activeInside = runner.isTransactionActive;
      await runner.query('SELECT 1 /* inside */');
      return manager;
    });
    expect(runner.sent).toEqual([START_REPEATABLE_READ_SQL, 'SELECT 1 /* inside */', 'COMMIT']);
    expect(START_REPEATABLE_READ_SQL).toBe('START TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    expect(result).toBe(runner.manager);
    expect(activeInside).toBe(true);
    expect(runner.isTransactionActive).toBe(false);
    expect(runner.transactionDepth).toBe(0);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('an error in the callback rolls back, rethrows the original error and releases', async () => {
    const runner = fakeRunner();
    const boom = new Error('denied');
    await expect(
      repeatableReadTransaction(dataSourceOf(runner), async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(runner.sent).toEqual([START_REPEATABLE_READ_SQL, 'ROLLBACK']);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('a failing start rethrows its error, still tries ROLLBACK (as EntityManager.transaction does) and releases', async () => {
    const runner = fakeRunner(START_REPEATABLE_READ_SQL);
    const callback = jest.fn();
    await expect(repeatableReadTransaction(dataSourceOf(runner), callback)).rejects.toThrow(`failed: ${START_REPEATABLE_READ_SQL}`);
    expect(callback).not.toHaveBeenCalled();
    expect(runner.sent).toEqual([START_REPEATABLE_READ_SQL, 'ROLLBACK']);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('a 40001 from COMMIT propagates unchanged (the snapshot service retries it)', async () => {
    const runner = fakeRunner('COMMIT');
    await expect(repeatableReadTransaction(dataSourceOf(runner), async () => 1)).rejects.toThrow('failed: COMMIT');
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('the rewrite touches only the start: it is removed once the transaction has started', async () => {
    const runner = fakeRunner();
    const wire = runner.query;
    await repeatableReadTransaction(dataSourceOf(runner), async () => {
      expect(runner.query).toBe(wire); // the runner's own query again, inside the callback
      await runner.query('START TRANSACTION'); // never rewritten after the start (a nested raw statement goes as written)
      await runner.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    });
    expect(runner.sent).toEqual([START_REPEATABLE_READ_SQL, 'START TRANSACTION', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'COMMIT']);
  });

  it('fail-safe: no START seen = nothing rewritten; the SET is skipped only right after a rewritten START', async () => {
    const runner = fakeRunner();
    const unfold = foldRepeatableReadIntoStart(runner);
    await runner.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await runner.query('START TRANSACTION');
    await runner.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await runner.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    unfold();
    expect(runner.sent).toEqual([
      'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
      START_REPEATABLE_READ_SQL,
      'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
    ]);
  });

  it('restores a prototype query method by deleting the wrapper (no own property left behind)', () => {
    const plain = Object.create({ query: async () => [] }) as QueryRunner;
    const unfold = foldRepeatableReadIntoStart(plain);
    expect(Object.prototype.hasOwnProperty.call(plain, 'query')).toBe(true);
    unfold();
    expect(Object.prototype.hasOwnProperty.call(plain, 'query')).toBe(false);
  });
});
