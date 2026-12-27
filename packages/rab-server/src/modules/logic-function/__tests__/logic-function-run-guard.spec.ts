import 'reflect-metadata';
import { AiUnavailableReason } from '@rab/shared';
import { ExecutionContext } from '@nestjs/common';

import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { LOGIC_FUNCTIONS_SWITCH_SQL } from '../../ai/services/ai-access.service';
import { LogicFunctionNotAvailableException } from '../exceptions/logic-function.exceptions';
import { LogicFunctionRunGuard } from '../logic-function-permission/guards/logic-function-run.guard';

/**
 * LogicFunctionRunGuard: layer 1 of POST /logic-functions/test, POST /logic-functions/:id/test and GET
 * /logic-function-lookups. Review Low-1 of #494 (owner decision H80): the organisation's logic-functions admin switch is
 * read at the guard too, with the approved SQL-REVIEW §113 A.4.1 statement, after every AI gate, and refuses with the same
 * uniform 404 the service gives.
 */
const CTX: AuthContext = { organisationId: 'org-a', workspaceId: 'ws-a', userId: 'user-a', role: 'ceo', sessionId: 'sid-a' };

function guardWith(opts: { state?: unknown; switchRows?: unknown[]; switchError?: boolean; tenantError?: boolean } = {}) {
  const access = { evaluate: jest.fn(async () => opts.state ?? { available: true }) };
  const manager = { query: jest.fn(async () => (opts.switchError ? Promise.reject(new Error('db down')) : (opts.switchRows ?? [{ enabled: true }]))) };
  const tenantContext = {
    runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => {
      if (opts.tenantError) throw new Error('no connection');
      return fn(manager);
    }),
  };
  const guard = new LogicFunctionRunGuard(access as never, tenantContext as never);
  return { guard, access, manager, tenantContext };
}

const http = (ctx: AuthContext | undefined) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ authContext: ctx }) }) }) as unknown as ExecutionContext;

describe('LogicFunctionRunGuard: the H80 admin switch at the guard (review Low-1 of #494)', () => {
  it('passes when every AI gate passes and the switch is ON, reading it for the SESSION organisation, read-only, with the approved statement', async () => {
    const g = guardWith();
    await expect(g.guard.canActivate(http(CTX))).resolves.toBe(true);
    expect(g.manager.query).toHaveBeenCalledWith(LOGIC_FUNCTIONS_SWITCH_SQL, ['org-a']);
    expect(LOGIC_FUNCTIONS_SWITCH_SQL).toBe(
      'SELECT coalesce((SELECT s.logic_functions_enabled FROM core.organisation_ai_setting s WHERE s.organisation_id = $1), false) AS enabled',
    );
    const [boundCtx, , options] = g.tenantContext.runInTenantContext.mock.calls[0] as unknown as [AuthContext, unknown, { readOnly: boolean }];
    expect(boundCtx.organisationId).toBe('org-a');
    expect(options).toEqual({ readOnly: true });
  });

  it.each([
    ['no model configured (a Test calls no model)', { available: false, reason: AiUnavailableReason.NOT_CONFIGURED }],
    ['demo data only', { available: false, reason: AiUnavailableReason.DEMO_DATA_ONLY }],
  ])('%s still passes when the switch is ON', async (_label, state) => {
    await expect(guardWith({ state }).guard.canActivate(http(CTX))).resolves.toBe(true);
  });

  it.each([
    ['the switch is OFF', { switchRows: [{ enabled: false }] }],
    ['the switch row is NULL', { switchRows: [{ enabled: null }] }],
    ['no row', { switchRows: [] }],
    ['a non-boolean value', { switchRows: [{ enabled: 'true' }] }],
    ['the switch read errors', { switchError: true }],
    ['the tenant transaction errors', { tenantError: true }],
  ])('ABUSE: Test and lookups are refused at the guard when %s: the uniform 404, the same the service gives', async (_label, opts) => {
    const error = await guardWith(opts).guard.canActivate(http(CTX)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LogicFunctionNotAvailableException);
    expect((error as LogicFunctionNotAvailableException).getStatus()).toBe(404);
    expect((error as LogicFunctionNotAvailableException).getResponse()).toEqual(new LogicFunctionNotAvailableException().getResponse());
  });

  it.each([AiUnavailableReason.NOT_PERMITTED, AiUnavailableReason.NO_WORKSPACE, AiUnavailableReason.PLATFORM_DISABLED, AiUnavailableReason.ORGANISATION_DISABLED])(
    'ABUSE: a caller refused by an AI gate (%s) learns nothing about the switch: it is never read',
    async (reason) => {
      const g = guardWith({ state: { available: false, reason } });
      await expect(g.guard.canActivate(http(CTX))).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      expect(g.tenantContext.runInTenantContext).not.toHaveBeenCalled();
    },
  );

  it('ABUSE: no context, an Inspect session or no organisation is refused, and the switch is never read', async () => {
    for (const ctx of [undefined, { ...CTX, inspectedBy: 'admin-1' }, { ...CTX, organisationId: null }] as Array<AuthContext | undefined>) {
      const g = guardWith();
      await expect(g.guard.canActivate(http(ctx))).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      expect(g.manager.query).not.toHaveBeenCalled();
    }
  });
});
