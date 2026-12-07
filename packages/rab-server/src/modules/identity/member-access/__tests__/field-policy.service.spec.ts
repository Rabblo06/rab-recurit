import { PermissionFlag } from '@rab/shared';
import { EntityManager } from 'typeorm';

import { PermissionsService } from '../../../../engine/core-modules/permissions/permissions.service';
import { ResourceScope, ResourceScopeService } from '../../../../engine/core-modules/resource-scope/resource-scope.service';
import { AuthContext } from '../../../../engine/core-modules/tenant/auth-context.interface';
import { buildPayrollRunCsv, csvCell, RunView } from '../../../payroll/services/payroll-run.service';
import { FieldPolicyService } from '../field-policy.service';
import { FIELD_POLICY_OBJECTS } from '../field-policy.registry';

/**
 * Wave 5 — layer-2 field policy for attendance / payroll read DTOs and exports. Pure unit tests: the permission lookup,
 * the caller's scope and the role_field_permission rows are stubbed; every DENIAL path is asserted.
 */
const ctx = { organisationId: 'org', workspaceId: 'ws', userId: 'u1', role: '' } as unknown as AuthContext;

function service(opts: { held: string[]; scope: ResourceScope; roles?: string[]; fieldRows?: Array<{ role_id: string; field_key: string; can_read: boolean }>; throwOn?: string }) {
  const permissions = {
    userHasPermissionTx: jest.fn(async (_m: unknown, _c: unknown, flag: string) => {
      if (opts.throwOn === flag) throw new Error('lookup failed');
      return opts.held.includes(flag);
    }),
  } as unknown as PermissionsService;
  const resourceScope = { resolveTx: jest.fn(async () => opts.scope) } as unknown as ResourceScopeService;
  const manager = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('FROM core.user_role')) return (opts.roles ?? []).map((id) => ({ id }));
      if (sql.includes('FROM core.role_field_permission')) return opts.fieldRows ?? [];
      throw new Error(`unexpected SQL ${sql}`);
    }),
  } as unknown as EntityManager;
  return { svc: new FieldPolicyService(permissions, resourceScope), manager };
}

const OWNER: ResourceScope = { kind: 'owner', ownerUserId: 'u1', delegated: false };
const MEMBER: ResourceScope = { kind: 'owner', ownerUserId: 'owner', delegated: true };
const VENUE: ResourceScope = { kind: 'venue', venueIds: ['v1'] };

const summary = { id: 'a1', workedMinutes: 240, earnedPence: 4800, payrollApprovedPence: 4800, staffName: 'Ava Staff' };

describe('FieldPolicyService', () => {
  it('a payroll.view holder (owner scope) sees every field', async () => {
    const { svc, manager } = service({ held: [PermissionFlag.PAYROLL_VIEW], scope: OWNER });
    const policy = await svc.resolveTx(manager, ctx, 'attendance');
    expect(policy.hiddenFields.size).toBe(0);
    expect(svc.omit(policy, summary)).toEqual(summary);
  });

  it('without payroll.view, money properties are ABSENT (not null); worked time stays', async () => {
    const { svc, manager } = service({ held: [PermissionFlag.ATTENDANCE_VIEW], scope: OWNER });
    const policy = await svc.resolveTx(manager, ctx, 'attendance');
    expect(svc.isVisible(policy, 'earnings')).toBe(false);
    expect(svc.isVisible(policy, 'workedTime')).toBe(true);
    const out = svc.omit(policy, summary);
    expect(out).not.toHaveProperty('earnedPence');
    expect(out).not.toHaveProperty('payrollApprovedPence');
    expect(out).toMatchObject({ id: 'a1', workedMinutes: 240, staffName: 'Ava Staff' });
  });

  it('a Venue Manager never sees money, even if payroll.view were granted by mistake (venue scope)', async () => {
    const { svc, manager } = service({ held: [PermissionFlag.PAYROLL_VIEW, PermissionFlag.ATTENDANCE_VIEW], scope: VENUE });
    const policy = await svc.resolveTx(manager, ctx, 'attendance');
    expect(svc.isVisible(policy, 'earnings')).toBe(false);
    const payroll = await svc.resolveTx(manager, ctx, 'payroll_record');
    expect(svc.isVisible(payroll, 'amount')).toBe(false);
    expect(svc.isVisible(payroll, 'payRate')).toBe(false);
  });

  it('a custom workspace-member with no custom role sees no field at all (fail closed)', async () => {
    const { svc, manager } = service({ held: [PermissionFlag.PAYROLL_VIEW], scope: MEMBER, roles: [] });
    const policy = await svc.resolveTx(manager, ctx, 'attendance');
    expect([...policy.hiddenFields].sort()).toEqual(['earnings', 'workedTime']);
  });

  it('a member: every role must leave a field visible (role_field_permission deny on ONE role hides it); money defaults hidden', async () => {
    const { svc, manager } = service({
      held: [],
      scope: MEMBER,
      roles: ['r1', 'r2'],
      fieldRows: [{ role_id: 'r2', field_key: 'workedTime', can_read: false }],
    });
    const policy = await svc.resolveTx(manager, ctx, 'attendance');
    expect(svc.isVisible(policy, 'workedTime')).toBe(false);
    expect(svc.isVisible(policy, 'earnings')).toBe(false);
  });

  it('a member: an explicit visible rule on every role keeps a non-money field visible', async () => {
    const { svc, manager } = service({
      held: [],
      scope: MEMBER,
      roles: ['r1'],
      fieldRows: [{ role_id: 'r1', field_key: 'workedTime', can_read: true }],
    });
    expect(svc.isVisible(await svc.resolveTx(manager, ctx, 'attendance'), 'workedTime')).toBe(true);
  });

  it('a permission lookup that throws denies (the request fails, nothing is serialised)', async () => {
    const { svc, manager } = service({ held: [], scope: OWNER, throwOn: PermissionFlag.PAYROLL_VIEW });
    await expect(svc.resolveTx(manager, ctx, 'attendance')).rejects.toThrow('lookup failed');
  });

  it('an unknown object key is refused (fail closed, never "no policy")', async () => {
    const { svc, manager } = service({ held: [PermissionFlag.PAYROLL_VIEW], scope: OWNER });
    await expect(svc.resolveTx(manager, ctx, 'payslip' as never)).rejects.toThrow(/unknown object/);
  });
});

