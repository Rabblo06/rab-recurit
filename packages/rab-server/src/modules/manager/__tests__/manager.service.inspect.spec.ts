import { ForbiddenException } from '@nestjs/common';

import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { ManagerService } from '../services/manager.service';

/**
 * Admin Inspect is read-only (CLAUDE.md layer 2). Owner H87 (#582) removed the step-up / password re-entry from the
 * Manager and Venue Manager suspend / reactivate, password reset, delete and erasure, and both of those also refused an
 * inspect session; the service now refuses it itself (as #539 did for MembersService). The /venue-managers routes reach
 * these same methods through VenueManagerService. A direct caller with `inspectedBy` gets INSPECT_READ_ONLY before any
 * transaction is opened.
 */
describe('ManagerService — Admin Inspect is refused at the service layer (direct calls)', () => {
  const ORG = '0b7c2a10-0000-4000-8000-000000000201';
  const WORKSPACE = '0b7c2a10-0000-4000-8000-000000000202';
  const CEO = '0b7c2a10-0000-4000-8000-000000000203';
  const PROFILE = '0b7c2a10-0000-4000-8000-000000000204';
  const ADMIN = '0b7c2a10-0000-4000-8000-000000000205';

  const ceoCtx: AuthContext = { organisationId: ORG, workspaceId: WORKSPACE, userId: CEO, role: 'CEO' };
  const inspectCtx: AuthContext = { ...ceoCtx, inspectedBy: ADMIN };

  let tenantContext: { runInWorkspaceContext: jest.Mock; runInTenantContext: jest.Mock };
  let service: ManagerService;

  beforeEach(() => {
    tenantContext = { runInWorkspaceContext: jest.fn().mockResolvedValue(undefined), runInTenantContext: jest.fn().mockResolvedValue(undefined) };
    service = Object.create(ManagerService.prototype) as ManagerService;
    Object.assign(service, { tenantContext });
  });

  const calls: Array<[string, (ctx: AuthContext) => Promise<unknown>]> = [
    ['setActive (suspend)', (ctx) => service.setActive(ctx, PROFILE, false)],
    ['setActive (reactivate)', (ctx) => service.setActive(ctx, PROFILE, true)],
    ['resetPassword', (ctx) => service.resetPassword(ctx, PROFILE)],
    ['deleteUser', (ctx) => service.deleteUser(ctx, PROFILE)],
    ['deleteVenueManagerUser', (ctx) => service.deleteVenueManagerUser(ctx, PROFILE)],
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
    expect(tenantContext.runInTenantContext).not.toHaveBeenCalled();
    expect(tenantContext.runInWorkspaceContext).not.toHaveBeenCalled();
  });

  it.each(calls)('control: %s without inspectedBy reaches the tenant transaction (the refusal is inspect-specific)', async (_name, call) => {
    await call(ceoCtx).catch(() => undefined);
    expect(tenantContext.runInTenantContext).toHaveBeenCalledTimes(1);
    expect(tenantContext.runInTenantContext.mock.calls[0]![0]).toBe(ceoCtx);
  });
});
