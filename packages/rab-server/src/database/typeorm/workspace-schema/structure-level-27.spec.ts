import { composeServerPathTemplateLevel26 } from './structure-level-26';
import { payslipDocumentInsertCheckSql, payslipUpdateCheckSql } from './payslip-own-pay-rls-sql';
import { composeServerPathTemplateLevel27, LEVEL_27_WORKSPACES_SQL } from './structure-level-27';
import { SERVER_PATH_SENTINEL_SCHEMA } from './v1/server-path-template';
import {
  PAYROLL_RUN_TRANSITION_GUARD,
  payrollRunTransitionGuardSql,
  workspacePayrollRunTransitionGuardSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../../engine/core-modules/upgrade/upgrade-commands/registry';
import { codeWorkspaceStructureLevel, declaredProvisionLiterals } from '../../../engine/core-modules/upgrade/workspace-structure-level';

/** Review C-1 (NEW SQL): the payroll_run transition guard on every workspace copy, structure level 27, statically. Behaviour: ws-payroll-run-transition-guard.integration.spec.ts. */
describe('payroll_run transition guard in workspace schemas (structure level 27)', () => {
  const W = 'workspace_0123456789abcdef0123456789abcdef';

  it('the command is the core trigger statement for its own schema (the same core function) plus the two own-pay ALTER POLICY statements; nothing else', () => {
    const sql = workspacePayrollRunTransitionGuardSql(W);
    const ownPayUpdate = `ALTER POLICY payslip_update ON "${W}".payslip WITH CHECK ${payslipUpdateCheckSql(W, true)}`;
    const ownPayDocument = `ALTER POLICY payslip_document_insert ON "${W}".payslip_document WITH CHECK ${payslipDocumentInsertCheckSql(W, true)}`;
    // Release gate (decision 51 on the workspace copies): WITH CHECK only, exactly the reviewed own-pay expressions for this schema.
    expect(sql).toBe([payrollRunTransitionGuardSql(W), ownPayUpdate, ownPayDocument].join(';\n'));
    expect(sql).toContain(`CREATE TRIGGER payroll_run_transition_guard BEFORE UPDATE ON "${W}".payroll_run FOR EACH ROW EXECUTE FUNCTION core.payroll_run_transition_guard();`);
    expect(sql).toContain(`t.tgrelid = '"${W}".payroll_run'::pg_catalog.regclass AND t.tgname = 'payroll_run_transition_guard'`);
    expect(ownPayUpdate).toContain(`AND (NOT (EXISTS ( SELECT 1 FROM "${W}".staff_profile sp WHERE ((sp.id = payslip.staff_profile_id) AND (sp.user_id = core.current_uid())))))`);
    expect(sql).not.toMatch(/\bUSING\b/);
    expect(sql).not.toMatch(/\b(GRANT|REVOKE|DROP|INSERT|DELETE|CREATE POLICY)\b|UPDATE\s+"/);
    expect(sql).not.toMatch(/CREATE (OR REPLACE )?FUNCTION/);
    expect([...sql.matchAll(/workspace_[0-9a-f]{32}/g)].every((m) => m[0] === W)).toBe(true);
  });

  it('refuses anything but a validated workspace schema name (core included: the core copy is its own migration)', () => {
    for (const bad of ['core', 'public', 'workspace_0123', `${W}; DROP TABLE x`, `"${W}"`]) {
      expect(() => workspacePayrollRunTransitionGuardSql(bad)).toThrow('Invalid workspace schema');
    }
  });

  it('the level-27 template is the level-26 template plus exactly the command statement', () => {
    const t26 = composeServerPathTemplateLevel26();
    const t27 = composeServerPathTemplateLevel27();
    expect(t27.startsWith(t26)).toBe(true);
    expect(t27.slice(t26.length)).toBe(`;\n${workspacePayrollRunTransitionGuardSql(SERVER_PATH_SENTINEL_SCHEMA)}`);
    expect(t27).not.toMatch(/\$(template|provision)\$/);
  });

  it('release 0.7.0 registers it as level 27, last, additive (no drop), with its provision literal mapped to 27 and a v2 fingerprint per major', () => {
    const list = WORKSPACE_UPGRADE_COMMANDS['0-7']!;
    expect(list[list.length - 1]).toBe(PAYROLL_RUN_TRANSITION_GUARD);
    expect(codeWorkspaceStructureLevel()).toBeGreaterThanOrEqual(27);
    expect(PAYROLL_RUN_TRANSITION_GUARD).toMatchObject({ kind: 'workspace', name: 'PayrollRunTransitionGuard', timestamp: 1786723510000 });
    expect(PAYROLL_RUN_TRANSITION_GUARD.structure).toMatchObject({ level: 27, provisionFunctionLiteral: 'db:provision_workspace@WorkspacePayrollRunTransitionGuard1786723510000' });
    expect(PAYROLL_RUN_TRANSITION_GUARD.structure?.mayDrop).toBeUndefined();
    expect(declaredProvisionLiterals()['db:provision_workspace@WorkspacePayrollRunTransitionGuard1786723510000']).toBe(27);
    const fps = PAYROLL_RUN_TRANSITION_GUARD.structure!.fingerprints;
    expect(Object.keys(fps).sort()).toEqual(['16', '17', '18']);
    for (const v of Object.values(fps)) expect(v).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the down() guard reads the catalog only and counts workspace payroll_run tables carrying the trigger', () => {
    expect(LEVEL_27_WORKSPACES_SQL).toMatch(/^SELECT /);
    expect(LEVEL_27_WORKSPACES_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE)\b/);
    expect(LEVEL_27_WORKSPACES_SQL).toContain(`c.relname = 'payroll_run'`);
    expect(LEVEL_27_WORKSPACES_SQL).toContain(`t.tgname = 'payroll_run_transition_guard'`);
  });
});
