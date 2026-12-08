import { createHash } from 'node:crypto';

import { PAYROLL_ADJUSTMENT_SECURITY_SQL } from './payroll-adjustment-sql';
import { HOLIDAY_PAY_SECURITY_SQL } from './payroll-holiday-pay-sql';
import {
  PAYROLL_ADJUSTMENT_POLICY_SET,
  PAYROLL_ADJUSTMENT_SELECT_USING_AFTER,
  PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE,
  PAYROLL_ADJUSTMENT_WORKER_READ_DOWN_SQL,
  PAYROLL_ADJUSTMENT_WORKER_READ_REVIEWED_DRIFT,
  PAYROLL_ADJUSTMENT_WORKER_READ_UP_SQL,
  PayrollAdjustmentSelectState,
  payrollAdjustmentSelectProblems,
  WORKER_ACTOR_PREDICATE,
  WORKER_APPROVED_ALTERNATIVE,
} from './payroll-adjustment-worker-read-sql';
import { PayrollAdjustmentWorkerRead1786723210000 } from './migrations/1786723210000-PayrollAdjustmentWorkerRead';

/** Static shape of PayrollAdjustmentWorkerRead1786723210000. Behaviour (RLS, the report): payroll-adjustments.integration.spec.ts. */
const md5 = (s: string) => createHash('md5').update(s.replace(/\s+/g, ' ')).digest('hex');
const state = (using: string, over: Partial<PayrollAdjustmentSelectState> = {}): PayrollAdjustmentSelectState => ({
  using_expr: using, no_check: true, permissive: true, cmd: 'r', to_public: true, policies: PAYROLL_ADJUSTMENT_POLICY_SET, ...over,
});

