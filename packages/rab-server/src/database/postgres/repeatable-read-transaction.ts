import type { DataSource, EntityManager, QueryRunner } from 'typeorm';

/**
 * M4 (SQL-4): a REPEATABLE READ transaction opened with ONE statement.
 *
 * TypeORM 0.3's `startTransaction('REPEATABLE READ')` sends two: `START TRANSACTION`, then
 * `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`. PostgreSQL accepts the level on START itself, with the same meaning
 * (the level applies from the transaction's first query; nothing runs between the two today). This runs the callback
 * exactly as `dataSource.transaction('REPEATABLE READ', fn)` does (EntityManager.transaction: start, callback, COMMIT;
 * ROLLBACK on any error, the original error rethrown; the connection always released), and only rewrites those two
 * statements while TypeORM's own startTransaction runs, so its transaction state (isTransactionActive, depth, the
 * transaction events) stays TypeORM's own:
 *   - `START TRANSACTION` is sent as `START TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
 *   - the `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ` that follows it is not sent (the level is already set).
 * Fail-safe in both directions if TypeORM ever changes: no `START TRANSACTION` seen = nothing is rewritten (two statements,
 * as before); no SET after it = the combined START already set the level. The rewrite is removed as soon as
 * startTransaction returns or throws, so no other statement is ever touched.
 */
export const START_REPEATABLE_READ_SQL = 'START TRANSACTION ISOLATION LEVEL REPEATABLE READ';
const TYPEORM_START_SQL = 'START TRANSACTION';
const TYPEORM_SET_LEVEL_SQL = 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ';

type QueryFn = QueryRunner['query'];
type RawQuery = (this: QueryRunner, query: string, parameters?: unknown[], useStructuredResult?: boolean) => Promise<unknown>;

/** Installs the rewrite on this one QueryRunner; returns the function that removes it. Exported for tests. */
export function foldRepeatableReadIntoStart(queryRunner: QueryRunner): () => void {
  const hadOwn = Object.prototype.hasOwnProperty.call(queryRunner, 'query');
  const original: QueryFn = queryRunner.query;
  const raw = original as unknown as RawQuery;
  let startRewritten = false;
  const rewritten = function (this: QueryRunner, query: string, parameters?: unknown[], useStructuredResult?: boolean) {
    if (!startRewritten && query === TYPEORM_START_SQL) {
      startRewritten = true;
      return raw.call(this, START_REPEATABLE_READ_SQL, parameters, useStructuredResult);
    }
    if (startRewritten && query === TYPEORM_SET_LEVEL_SQL) {
      startRewritten = false; // consumed: at most one statement is skipped
      return Promise.resolve([]);
    }
    return raw.call(this, query, parameters, useStructuredResult);
  } as unknown as QueryFn;
  queryRunner.query = rewritten;
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    if (hadOwn) queryRunner.query = original;
    else delete (queryRunner as { query?: QueryFn }).query;
  };
}

export async function repeatableReadTransaction<T>(dataSource: DataSource, run: (manager: EntityManager) => Promise<T>): Promise<T> {
  const queryRunner = dataSource.createQueryRunner();
  const unfold = foldRepeatableReadIntoStart(queryRunner);
  try {
    try {
      await queryRunner.startTransaction('REPEATABLE READ');
    } finally {
      unfold();
    }
    const result = await run(queryRunner.manager);
    await queryRunner.commitTransaction();
    return result;
  } catch (error) {
    try {
      // The original error is rethrown even if the rollback fails (as EntityManager.transaction does).
      await queryRunner.rollbackTransaction();
    } catch {
      // ignored on purpose
    }
    throw error;
  } finally {
    await queryRunner.release();
  }
}
