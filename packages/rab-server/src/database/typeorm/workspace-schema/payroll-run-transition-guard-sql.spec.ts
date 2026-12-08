import { createHash } from 'node:crypto';

import { PAYROLL_RUN_TRANSITIONS } from '@rab/shared';

import { CORE_PAYROLL_RUN_GUARD_STATE_SQL, PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL, payrollRunGuardProblems } from './payroll-run-transition-guard-sql';
import {
  PAYROLL_RUN_GUARD_BODY,
  PAYROLL_RUN_GUARD_FUNCTION_ACL_SQL,
  PAYROLL_RUN_GUARD_FUNCTION_SQL,
  payrollRunTransitionGuardDownSql,
  payrollRunTransitionGuardSql,
  workspacePayrollRunTransitionGuardSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../../engine/core-modules/upgrade/upgrade-commands/registry';
import { SEMANTIC_GOLDEN_PG16 } from '../../posture-drift/semantic-golden.pg16';
import { SEMANTIC_GOLDEN_PG17 } from '../../posture-drift/semantic-golden.pg17';
import { SEMANTIC_GOLDEN_PG18 } from '../../posture-drift/semantic-golden.pg18';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

/** payroll_run state machine in the database, statically. Behaviour: payroll-run-transition-guard.integration.spec.ts. */
describe('payroll_run transition guard (core.payroll_run_transition_guard)', () => {
  const W = 'workspace_0123456789abcdef0123456789abcdef';
  const fn = {
    owner: 'crewflow',
    definer: false,
    config: 'search_path=pg_catalog, pg_temp',
    body: PAYROLL_RUN_GUARD_BODY,
    public_execute: false,
    app_execute: false,
  };
  const trigger = { name: 'payroll_run_transition_guard', enabled: 'O', tgtype: 19, fn: 'core.payroll_run_transition_guard()' };

  it('the function allows exactly the PAYROLL_RUN_TRANSITIONS edges and locks a finalised stamp', () => {
    // The only allowed status change is the shared table's only edge.
    const edges = Object.entries(PAYROLL_RUN_TRANSITIONS).flatMap(([from, tos]) => tos.map((to) => `${from}->${to}`));
    expect(edges).toEqual(['prepared->finalised']);
    expect(PAYROLL_RUN_GUARD_BODY).toContain(`IF NOT (OLD.status = 'prepared' AND NEW.status = 'finalised') THEN`);
    expect(PAYROLL_RUN_GUARD_BODY.match(/OLD\.status = '/g)).toHaveLength(2); // the edge, and the finalised lock
    expect(PAYROLL_RUN_GUARD_BODY).toContain(`ELSIF OLD.status = 'finalised'`);
    expect(PAYROLL_RUN_GUARD_BODY).toMatch(/NEW\.finalised_at IS DISTINCT FROM OLD\.finalised_at OR NEW\.finalised_by IS DISTINCT FROM OLD\.finalised_by/);
    expect(PAYROLL_RUN_GUARD_BODY.match(/USING ERRCODE = '23514'/g)).toHaveLength(2);
    // Maker-checker (owner decision 5, lead decision 104 a): inside the status-change branch, a NULL preparer / finaliser or
    // the preparer finalising is refused with 42501.
    expect(PAYROLL_RUN_GUARD_BODY).toContain(
      `    IF OLD.prepared_by IS NULL OR NEW.finalised_by IS NULL OR NEW.finalised_by = OLD.prepared_by THEN\n      RAISE EXCEPTION 'permission denied: whoever prepared a payroll_run cannot finalise it' USING ERRCODE = '42501';`,
    );
    expect(PAYROLL_RUN_GUARD_BODY.indexOf('NEW.finalised_by = OLD.prepared_by')).toBeLessThan(PAYROLL_RUN_GUARD_BODY.indexOf(`ELSIF OLD.status = 'finalised'`));
    expect(PAYROLL_RUN_GUARD_BODY.match(/USING ERRCODE = '42501'/g)).toHaveLength(1);
    // Fail closed: no role, actor or setting exempts anyone.
    expect(PAYROLL_RUN_GUARD_BODY).not.toMatch(/current_user|session_user|current_setting|pg_has_role|crewflow|rab_secure_owner/);
    expect(PAYROLL_RUN_GUARD_FUNCTION_SQL).toBe(
      `CREATE OR REPLACE FUNCTION core.payroll_run_transition_guard() RETURNS trigger\nLANGUAGE plpgsql\nSET search_path = pg_catalog, pg_temp\nAS $fn$${PAYROLL_RUN_GUARD_BODY}$fn$`,
    );
    expect(PAYROLL_RUN_GUARD_FUNCTION_SQL).not.toMatch(/SECURITY DEFINER/);
    expect(PAYROLL_RUN_GUARD_FUNCTION_ACL_SQL).toEqual([
      'ALTER FUNCTION core.payroll_run_transition_guard() OWNER TO crewflow',
      'REVOKE ALL ON FUNCTION core.payroll_run_transition_guard() FROM PUBLIC',
    ]);
  });

  it('one BEFORE UPDATE row trigger per schema, created only when missing; validated schema only', () => {
    const sql = payrollRunTransitionGuardSql(W);
    expect(sql).toContain(
      `CREATE TRIGGER payroll_run_transition_guard BEFORE UPDATE ON "${W}".payroll_run FOR EACH ROW EXECUTE FUNCTION core.payroll_run_transition_guard();`,
    );
    expect(sql).toContain(`t.tgrelid = '"${W}".payroll_run'::pg_catalog.regclass AND t.tgname = 'payroll_run_transition_guard'`);
    expect(sql.match(/CREATE TRIGGER/g)).toHaveLength(1);
    expect(sql).not.toMatch(/\b(GRANT|REVOKE|DROP|POLICY|ALTER)\b/);
    expect(payrollRunTransitionGuardSql('core')).toBe(sql.split(W).join('core'));
    expect(() => payrollRunTransitionGuardSql('public')).toThrow('Invalid workspace schema');
    expect(() => payrollRunTransitionGuardSql('workspace_x"; DROP TABLE y; --')).toThrow('Invalid workspace schema');
    expect(payrollRunTransitionGuardDownSql('core')).toBe('DROP TRIGGER IF EXISTS payroll_run_transition_guard ON "core".payroll_run');
  });

  it('the end-state check accepts exactly the reviewed function and one trigger', () => {
    expect(payrollRunGuardProblems(fn, [trigger])).toEqual([]);
    expect(payrollRunGuardProblems(undefined, [trigger])).toEqual(['core.payroll_run_transition_guard() missing']);
    expect(payrollRunGuardProblems({ ...fn, owner: 'rab_secure_owner' }, [trigger])).toHaveLength(1);
    expect(payrollRunGuardProblems({ ...fn, definer: true }, [trigger])).toHaveLength(1);
    expect(payrollRunGuardProblems({ ...fn, config: null }, [trigger])).toHaveLength(1);
    expect(payrollRunGuardProblems({ ...fn, body: PAYROLL_RUN_GUARD_BODY.replace('23514', '00000') }, [trigger])).toHaveLength(1);
    expect(payrollRunGuardProblems({ ...fn, public_execute: true }, [trigger])).toHaveLength(1);
    expect(payrollRunGuardProblems({ ...fn, app_execute: true }, [trigger])).toHaveLength(1);
    expect(payrollRunGuardProblems(fn, [])).toHaveLength(1);
    expect(payrollRunGuardProblems(fn, [{ ...trigger, enabled: 'D' }])).toHaveLength(1);
    expect(payrollRunGuardProblems(fn, [{ ...trigger, tgtype: 17 }])).toHaveLength(1);
    expect(payrollRunGuardProblems(fn, [{ ...trigger, fn: 'core.other()' }])).toHaveLength(1);
  });

  it('the migration checks read the catalog only', () => {
    for (const sql of [PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL, CORE_PAYROLL_RUN_GUARD_STATE_SQL]) {
      expect(sql).toMatch(/^SELECT /);
      expect(sql.replace(/'EXECUTE'/g, '')).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|GRANT|REVOKE|EXECUTE)\b/);
    }
  });

  it('exactly one workspace command carries it (structure level 27, review C-1); the goldens pin the function body and the core trigger', () => {
    const named = Object.entries(WORKSPACE_UPGRADE_COMMANDS).flatMap(([version, commands]) =>
      commands.filter((c) => /payroll_?run/i.test(c.name)).map((c) => ({ version, c })),
    );
    expect(named.map(({ version, c }) => [version, c.name, c.timestamp, c.structure?.level])).toEqual([
      ['0-7', 'PayrollRunTransitionGuard', 1786723510000, 27],
    ]);
    // The level-27 statement is the trigger, then (decision 51, release gate) the payslip own-pay WITH CHECK on the copy.
    expect(named[0].c.sql?.(W)).toBe(workspacePayrollRunTransitionGuardSql(W));
    expect(workspacePayrollRunTransitionGuardSql(W).startsWith(`${payrollRunTransitionGuardSql(W)};\n`)).toBe(true);
    const body = md5(`${PAYROLL_RUN_GUARD_BODY}|`);
    // def= (posture #253): md5(tgtype | columns | WHEN | deferrable | initdeferred | args | transition tables); a BEFORE UPDATE
    // row trigger with no columns, WHEN or args: the same shape as payroll_record_guard, so the same hash.
    const def = md5('19|-|-|false|false||-|-');
    for (const g of [SEMANTIC_GOLDEN_PG16, SEMANTIC_GOLDEN_PG17, SEMANTIC_GOLDEN_PG18]) {
      expect(g).toContain(
        `function|payroll_run_transition_guard()|owner=crewflow|definer=false|lang=plpgsql|vol=v|strict=false|leakproof=false|config=search_path=pg_catalog, pg_temp|body=${body}`,
      );
      expect(g.filter((l) => l.startsWith('trigger|payroll_run|payroll_run_transition_guard|'))).toEqual([
        `trigger|payroll_run|payroll_run_transition_guard|enabled=O|core.payroll_run_transition_guard()|def=${def}`,
      ]);
      expect(g).toContain(`trigger|payroll_record|payroll_record_guard|enabled=O|core.payroll_record_guard()|def=${def}`);
    }
  });
});
