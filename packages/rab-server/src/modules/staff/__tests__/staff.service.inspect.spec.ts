import { ForbiddenException } from '@nestjs/common';

import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { StaffService } from '../services/staff.service';

/**
 * Admin Inspect is read-only (CLAUDE.md layer 2). Owner H87 (#582) removed the step-up / password re-entry from staff
 * deactivate, reactivate, password reset, delete and erasure, and both of those also refused an inspect session; the
 * service now refuses it itself, the same way #539 did for MembersService. A direct service caller (no guard, no HTTP)
 * passing a context with `inspectedBy` gets INSPECT_READ_ONLY before any transaction is opened.
 */
describe('StaffService — Admin Inspect is refused at the service layer (direct calls)', () => {
  const ORG = '0b7c2a10-0000-4000-8000-000000000101';
  const WORKSPACE = '0b7c2a10-0000-4000-8000-000000000102';
  const MANAGER = '0b7c2a10-0000-4000-8000-000000000103';
  const PROFILE = '0b7c2a10-0000-4000-8000-000000000104';
  const ADMIN = '0b7c2a10-0000-4000-8000-000000000105';

  const managerCtx: AuthContext = { organisationId: ORG, workspaceId: WORKSPACE, userId: MANAGER, role: 'MANAGER' };
  const inspectCtx: AuthContext = { ...managerCtx, inspectedBy: ADMIN };

  let tenantContext: { runInWorkspaceContext: jest.Mock; runInTenantContext: jest.Mock };
  let service: StaffService;

  beforeEach(() => {
    // Never reached on the refusal path; on the control path it stands in for the transaction without running it.
    tenantContext = { runInWorkspaceContext: jest.fn().mockResolvedValue(undefined), runInTenantContext: jest.fn().mockResolvedValue(undefined) };
    service = Object.create(StaffService.prototype) as StaffService;
    Object.assign(service, { tenantContext });
  });

  const calls: Array<[string, (ctx: AuthContext) => Promise<unknown>]> = [
    ['deactivate', (ctx) => service.deactivate(ctx, PROFILE)],
    ['reactivate', (ctx) => service.reactivate(ctx, PROFILE)],
    ['resetPassword', (ctx) => service.resetPassword(ctx, PROFILE)],
    ['deleteUser', (ctx) => service.deleteUser(ctx, PROFILE)],
    ['erasePersonalData', (ctx) => service.erasePersonalData(ctx, PROFILE)],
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
    expect(tenantContext.runInWorkspaceContext).not.toHaveBeenCalled();
    expect(tenantContext.runInTenantContext).not.toHaveBeenCalled();
  });

  it.each(calls)('control: %s without inspectedBy reaches the workspace transaction (the refusal is inspect-specific)', async (_name, call) => {
    // What runs after the (mocked) transaction is not this test's concern; only that the transaction was reached.
    await call(managerCtx).catch(() => undefined);
    expect(tenantContext.runInWorkspaceContext).toHaveBeenCalledTimes(1);
    expect(tenantContext.runInWorkspaceContext.mock.calls[0]![0]).toBe(managerCtx);
  });
});