describe('payroll-run CSV export (field policy + formula injection)', () => {
  const view: RunView = {
    id: 'run', status: 'finalised', period: { id: 'p', start: '2026-10-01', end: '2026-10-31', payday: '2026-11-05' } as never,
    preparedAt: '', preparedByName: null, finalisedAt: null, finalisedByName: null,
    totals: { records: 1, staff: 1, minutes: 240, grossPence: 4800, lateCount: 0, holidayPayPence: 579, correctionsPence: -150, bonusesPence: 2000, expensesPence: 1234, adjustmentsPence: 3084, totalPence: 8463 },
    staff: [{
      staffProfileId: 's', staffName: '=HYPERLINK("http://evil")', staffRef: 'STAFF 1', records: 1, minutes: 240, grossPence: 4800, lateCount: 0, holidayPayPence: 579,
      correctionsPence: -150, bonusesPence: 2000, expensesPence: 1234, adjustmentsPence: 3084, totalPence: 8463, adjustments: [], payslip: null,
    }],
  };
  const policy = (hidden: string[]) => ({ object: 'payroll_record' as const, hiddenFields: new Set(hidden), hiddenProperties: new Set<string>() });

  it('all columns for a caller whose policy hides nothing', () => {
    const [header, row] = buildPayrollRunCsv(view, policy([])).split('\n');
    expect(header).toBe(
      '"Staff reference","Staff name","Period start","Period end","Payday","Shifts","Hours","Gross (GBP)","Holiday pay (GBP)","Corrections (GBP)","Bonuses (GBP)","Expenses (GBP)","Total (GBP)","Late approvals","Run status"',
    );
    // Owner decision 3: a negative correction stays a NUMBER (-1.50), never neutralised like free text ('-1.50); every cell quoted.
    // Owner decision 4: rolled-up holiday pay is its own column, included in the total.
    expect(row).toContain('"4.00","48.00","5.79","-1.50","20.00","12.34","84.63","0","finalised"');
  });

  it('a hidden field is ABSENT from the header and every row (never an empty column)', () => {
    const csv = buildPayrollRunCsv(view, policy(['amount']));
    const [header, row] = csv.split('\n');
    expect(header).not.toContain('Gross');
    for (const money of ['Holiday', 'Corrections', 'Bonuses', 'Expenses', 'Total']) expect(header).not.toContain(money);
    expect(header!.split(',')).toHaveLength(9);
    expect(row!.split(',')).toHaveLength(9);
    expect(csv).not.toContain('48.00');
    expect(csv).not.toContain('84.63');
    expect(csv).not.toContain('5.79');
    const noHours = buildPayrollRunCsv(view, policy(['amount', 'workedTime']));
    expect(noHours).not.toContain('Hours');
    expect(noHours).not.toContain('4.00');
  });

  it('neutralises spreadsheet formula injection in names (=, +, -, @, tab, CR) and quotes every cell', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe(`"'+1"`);
    expect(csvCell('-2')).toBe(`"-2"`); // a plain negative number stays a number (quoted, not prefixed)
    expect(csvCell('@SUM(A1)')).toBe(`"'@SUM(A1)"`);
    expect(csvCell('Ava, Staff')).toBe('"Ava, Staff"');
    expect(csvCell('Plain')).toBe('"Plain"');
    expect(buildPayrollRunCsv(view, policy([])).split('\n')[1]).toContain(`"'=HYPERLINK(""http://evil"")"`);
  });

  it('reads a value the way a spreadsheet does: leading space / NBSP / controls skipped, NFKC (fullwidth), split pieces checked', () => {
    expect(csvCell(' =1+1')).toBe(`"' =1+1"`);
    expect(csvCell('\uff1d1+1')).toBe(`"'\uff1d1+1"`);
    expect(csvCell(' @x')).toBe(`"' @x"`);
    expect(csvCell('\u00a0\u200b=1+1')).toBe(`"'\u00a0\u200b=1+1"`);
    expect(csvCell('\u0007-A1')).toBe(`"'\u0007-A1"`);
    expect(csvCell('a;=1+1')).toBe(`"'a;=1+1"`);
    expect(csvCell('a,+1')).toBe(`"'a,+1"`);
    expect(csvCell('line\n@x')).toBe(`"'line\n@x"`);
    expect(csvCell("O'Neil; Pier Hall")).toBe(`"O'Neil; Pier Hall"`);
    expect(csvCell('2026-11-01')).toBe('"2026-11-01"');
    expect(csvCell('')).toBe('""');
  });

  it('a plain decimal number (a negative amount) is never prefixed; anything formula-like still is', () => {
    expect(csvCell('-12.34')).toBe('"-12.34"');
    expect(csvCell(' -12.34')).toBe('" -12.34"');
    expect(csvCell('-0.5')).toBe('"-0.5"');
    expect(csvCell('12.34')).toBe('"12.34"');
    expect(csvCell('-1+2')).toBe(`"'-1+2"`);
    expect(csvCell('-A1')).toBe(`"'-A1"`);
    expect(csvCell('-12.34;=1+1')).toBe(`"'-12.34;=1+1"`);
    expect(csvCell('+12')).toBe(`"'+12"`); // only a plain (optionally negative) decimal is exempt
    expect(csvCell('-1e5')).toBe(`"'-1e5"`);
  });
});

