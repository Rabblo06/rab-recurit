import { EntityManager } from 'typeorm';

import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { bindBusinessSchema } from '../../../engine/core-modules/tenant/business-tables';
import { FieldPolicy, FieldPolicyService } from '../../identity/member-access/field-policy.service';
import { FIELD_POLICY_OBJECTS } from '../../identity/member-access/field-policy.registry';
import { PayrollAdjustmentService } from './payroll-adjustment.service';
import { PayrollRunService } from './payroll-run.service';

/**
 * Review fix 1 (owner decision 3), without a database: the REAL run and adjustment serialisers, given a 'payroll_record'
 * field policy that hides `amount` (and `payRate`), emit no *Pence key anywhere in the payload, nested rows included (run
 * totals, staff rows, their adjustment lines, payslips; the run list; the adjustment list).
 *
 * Why a unit test and not an HTTP case: every money field's sensitiveAuthority is payroll.view, and payroll.view is also
 * what every payroll route requires, so no real caller can both reach these routes and have amounts hidden (custom members,
 * whose roles could hide a field, can never hold payroll.view). The policy is therefore injected here. The FieldPolicyService
 * resolution rules themselves are covered in identity/member-access/__tests__/field-policy.service.spec.ts.
 */
const ORG = '00000000-0000-4000-8000-0000000000a1';
const WS = '00000000-0000-4000-8000-0000000000b1';
const ME = '00000000-0000-4000-8000-0000000000c1';
const RUN = '00000000-0000-4000-8000-0000000000e1';
const PERIOD = '00000000-0000-4000-8000-0000000000e2';
const S1 = '00000000-0000-4000-8000-0000000000d1';
const S2 = '00000000-0000-4000-8000-0000000000d2';
const ctx = { organisationId: ORG, workspaceId: WS, userId: ME, role: '' } as AuthContext;

const policyHiding = (keys: string[]): FieldPolicy => {
  const fields = FIELD_POLICY_OBJECTS.payroll_record.fields.filter((f) => keys.includes(f.key));
  return { object: 'payroll_record', hiddenFields: new Set(keys), hiddenProperties: new Set(fields.flatMap((f) => [...f.properties])) };
};
const AMOUNT_HIDDEN = () => policyHiding(['amount', 'payRate']);
const NOTHING_HIDDEN = () => policyHiding([]);

/** Every *Pence key at any depth, with its path. */
const pence = (v: unknown, path = '$'): string[] => {
  if (Array.isArray(v)) return v.flatMap((x, i) => pence(x, `${path}[${i}]`));
  if (v && typeof v === 'object') return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => [...(/Pence$/.test(k) ? [`${path}.${k}`] : []), ...pence(x, `${path}.${k}`)]);
  return [];
};

const periodRow = { id: PERIOD, start: '2026-11-30', end: '2026-12-13', payday: '2026-12-23', note: null, needs_confirmation: false };
const staffRow = (id: string, first: string, gross: string, payslip: boolean) => ({
  staff_profile_id: id, first_name: first, last_name: 'Staff', staff_ref: null, records: gross === '0' ? 0 : 1, minutes: gross === '0' ? 0 : 240,
  gross, late: 0, holiday: gross === '0' ? '0' : '580', payslip_id: payslip ? `ps-${id}` : null, version: 1, net_pence: payslip ? '4000' : null, net_source: payslip ? 'provider_document' : null,
  paid_at: null, payment_reference: null, file_id: null, uploaded_at: null, filename: null,
});

