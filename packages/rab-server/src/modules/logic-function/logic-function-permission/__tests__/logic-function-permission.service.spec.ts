import { PermissionFlag } from '@rab/shared';

import { AiAccessRevokedError } from '../../../ai/exceptions/ai.exceptions';
import type { LogicFunctionRecord } from '../../contract/logic-function.contract';
import { LOGIC_FUNCTION_LOOKUPS } from '../constants/lookup-catalogue';
import { LogicFunctionNotAvailableException } from '../../logic-function-executor/exceptions/execution.exceptions';
import { LogicFunctionPermissionService } from '../services/logic-function-permission.service';

const ids = {
  organisationId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  userId: '33333333-3333-4333-8333-333333333333',
  sessionId: '44444444-4444-4444-8444-444444444444',
};
const actor = { ...ids, timezone: 'Europe/London' };

function make(held: (flag: string) => boolean = () => true) {
  const access = { assertFunctionRunAllowed: jest.fn(async () => ({ timezone: 'Europe/London', provider: 'available' as const })) };
  const contexts: Array<{ ctx: unknown; opts: unknown }> = [];
  const tenant = { runInTenantContext: jest.fn(async (ctx: unknown, fn: (m: unknown) => Promise<unknown>, opts?: unknown) => (contexts.push({ ctx, opts }), fn({}))) };
  const permissions = { userHasPermissionTx: jest.fn(async (_m: unknown, _c: unknown, flag: string) => held(flag)) };
  const service = new LogicFunctionPermissionService(access as never, tenant as never, permissions as never);
  return { service, access, tenant, permissions, contexts };
}

describe('LogicFunctionPermissionService (the check of every run)', () => {
  it('passes only the verified ids to the AI gate, every time (no cache)', async () => {
    const { service, access } = make();
    await service.assertCanRun(ids);
    await service.assertCanRun(ids);
    expect(access.assertFunctionRunAllowed).toHaveBeenCalledTimes(2);
    expect(access.assertFunctionRunAllowed).toHaveBeenCalledWith(ids);
  });

  it.each([
    ['the owner was removed (account inactive)', 'account'],
    ['the session ended', 'session'],
    ['ai.use was revoked', 'permission'],
    ['no longer CEO or the current Initial Manager', 'eligibility'],
    ['the organisation AI switch is off', 'organisation_disabled'],
    ['the platform AI switch is off', 'platform_disabled'],
  ])('%s: the uniform 404, and canRun is null', async (_label, reason) => {
    const { service, access } = make();
    access.assertFunctionRunAllowed.mockRejectedValue(new AiAccessRevokedError(reason));
    await expect(service.assertCanRun(ids)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    expect(await service.canRun(ids)).toBeNull();
  });

  it('a missing id is refused before any read; an unexpected error is not swallowed by assertCanRun but canRun fails closed', async () => {
    const { service, access } = make();
    await expect(service.assertCanRun({ ...ids, sessionId: '' })).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    expect(access.assertFunctionRunAllowed).not.toHaveBeenCalled();
    access.assertFunctionRunAllowed.mockRejectedValue(new Error('db down'));
    await expect(service.assertCanRun(ids)).rejects.toThrow('db down');
    expect(await service.canRun(ids)).toBeNull();
  });

  it('own live function only', () => {
    const { service } = make();
    const rec = { organisationId: ids.organisationId, workspaceId: ids.workspaceId, ownerUserId: ids.userId, deletedAt: null } as LogicFunctionRecord;
    expect(service.isOwnLiveFunction(rec, ids)).toBe(true);
    expect(service.isOwnLiveFunction({ ...rec, ownerUserId: '99999999-9999-4999-8999-999999999999' }, ids)).toBe(false);
    expect(service.isOwnLiveFunction({ ...rec, organisationId: '77777777-7777-4777-8777-777777777777' }, ids)).toBe(false);
    expect(service.isOwnLiveFunction({ ...rec, workspaceId: '88888888-8888-4888-8888-888888888888' }, ids)).toBe(false);
    expect(service.isOwnLiveFunction({ ...rec, deletedAt: '2026-12-25T00:00:00.000Z' }, ids)).toBe(false);
    expect(service.isOwnLiveFunction(null, ids)).toBe(false);
  });

  it("a lookup's flag is re-read in a READ ONLY tenant transaction; an error refuses", async () => {
    const { service, permissions, contexts } = make((flag) => flag === PermissionFlag.SCHEDULE_VIEW);
    expect(await service.isLookupPermitted(actor, PermissionFlag.SCHEDULE_VIEW)).toBe(true);
    expect(await service.isLookupPermitted(actor, PermissionFlag.VENUE_VIEW)).toBe(false);
    expect(contexts.every((c) => (c.opts as { readOnly?: boolean }).readOnly === true)).toBe(true);
    permissions.userHasPermissionTx.mockRejectedValueOnce(new Error('db down'));
    expect(await service.isLookupPermitted(actor, PermissionFlag.SCHEDULE_VIEW)).toBe(false);
  });

  it('permitted lookups: only those whose flag is held now, never payroll; an error offers none', async () => {
    const flagOf = (name: string) => (name === 'get_venue_summary' ? PermissionFlag.VENUE_VIEW : PermissionFlag.SCHEDULE_VIEW);
    const { service, permissions } = make((flag) => flag === PermissionFlag.SCHEDULE_VIEW);
    const views = await service.permittedLookups(actor, flagOf);
    expect(views.map((v) => v.name)).toEqual(LOGIC_FUNCTION_LOOKUPS.map((l) => l.name).filter((n) => n !== 'get_venue_summary'));
    expect(views.some((v) => /payroll/i.test(v.name))).toBe(false);
    expect(views.find((v) => v.name === 'find_shifts')).toMatchObject({ nameFilter: true, limit: true });
    permissions.userHasPermissionTx.mockRejectedValueOnce(new Error('db down'));
    expect(await service.permittedLookups(actor, flagOf)).toEqual([]);
    expect(await service.permittedLookups(actor, () => undefined)).toEqual([]);
  });
});