describe('omitDeep (review fix: hidden money absent at every depth)', () => {
  const amountHidden = () => {
    const amount = FIELD_POLICY_OBJECTS.payroll_record.fields.find((f) => f.key === 'amount')!;
    return { object: 'payroll_record' as const, hiddenFields: new Set(['amount']), hiddenProperties: new Set(amount.properties) };
  };
  const pence = (v: unknown): string[] =>
    Array.isArray(v) ? v.flatMap(pence) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [...(/Pence$/.test(k) ? [k] : []), ...pence(x)]) : [];

  it("a run view with policy(['amount']) keeps no *Pence key anywhere: totals, staff rows, adjustment lines, payslip", () => {
    const run = {
      id: 'run', status: 'finalised', period: null, preparedAt: '', preparedByName: null, finalisedAt: null, finalisedByName: null,
      totals: { records: 1, staff: 1, minutes: 240, grossPence: 4800, lateCount: 0, correctionsPence: -150, bonusesPence: 2000, expensesPence: 1234, adjustmentsPence: 3084, totalPence: 7884 },
      staff: [{
        staffProfileId: 's', staffName: 'A', staffRef: null, records: 1, minutes: 240, grossPence: 4800, lateCount: 0, holidayPayPence: 579,
        correctionsPence: -150, bonusesPence: 2000, expensesPence: 1234, adjustmentsPence: 3084, totalPence: 7884,
        adjustments: [{ id: 'a1', kind: 'bonus', amountPence: 2000, correctsPayrollRecordId: null }],
        payslip: { id: 'p', status: 'paid', version: 1, document: null, netPence: 4000, netSource: 'provider_document', paidAt: null, paymentReference: null },
      }],
    };
    const svc = new FieldPolicyService({} as never, {} as never);
    const out = svc.omitDeep(amountHidden(), run);
    expect(pence(out)).toEqual([]);
    expect(out.staff[0]!.adjustments[0]).toEqual({ id: 'a1', kind: 'bonus', correctsPayrollRecordId: null });
    expect(out.totals.minutes).toBe(240);
    expect(pence(run).length).toBeGreaterThan(0); // the input is not mutated
  });

  it('an adjustment list entry loses its amount; nothing is hidden when the policy hides nothing (same object back)', () => {
    const svc = new FieldPolicyService({} as never, {} as never);
    expect(svc.omitDeep(amountHidden(), [{ id: 'x', amountPence: 5, createdAt: '2026' }])).toEqual([{ id: 'x', createdAt: '2026' }]);
    const v = { a: { amountPence: 1 } };
    expect(svc.omitDeep({ object: 'payroll_record', hiddenFields: new Set(), hiddenProperties: new Set() }, v)).toBe(v);
  });
});
