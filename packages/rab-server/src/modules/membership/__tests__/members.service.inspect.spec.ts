import { ForbiddenException } from '@nestjs/common';

import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { MembersService } from '../services/members.service';

/**
 * Admin Inspect is read-only (CLAUDE.md layer 2). Owner H87 removed the step-up from changeRole / suspend / reinstate,
 * and the step-up also refused an inspect session; the service now refuses it itself. A direct service caller (no
 * guard, no HTTP) passing a context with `inspectedBy` gets INSPECT_READ_ONLY before any transaction is opened, so no
 * role, membership, security version, push device or audit row can be touched.
 */
describe('MembersService — Admin Inspect is refused at the service layer (direct calls)', () => {
  const ORG = '0b7c2a10-0000-4000-8000-000000000001';
  const WORKSPACE = '0b7c2a10-0000-4000-8000-000000000002';
  const OWNER = '0b7c2a10-0000-4000-8000-000000000003';
  const MEMBER = '0b7c2a10-0000-4000-8000-000000000004';
  const ROLE = '0b7c2a10-0000-4000-8000-000000000005';
  const ADMIN = '0b7c2a10-0000-4000-8000-000000000006';

  const ownerCtx: AuthContext = { organisationId: ORG, workspaceId: WORKSPACE, userId: OWNER, role: 'MANAGER' };
  const inspectCtx: AuthContext = { ...ownerCtx, inspectedBy: ADMIN };

  let runInTenantContext: jest.Mock;
  let audit: { record: jest.Mock };
  let securityVersion: { bumpUser: jest.Mock };
  let workspaceMembership: { suspendForUser: jest.Mock; reinstateForUser: jest.Mock };
  let service: MembersService;

  beforeEach(() => {
    // Never reached on the refusal path; on the control path it stands in for the transaction without running it.
    runInTenantContext = jest.fn().mockResolvedValue(undefined);
    audit = { record: jest.fn() };
    securityVersion = { bumpUser: jest.fn() };
    workspaceMembership = { suspendForUser: jest.fn(), reinstateForUser: jest.fn() };
    service = new MembersService(
      { runInTenantContext } as never,
      { userHasPermissionTx: jest.fn() } as never,
      { loadAssignableTx: jest.fn() } as never,
      securityVersion as never,
      workspaceMembership as never,
      audit as never,
    );
  });

  const calls: Array<[string, (ctx: AuthContext) => Promise<void>]> = [
    ['changeRole', (ctx) => service.changeRole(ctx, MEMBER, ROLE)],
    ['suspend', (ctx) => service.suspend(ctx, MEMBER)],
    ['reinstate', (ctx) => service.reinstate(ctx, MEMBER)],
  ];

  it.each(calls)('ABUSE: %s with an inspect context is refused 403 INSPECT_READ_ONLY and opens no transaction', async (_name, call) => {
    let thrown: unknown;
    try {
      await call(inspectCtx);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ForbiddenException);
    expect((thrown as ForbiddenException).getStatus()).toBe(403);
    expect((thrown as ForbiddenException).getResponse()).toMatchObject({ code: 'INSPECT_READ_ONLY' });
    expect(runInTenantContext).not.toHaveBeenCalled();
    expect(securityVersion.bumpUser).not.toHaveBeenCalled();
    expect(workspaceMembership.suspendForUser).not.toHaveBeenCalled();
    expect(workspaceMembership.reinstateForUser).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it.each(calls)('control: %s without inspectedBy reaches the tenant transaction (the refusal is inspect-specific)', async (_name, call) => {
    await expect(call(ownerCtx)).resolves.toBeUndefined();
    expect(runInTenantContext).toHaveBeenCalledTimes(1);
    expect(runInTenantContext.mock.calls[0]![0]).toBe(ownerCtx);
  });
});
