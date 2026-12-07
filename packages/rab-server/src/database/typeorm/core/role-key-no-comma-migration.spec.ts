/**
 * RoleKeyNoComma1786721598000, static half (the database half is `__tests__/integration/role-key-no-comma.integration.spec.ts`).
 * The lock_timeout is the FIRST statement of the transaction, before the identity check and long before the ALTER, in up()
 * and down(), whether the migration opens the transaction itself or runs inside TypeORM's per-migration transaction.
 */
jest.mock('./worker-dispatch-pointer-sql', () => ({
  BOOTSTRAP_IDENTITY_SQL: 'SELECT /* identity */ 1',
  bootstrapIdentityProblems: () => [],
}));
jest.mock('./secure-owner-invariants', () => ({ secureOwnerInvariantViolations: async () => [] }));

import { QueryRunner } from 'typeorm';

import {
  ROLE_KEY_NO_COMMA_ADD_SQL,
  ROLE_KEY_NO_COMMA_DEFINITION,
  ROLE_KEY_NO_COMMA_DROP_SQL,
  ROLE_KEY_NO_COMMA_LOCK_TIMEOUT_SQL,
  ROLE_KEY_NO_COMMA_STATE_SQL,
  ROLE_KEY_NO_COMMA_VALIDATE_SQL,
  RoleKeyNoComma1786721598000,
} from './migrations/1786721598000-RoleKeyNoComma';

function recorder(outer: boolean): { runner: QueryRunner; sql: string[] } {
  const sql: string[] = [];
  let stateReads = 0;
  const runner = {
    isTransactionActive: outer,
    query: async (q: string) => {
      sql.push(q);
      if (q === ROLE_KEY_NO_COMMA_STATE_SQL) {
        stateReads += 1;
        return stateReads === 1 ? [] : [{ validated: true, def: ROLE_KEY_NO_COMMA_DEFINITION }];
      }
      if (q.includes('/* identity */')) return [{ who: 'crewflow' }];
      if (q.includes('core.migrations')) return [{ widened: false }];
      return [];
    },
  } as unknown as QueryRunner;
  return { runner, sql };
}

describe('RoleKeyNoComma1786721598000: lock_timeout', () => {
  it('is transaction-local and 5 s', () => {
    expect(ROLE_KEY_NO_COMMA_LOCK_TIMEOUT_SQL).toBe(`SELECT pg_catalog.set_config('lock_timeout', '5s', true)`);
  });

  it.each([false, true])('up() issues it first (outer transaction: %s), before the ALTERs', async (outer) => {
    const { runner, sql } = recorder(outer);
    await new RoleKeyNoComma1786721598000().up(runner);
    const body = outer ? sql : sql.slice(1);
    if (!outer) expect(sql[0]).toBe('BEGIN');
    expect(body[0]).toBe(ROLE_KEY_NO_COMMA_LOCK_TIMEOUT_SQL);
    expect(sql.filter((q) => q === ROLE_KEY_NO_COMMA_LOCK_TIMEOUT_SQL)).toHaveLength(1);
    const lock = sql.indexOf(ROLE_KEY_NO_COMMA_LOCK_TIMEOUT_SQL);
    expect(sql.indexOf(ROLE_KEY_NO_COMMA_ADD_SQL)).toBeGreaterThan(lock);
    expect(sql.indexOf(ROLE_KEY_NO_COMMA_VALIDATE_SQL)).toBeGreaterThan(sql.indexOf(ROLE_KEY_NO_COMMA_ADD_SQL));
  });

  it.each([false, true])('down() issues it first (outer transaction: %s), before the DROP', async (outer) => {
    const { runner, sql } = recorder(outer);
    await new RoleKeyNoComma1786721598000().down(runner);
    const body = outer ? sql : sql.slice(1);
    expect(body[0]).toBe(ROLE_KEY_NO_COMMA_LOCK_TIMEOUT_SQL);
    expect(sql.indexOf(ROLE_KEY_NO_COMMA_DROP_SQL)).toBeGreaterThan(sql.indexOf(ROLE_KEY_NO_COMMA_LOCK_TIMEOUT_SQL));
  });
});