describe('PayrollAdjustmentWorkerRead1786723210000 (static)', () => {
  it('the new USING is the old one with exactly ONE more OR alternative: the worker predicate AND an approved line', () => {
    expect(WORKER_APPROVED_ALTERNATIVE).toBe(`(${WORKER_ACTOR_PREDICATE} AND (status = 'approved'::text))`);
    expect(PAYROLL_ADJUSTMENT_SELECT_USING_AFTER).toBe(`${PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE.slice(0, -2)} OR ${WORKER_APPROVED_ALTERNATIVE}))`);
    // The worker never matches without the approved-status conjunct: every occurrence of the worker predicate is inside it.
    expect(PAYROLL_ADJUSTMENT_SELECT_USING_AFTER.split(WORKER_ACTOR_PREDICATE)).toHaveLength(2);
    expect(PAYROLL_ADJUSTMENT_SELECT_USING_AFTER).toContain(`(${WORKER_ACTOR_PREDICATE} AND (status = 'approved'::text))`);
    // Still under the tenant predicate: the expression opens with organisation AND workspace, ANDed with the alternatives.
    expect(PAYROLL_ADJUSTMENT_SELECT_USING_AFTER.startsWith('((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND ((EXISTS (')).toBe(true);
  });

  it('the worker predicate is the one payroll_record_holiday_pay_select already carries', () => {
    const holidaySelect = HOLIDAY_PAY_SECURITY_SQL.find((s) => s.includes('CREATE POLICY payroll_record_holiday_pay_select'))!;
    expect(holidaySelect).toContain(`(current_setting('rab.actor_type'::text, true) = 'worker'::text)`);
    expect(WORKER_ACTOR_PREDICATE).toBe(`(current_setting('rab.actor_type'::text, true) = 'worker'::text)`);
  });

  it('the old USING is the policy 1786723100000 created (same conjuncts), and the hashes are the semantic goldens', () => {
    const created = PAYROLL_ADJUSTMENT_SECURITY_SQL.find((s) => s.includes('CREATE POLICY payroll_adjustment_select'))!;
    expect(created).toContain(`(staff_user_id = core.current_uid()) AND (status = 'approved'::text)`);
    expect(created).not.toContain('rab.actor_type');
    expect(md5(PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE)).toBe('5dcb679b4f681e8dcf371111f4da2b04');
    expect(md5(PAYROLL_ADJUSTMENT_SELECT_USING_AFTER)).toBe('b19d46fba4156d794b8a4a3946fce4b9');
  });

  it('up / down restate the full predicate of the SELECT policy only (no other policy, grant or object)', () => {
    expect(PAYROLL_ADJUSTMENT_WORKER_READ_UP_SQL).toBe(`ALTER POLICY payroll_adjustment_select ON core.payroll_adjustment USING ${PAYROLL_ADJUSTMENT_SELECT_USING_AFTER}`);
    expect(PAYROLL_ADJUSTMENT_WORKER_READ_DOWN_SQL).toBe(`ALTER POLICY payroll_adjustment_select ON core.payroll_adjustment USING ${PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE}`);
    for (const sql of [PAYROLL_ADJUSTMENT_WORKER_READ_UP_SQL, PAYROLL_ADJUSTMENT_WORKER_READ_DOWN_SQL]) {
      expect(sql).not.toMatch(/WITH CHECK|GRANT|REVOKE|CREATE|DROP|_insert|_update/);
    }
  });

  it('the state check accepts exactly the expected expression and shape; anything else is refused', () => {
    expect(payrollAdjustmentSelectProblems(state(PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE), PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE)).toEqual([]);
    expect(payrollAdjustmentSelectProblems(state(PAYROLL_ADJUSTMENT_SELECT_USING_AFTER), PAYROLL_ADJUSTMENT_SELECT_USING_AFTER)).toEqual([]);
    // up() on an already-migrated (or partially edited) policy, and down() on an unmigrated one, are refused.
    expect(payrollAdjustmentSelectProblems(state(PAYROLL_ADJUSTMENT_SELECT_USING_AFTER), PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE)).toHaveLength(1);
    expect(payrollAdjustmentSelectProblems(state(PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE), PAYROLL_ADJUSTMENT_SELECT_USING_AFTER)).toHaveLength(1);
    expect(payrollAdjustmentSelectProblems(state(`${PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE} `), PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE)).toHaveLength(1);
    expect(payrollAdjustmentSelectProblems(undefined, PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE)).toEqual(['core.payroll_adjustment has no payroll_adjustment_select policy']);
    const before = PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE;
    expect(payrollAdjustmentSelectProblems(state(before, { no_check: false }), before)).toEqual(['payroll_adjustment_select has a WITH CHECK']);
    expect(payrollAdjustmentSelectProblems(state(before, { permissive: false }), before)).toEqual(['payroll_adjustment_select is not PERMISSIVE']);
    expect(payrollAdjustmentSelectProblems(state(before, { cmd: '*' }), before)).toHaveLength(1);
    expect(payrollAdjustmentSelectProblems(state(before, { to_public: false }), before)).toEqual(['payroll_adjustment_select is not TO PUBLIC']);
    expect(payrollAdjustmentSelectProblems(state(before, { policies: `${PAYROLL_ADJUSTMENT_POLICY_SET},payroll_adjustment_worker:r` }), before)).toHaveLength(1);
  });

  it('reviewed drift: the one policy line, before and after', () => {
    expect(PAYROLL_ADJUSTMENT_WORKER_READ_REVIEWED_DRIFT).toEqual([
      `- policy|payroll_adjustment|payroll_adjustment_select|r|permissive=true|roles=public|using=${PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE}|check=`,
      `+ policy|payroll_adjustment|payroll_adjustment_select|r|permissive=true|roles=public|using=${PAYROLL_ADJUSTMENT_SELECT_USING_AFTER}|check=`,
    ]);
  });

  it('the migration refuses to run outside a transaction, before touching the database', async () => {
    const query = jest.fn();
    const migration = new PayrollAdjustmentWorkerRead1786723210000();
    await expect(migration.up({ isTransactionActive: false, query } as never)).rejects.toThrow(/outside a transaction/);
    await expect(migration.down({ isTransactionActive: false, query } as never)).rejects.toThrow(/outside a transaction/);
    expect(query).not.toHaveBeenCalled();
  });

  it('up: a policy that is not exactly the expected one is refused and nothing is altered', async () => {
    const sqls: string[] = [];
    const runner = {
      isTransactionActive: true,
      query: jest.fn(async (sql: string) => {
        sqls.push(sql);
        return sql.includes('pg_catalog.pg_policy') ? [state(PAYROLL_ADJUSTMENT_SELECT_USING_AFTER)] : [];
      }),
    };
    await expect(new PayrollAdjustmentWorkerRead1786723210000().up(runner as never)).rejects.toThrow(/refusing to run up/);
    expect(sqls.some((s) => s.startsWith('ALTER POLICY'))).toBe(false);
  });

  it('up: pins the search path, checks, alters once, then requires the exact new predicate (post-condition)', async () => {
    const sqls: string[] = [];
    let using = PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE;
    const runner = {
      isTransactionActive: true,
      query: jest.fn(async (sql: string) => {
        sqls.push(sql);
        if (sql === PAYROLL_ADJUSTMENT_WORKER_READ_UP_SQL) using = `${PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE} `; // a wrong result
        return sql.includes('pg_catalog.pg_policy') ? [state(using)] : [];
      }),
    };
    await expect(new PayrollAdjustmentWorkerRead1786723210000().up(runner as never)).rejects.toThrow(/unexpected state after up \(rolled back\)/);
    expect(sqls[0]).toContain(`set_config('search_path', 'pg_catalog, pg_temp', true)`);
    expect(sqls.filter((s) => s.startsWith('ALTER POLICY'))).toEqual([PAYROLL_ADJUSTMENT_WORKER_READ_UP_SQL]);
  });
});
