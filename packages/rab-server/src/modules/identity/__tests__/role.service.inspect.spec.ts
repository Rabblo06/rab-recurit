import { ForbiddenException } from '@nestjs/common';

import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { RoleService } from '../services/role.service';

/**
 * Admin Inspect is read-only (CLAUDE.md layer 2). Owner H87 (#561) removed the step-up from custom role create /
 * update / delete, and the step-up also refused an inspect session; the service now refuses it itself, the same way
 * #539 did for MembersService. A direct service caller (no guard, no HTTP) passing a context with `inspectedBy` gets
 * INSPECT_READ_ONLY before any transaction is opened, so no role, rule, security version or audit row can be touched.
 */
describe('RoleService — Admin Inspect is refused at the service layer (direct calls)', () => {
  const ORG = '0b7c2a10-0000-4000-8000-000000000301';
  const WORKSPACE = '0b7c2a10-0000-4000-8000-000000000302';
  const MANAGER = '0b7c2a10-0000-4000-8000-000000000303';
  const ROLE = '0b7c2a10-0000-4000-8000-000000000304';
  const ADMIN = '0b7c2a10-0000-4000-8000-000000000305';

  const managerCtx: AuthContext = { organisationId: ORG, workspaceId: WORKSPACE, userId: MANAGER, role: 'MANAGER' };
  const inspectCtx: AuthContext = { ...managerCtx, inspectedBy: ADMIN };
  const definition = { name: 'Inspect probe', assignableToMembers: true, readAllObjects: false, objects: [] } as never;

  let runInTenantContext: jest.Mock;
  let audit: { record: jest.Mock };
  let securityVersion: { bumpRole: jest.Mock };
  let service: RoleService;

  beforeEach(() => {
    // Never reached on the refusal path; on the control path it stands in for the transaction without running it.
    runInTenantContext = jest.fn().mockResolvedValue(undefined);
    audit = { record: jest.fn() };
    securityVersion = { bumpRole: jest.fn() };
    service = new RoleService(
      { runInTenantContext } as never,
      audit as never,
      securityVersion as never,
      { userHasPermissionTx: jest.fn() } as never,
      {} as never,
    );
  });

  const calls: Array<[string, (ctx: AuthContext) => Promise<unknown>]> = [
    ['create', (ctx) => service.create(ctx, definition)],
    ['update', (ctx) => service.update(ctx, ROLE, definition)],
    ['delete', (ctx) => service.delete(ctx, ROLE)],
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
    expect(securityVersion.bumpRole).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it.each(calls)('control: %s without inspectedBy reaches the tenant transaction (the refusal is inspect-specific)', async (_name, call) => {
    await expect(call(managerCtx)).resolves.toBeUndefined();
    expect(runInTenantContext).toHaveBeenCalledTimes(1);
    expect(runInTenantContext.mock.calls[0]![0]).toBe(managerCtx);
  });
});