/** A manager whose query() answers by SQL shape; anything unrecognised returns no rows. */
function managerAnswering(respond: (sql: string) => unknown[] | undefined): EntityManager {
  const manager = {
    queryRunner: { isReleased: false, isTransactionActive: true },
    // businessTables() renders "core"."payroll_run": match on the unquoted, single-spaced text.
    query: jest.fn(async (sql: string) => respond(sql.replace(/"/g, '').replace(/\s+/g, ' ')) ?? []),
  } as unknown as EntityManager;
  bindBusinessSchema(manager, 'core', WS);
  return manager;
}

function fieldPolicy(policy: FieldPolicy): FieldPolicyService {
  const fp = new FieldPolicyService({} as never, {} as never);
  fp.resolveTx = jest.fn(async () => policy);
  return fp;
}

const allowed = () => ({
  tenantContext: (m: EntityManager) => ({ runInWorkspaceContext: jest.fn(async (_c: AuthContext, fn: (mm: EntityManager) => unknown) => fn(m)) }),
  permissions: { userHasPermissionTx: jest.fn(async () => true) },
  resourceScope: { assertHasWorkspace: jest.fn(), resolveTx: jest.fn(async () => ({ kind: 'owner', ownerUserId: ME, delegated: false })) },
});

function runService(policy: FieldPolicy) {
  const m = managerAnswering((sql) => {
    if (/FROM core\.payroll_run r JOIN core\.payroll_calendar_period p/.test(sql)) return [{ id: RUN, status: 'finalised', period_start: periodRow.start, period_end: periodRow.end, payday: periodRow.payday }];
    if (/SELECT r\.id, r\.status, r\.period_id, r\.prepared_at/.test(sql)) return [{ id: RUN, status: 'finalised', period_id: PERIOD, prepared_at: new Date('2026-12-14T09:00:00Z'), finalised_at: null, prepared_by_name: 'A Manager', finalised_by_name: null }];
    if (/FROM core\.payroll_calendar_period p WHERE p\.organisation_id = \$1 AND p\.active/.test(sql)) return [periodRow];
    if (/FROM core\.payroll_calendar_period p WHERE p\.organisation_id = \$1 AND p\.id = ANY/.test(sql)) return [periodRow];
    if (/FROM core\.payroll_run_line l JOIN/.test(sql)) return [staffRow(S1, 'Ava', '4800', true)];
    if (/WHERE sp\.id = ANY\(\$2::uuid\[\]\) AND sp\.workspace_id = \$3/.test(sql)) return [staffRow(S2, 'Ben', '0', false)];
    // The run's approved adjustment lines (loadRunAdjustmentLines, read by the run view itself).
    if (/FROM core\.payroll_adjustment WHERE run_id = \$1 AND organisation_id = \$2 AND workspace_id = \$3/.test(sql)) return [
      { id: 'adj-1', staff_profile_id: S1, kind: 'bonus', amount_pence: '2500', corrects_payroll_record_id: null },
      { id: 'adj-2', staff_profile_id: S1, kind: 'correction', amount_pence: '-150', corrects_payroll_record_id: 'rec-1' },
      { id: 'adj-3', staff_profile_id: S2, kind: 'expense', amount_pence: '1234', corrects_payroll_record_id: null },
    ];
    if (/GROUP BY r\.id/.test(sql)) return [{ id: RUN, period_id: PERIOD, status: 'finalised', records: 1, gross: '4800' }];
    if (/sum\(amount_pence\)::text AS total/.test(sql)) return [{ run_id: RUN, total: '2350' }];
    return undefined;
  });
  const a = allowed();
  const svc = new PayrollRunService(a.tenantContext(m) as never, a.permissions as never, a.resourceScope as never, {} as never, {} as never, {} as never);
  Object.assign(svc, {
    fieldPolicy: fieldPolicy(policy),
  });
  return svc;
}

function adjustmentService(policy: FieldPolicy) {
  const row = (id: string, status: string, over: Record<string, unknown> = {}) => ({
    id, kind: 'bonus', status, staff_profile_id: S1, staff_user_id: ME, amount_pence: '2500', reason: 'Covered a late shift', corrects_payroll_record_id: null,
    created_by: ME, created_at: new Date('2026-12-01T10:00:00Z'), decided_at: null, rejection_reason: null, run_id: null, locked_at: null, ...over,
  });
  const m = managerAnswering((sql) => {
    if (/SELECT count\(\*\)::int AS n FROM core\.payroll_adjustment a/.test(sql)) return [{ n: 3 }];
    if (/FROM core\.payroll_adjustment a WHERE .* ORDER BY a\.created_at DESC/.test(sql)) {
      return [
        row('adj-1', 'pending_approval'),
        row('adj-2', 'rejected', { amount_pence: '-150', kind: 'correction', corrects_payroll_record_id: 'rec-1', rejection_reason: 'Wrong shift' }),
        row('adj-3', 'approved', { run_id: RUN, decided_at: new Date('2026-12-02T10:00:00Z') }),
      ];
    }
    if (/SELECT sp\.id, u\.first_name, u\.last_name FROM/.test(sql)) return [{ id: S1, first_name: 'Ava', last_name: 'Staff' }];
    if (/SELECT id, period_id FROM core\.payroll_run/.test(sql)) return [{ id: RUN, period_id: PERIOD }];
    if (/FROM core\.payroll_calendar_period p WHERE p\.organisation_id = \$1 AND p\.id = ANY/.test(sql)) return [periodRow];
    return undefined;
  });
  const a = allowed();
  const svc = new PayrollAdjustmentService(a.tenantContext(m) as never, a.permissions as never, a.resourceScope as never, { record: jest.fn() } as never, {} as never);
  Object.assign(svc, { fieldPolicy: fieldPolicy(policy) });
  return svc;
}

describe('payroll serialisers under a field policy that hides amount (review fix 1)', () => {
  it('run detail: no *Pence key anywhere (totals, staff rows, adjustment lines, payslips); the rest of the view is intact', async () => {
    const out = await runService(AMOUNT_HIDDEN()).detail(ctx, RUN);
    expect(pence(out)).toEqual([]);
    expect(out.staff.map((s) => s.staffName)).toEqual(['Ava Staff', 'Ben Staff']); // the adjustment-only staff row is still there
    expect(out.staff[0]!.adjustments).toEqual([
      { id: 'adj-1', kind: 'bonus', correctsPayrollRecordId: null },
      { id: 'adj-2', kind: 'correction', correctsPayrollRecordId: 'rec-1' },
    ]);
    expect(out.staff[0]!.payslip).toMatchObject({ id: `ps-${S1}`, status: 'processing' });
    expect(out.totals).toMatchObject({ records: 1, staff: 2, minutes: 240 });
  });

  it('run detail, positive control: the same payload with nothing hidden does carry money at every depth', async () => {
    const out = await runService(NOTHING_HIDDEN()).detail(ctx, RUN);
    const keys = pence(out);
    expect(keys).toEqual(expect.arrayContaining(['$.totals.totalPence', '$.staff[0].grossPence', '$.staff[0].holidayPayPence', '$.staff[0].adjustments[0].amountPence', '$.staff[0].payslip.netPence']));
  });

  it('run list: no *Pence key on any period run summary', async () => {
    const out = await runService(AMOUNT_HIDDEN()).listPeriods(ctx);
    expect(out.periods.some((p) => p.run)).toBe(true);
    expect(pence(out)).toEqual([]);
    expect(pence((await runService(NOTHING_HIDDEN()).listPeriods(ctx)))).toEqual(
      expect.arrayContaining(['$.periods[0].run.grossPence', '$.periods[0].run.adjustmentsPence', '$.periods[0].run.totalPence']));
  });

  it('adjustment list: no amountPence on any entry (pending, rejected, included in a run); nothing else removed', async () => {
    const out = await adjustmentService(AMOUNT_HIDDEN()).list(ctx, {});
    expect(out.total).toBe(3);
    expect(out.data).toHaveLength(3);
    expect(pence(out)).toEqual([]);
    expect(out.data[0]).toMatchObject({ id: 'adj-1', kind: 'bonus', reason: 'Covered a late shift', staffName: 'Ava Staff' });
    expect(out.data[2]).toMatchObject({ id: 'adj-3', runId: RUN, payrollPeriod: { id: PERIOD } });
    expect(pence(await adjustmentService(NOTHING_HIDDEN()).list(ctx, {}))).toEqual(['$.data[0].amountPence', '$.data[1].amountPence', '$.data[2].amountPence']);
  });
});
