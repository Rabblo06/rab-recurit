import { ForbiddenException } from '@nestjs/common';

import { PlatformAdminService } from './platform-admin.service';

/**
 * Owner rules R.4 (26 Dec) with H100 built as (a), like Twenty's `updateServerAdminAccess`
 * (admin-panel-server-admin.service.ts:74-86): granting or removing platform admin takes the actor's own FRESH
 * authenticator code, and an actor without two-factor is refused. Unit level: which proof is asked for, with which
 * messages, and that nothing is written before it passes. The real code check runs in admin-panel-followup.integration.
 */
describe('PlatformAdminService grant/revoke: the actor\'s fresh code (R.4, H100 (a))', () => {
  const ACTOR = { userId: '11111111-1111-4111-8111-111111111111', organisationId: '22222222-2222-4222-8222-222222222222', sessionId: 'sid-1' };
  const TARGET = '33333333-3333-4333-8333-333333333333';

  function build(opts: { isAdmin?: boolean; stepUp?: jest.Mock } = {}) {
    const tx = jest.fn();
    const tenantContext = {
      runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: { query: jest.Mock }) => unknown) => {
        // The admin pre-check opens its own context; anything else is the write transaction.
        const query = jest.fn(async (sql: string) => {
          if (sql.includes('is_active_platform_admin')) return [{ is_active_platform_admin: opts.isAdmin ?? true }];
          tx(sql);
          return [];
        });
        return fn({ query });
      }),
    };
    const stepUp = { assertFreshCurrentCode: opts.stepUp ?? jest.fn(async () => undefined), assertRecentStepUp: jest.fn() };
    const service = new PlatformAdminService(tenantContext as never, { record: jest.fn() } as never, stepUp as never, { endAllForAdminTx: jest.fn() } as never);
    return { service, stepUp, tx };
  }

  it.each(['grant', 'revoke'] as const)('%s asks for the actor\'s fresh code with Twenty\'s wording and a 403 enrolment refusal; never the old 300 s window', async (method) => {
    const { service, stepUp } = build();
    await service[method](ACTOR, TARGET, { reason: 'on-call rotation', code: '123456' }).catch(() => undefined);
    expect(stepUp.assertRecentStepUp).not.toHaveBeenCalled();
    expect(stepUp.assertFreshCurrentCode).toHaveBeenCalledTimes(1);
    const [ctx, code, opts] = stepUp.assertFreshCurrentCode.mock.calls[0]!;
    expect(ctx).toMatchObject({ userId: ACTOR.userId, organisationId: ACTOR.organisationId, sessionId: 'sid-1' });
    expect(code).toBe('123456');
    expect(opts.requiredMessage).toBe('Enter your two-factor authentication code to manage platform admins.');
    expect(opts.action).toBe(method === 'grant' ? 'platform.admin.grant' : 'platform.admin.revoke'); // #529 review LOW-1
    expect(opts.notEnabled).toBeInstanceOf(ForbiddenException);
    expect(opts.notEnabled.getResponse()).toEqual({
      code: 'STEP_UP_MFA_ENROLMENT_REQUIRED',
      message: 'Set up two-factor authentication on your own account to manage platform admins.',
    });
  });

  it.each(['grant', 'revoke'] as const)('%s: a refused code writes nothing (no transaction is opened)', async (method) => {
    const refused = new ForbiddenException({ code: 'STEP_UP_MFA_REQUIRED', message: 'x' });
    const { service, tx } = build({ stepUp: jest.fn(async () => Promise.reject(refused)) });
    await expect(service[method](ACTOR, TARGET, { reason: 'no code here' })).rejects.toBe(refused);
    expect(tx).not.toHaveBeenCalled();
  });

  it('the cheaper refusals come first and spend no code: inspection, not an admin, no reason, removing yourself', async () => {
    const { service, stepUp } = build();
    await expect(service.grant({ ...ACTOR, inspectedBy: ACTOR.userId }, TARGET, { reason: 'under inspect', code: '123456' })).rejects.toMatchObject({ status: 403 });
    await expect(service.grant(ACTOR, TARGET, { code: '123456' })).rejects.toMatchObject({ status: 400 });
    await expect(service.revoke(ACTOR, ACTOR.userId, { reason: 'leaving the team', code: '123456' })).rejects.toMatchObject({ status: 409 });
    const notAdmin = build({ isAdmin: false });
    await expect(notAdmin.service.grant(ACTOR, TARGET, { reason: 'self promotion', code: '123456' })).rejects.toMatchObject({ status: 403 });
    expect(stepUp.assertFreshCurrentCode).not.toHaveBeenCalled();
    expect(notAdmin.stepUp.assertFreshCurrentCode).not.toHaveBeenCalled();
  });
});
