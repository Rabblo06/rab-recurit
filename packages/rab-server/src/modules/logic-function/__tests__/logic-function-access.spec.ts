import 'reflect-metadata';
import { AiUnavailableReason, PermissionFlag } from '@rab/shared';
import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';

import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { GLOBAL_VALIDATION_PIPE_OPTIONS } from '../../../engine/utils/global-validation-pipe';
import { LogicFunctionAccessGuard } from '../controllers/logic-function-access.guard';
import { LogicFunctionController } from '../controllers/logic-function.controller';
import { CreateLogicFunctionDto, DeleteLogicFunctionDto, ListLogicFunctionsQueryDto, UpdateLogicFunctionDto } from '../dto/logic-function.dto';
import { LogicFunctionNotAvailableException } from '../exceptions/logic-function.exceptions';
import {
  LOGIC_FUNCTION_POLICY_KEY,
  LogicFunctionReadAccessPolicy,
  LogicFunctionRunAccessPolicy,
  LogicFunctionWriteAccessPolicy,
} from '../logic-function-permission/policies/logic-function-access.policies';
import { LogicFunctionAccessService } from '../services/logic-function-access.service';

const CTX: AuthContext = { organisationId: 'org-a', workspaceId: 'ws-a', userId: 'user-a', role: '', sessionId: 'sid-a' };

function access(evaluate: jest.Mock, opts: { aiUse?: boolean; eligible?: boolean; switchOn?: boolean | null; switchError?: boolean } = {}) {
  const aiAccess = { evaluate };
  const permissions = { userHasPermissionTx: jest.fn(async () => opts.aiUse ?? true) };
  const switchOn = opts.switchOn === undefined ? true : opts.switchOn;
  // The guard-time switch read runs in its own read-only tenant transaction.
  const switchManager = { query: jest.fn(async () => (opts.switchError ? Promise.reject(new Error('db down')) : [{ enabled: switchOn }])) };
  const tenantContext = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => fn(switchManager)) };
  const service = new LogicFunctionAccessService(aiAccess as never, permissions as never, tenantContext as never);
  const manager = { query: jest.fn(async () => [{ eligible: opts.eligible ?? true, switch_on: switchOn }]) };
  return { service, aiAccess, permissions, manager, tenantContext, switchManager };
}

describe('LogicFunctionAccessService: the existing AI gates, uniform 404 (owner-pending assumption)', () => {
  it.each([
    ['available', { available: true }],
    ['no model configured yet (managing a function needs no model)', { available: false, reason: AiUnavailableReason.NOT_CONFIGURED }],
    ['real provider on non-synthetic data (managing a function runs no model)', { available: false, reason: AiUnavailableReason.DEMO_DATA_ONLY }],
  ])('passes when %s, and returns the actor from the session', async (_label, state) => {
    const a = access(jest.fn(async () => state));
    await expect(a.service.assertAvailable(CTX)).resolves.toEqual({ organisationId: 'org-a', workspaceId: 'ws-a', userId: 'user-a' });
  });

  it.each([AiUnavailableReason.NOT_PERMITTED, AiUnavailableReason.NO_WORKSPACE, AiUnavailableReason.PLATFORM_DISABLED, AiUnavailableReason.ORGANISATION_DISABLED])(
    'refuses %s with the same 404',
    async (reason) => {
      const a = access(jest.fn(async () => ({ available: false, reason })));
      await expect(a.service.assertAvailable(CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    },
  );

  it('refuses without asking AI when inspecting, with no workspace or no organisation', async () => {
    for (const ctx of [{ ...CTX, inspectedBy: 'admin' }, { ...CTX, workspaceId: null }, { ...CTX, organisationId: null }, undefined]) {
      const a = access(jest.fn());
      await expect(a.service.assertAvailable(ctx as AuthContext)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      expect(a.aiAccess.evaluate).not.toHaveBeenCalled();
    }
  });

  it('an error while evaluating refuses (fail closed)', async () => {
    const a = access(jest.fn(async () => Promise.reject(new Error('db down'))));
    await expect(a.service.assertAvailable(CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    await expect(a.service.isAvailable(CTX)).resolves.toBe(false);
  });

  it('inside the transaction: ai.use is re-read from PostgreSQL and the eligibility predicate must hold', async () => {
    const ok = access(jest.fn(), {});
    await expect(ok.service.assertStillEligibleTx(ok.manager as never, CTX)).resolves.toBeUndefined();
    expect(ok.permissions.userHasPermissionTx).toHaveBeenCalledWith(ok.manager, CTX, PermissionFlag.AI_USE);
    const revoked = access(jest.fn(), { aiUse: false });
    await expect(revoked.service.assertStillEligibleTx(revoked.manager as never, CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    const notEligible = access(jest.fn(), { eligible: false });
    await expect(notEligible.service.assertStillEligibleTx(notEligible.manager as never, CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
  });

  describe('H80: the logic-functions admin switch (default OFF), asked last', () => {
    it.each([
      ['off', false],
      ['no row / NULL', null],
    ])('the switch %s refuses an otherwise eligible caller with the same 404', async (_label, value) => {
      const a = access(jest.fn(async () => ({ available: true })), { switchOn: value });
      await expect(a.service.assertAvailable(CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      await expect(a.service.isAvailable(CTX)).resolves.toBe(false);
    });

    it('an error reading the switch refuses (fail closed)', async () => {
      const a = access(jest.fn(async () => ({ available: true })), { switchError: true });
      await expect(a.service.assertAvailable(CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    });

    it("the switch is read for the SESSION's organisation, under its tenant context, read-only", async () => {
      const a = access(jest.fn(async () => ({ available: true })));
      await a.service.assertAvailable(CTX);
      expect(a.tenantContext.runInTenantContext).toHaveBeenCalledWith(expect.objectContaining({ organisationId: 'org-a' }), expect.any(Function), { readOnly: true });
      expect(a.switchManager.query).toHaveBeenCalledWith(expect.stringContaining('logic_functions_enabled'), ['org-a']);
    });

    it('a caller refused by an earlier gate learns nothing about the switch (it is never read)', async () => {
      const a = access(jest.fn(async () => ({ available: false, reason: AiUnavailableReason.NOT_PERMITTED })));
      await expect(a.service.assertAvailable(CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      expect(a.tenantContext.runInTenantContext).not.toHaveBeenCalled();
    });

    it('inside the transaction: the switch is re-read with the eligibility predicate, bound to the session organisation', async () => {
      const off = access(jest.fn(), { switchOn: false });
      await expect(off.service.assertStillEligibleTx(off.manager as never, CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      const on = access(jest.fn());
      await on.service.assertStillEligibleTx(on.manager as never, CTX);
      expect(on.manager.query).toHaveBeenCalledWith(expect.stringMatching(/core\.ai_actor_eligible\(\)[\s\S]*logic_functions_enabled[\s\S]*organisation_id = \$1/), ['org-a']);
      await expect(on.service.assertStillEligibleTx(on.manager as never, { ...CTX, organisationId: null })).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    });

    // Info-1 (review of f19c14dfe): a database error inside the transaction is the same uniform 404 as the guard and the
    // run gate, never a 500 that tells the caller something went wrong past the gate, and never an allow.
    it('ABUSE: a database error re-reading ai.use or the eligibility / switch row is the uniform 404 (fail closed)', async () => {
      const permissionError = access(jest.fn());
      permissionError.permissions.userHasPermissionTx.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'));
      await expect(permissionError.service.assertStillEligibleTx(permissionError.manager as never, CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      expect(permissionError.manager.query).not.toHaveBeenCalled();

      const queryError = access(jest.fn());
      queryError.manager.query.mockRejectedValueOnce(new Error('current transaction is aborted'));
      await expect(queryError.service.assertStillEligibleTx(queryError.manager as never, CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    });

    it('ABUSE: an empty or malformed eligibility row refuses', async () => {
      for (const rows of [[], [{ eligible: 'true', switch_on: true }], [{ eligible: true, switch_on: 1 }], [{ eligible: true }]]) {
        const a = access(jest.fn());
        a.manager.query.mockResolvedValueOnce(rows as never);
        await expect(a.service.assertStillEligibleTx(a.manager as never, CTX)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      }
    });
  });

  const guardFor = (svc: LogicFunctionAccessService, kind: unknown) => {
    const reflector = { getAllAndOverride: jest.fn(() => kind) };
    const guard = new LogicFunctionAccessGuard(
      reflector as never,
      new LogicFunctionReadAccessPolicy(svc),
      new LogicFunctionWriteAccessPolicy(svc),
      new LogicFunctionRunAccessPolicy(svc),
    );
    const context = { getHandler: () => null, getClass: () => null, switchToHttp: () => ({ getRequest: () => ({ authContext: CTX }) }) };
    return () => guard.canActivate(context as never);
  };

  it.each(['read', 'write', 'run'])('the guard (layer 1) applies the %s policy: the same check on request.authContext', async (kind) => {
    const refused = access(jest.fn(async () => ({ available: false, reason: AiUnavailableReason.NOT_PERMITTED })));
    await expect(guardFor(refused.service, kind)()).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    const ok = access(jest.fn(async () => ({ available: true })));
    await expect(guardFor(ok.service, kind)()).resolves.toBe(true);
  });

  it.each([undefined, 'admin', ''])('a handler that declares no (or an unknown) policy %p is refused (fail closed)', async (kind) => {
    const ok = access(jest.fn(async () => ({ available: true })));
    await expect(guardFor(ok.service, kind)()).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    expect(ok.aiAccess.evaluate).not.toHaveBeenCalled();
  });

  it('every handler of the controller declares a policy (reads read, writes write)', () => {
    const proto = LogicFunctionController.prototype as unknown as Record<string, unknown>;
    const kinds = Object.fromEntries(['list', 'get', 'create', 'update', 'remove'].map((h) => [h, Reflect.getMetadata(LOGIC_FUNCTION_POLICY_KEY, proto[h] as object)]));
    expect(kinds).toEqual({ list: 'read', get: 'read', create: 'write', update: 'write', remove: 'write' });
  });
});

describe('logic function DTOs: forbidNonWhitelisted (anti-mass-assignment)', () => {
  const pipe = new ValidationPipe({ ...GLOBAL_VALIDATION_PIPE_OPTIONS });
  const run = (metatype: ArgumentMetadata['metatype'], value: unknown, type: ArgumentMetadata['type'] = 'body') => pipe.transform(value, { type, metatype });
  const valid = { name: 'gross-pay', mode: 'code', source: 'return 1;' };

  it.each(['organisationId', 'workspaceId', 'ownerUserId', 'id', 'version', 'status', 'deletedAt', 'createdAt'])('a create body carrying %s is a 400', async (key) => {
    await expect(run(CreateLogicFunctionDto, { ...valid, [key]: 'x' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('an update body carrying organisationId or ownerUserId is a 400', async () => {
    await expect(run(UpdateLogicFunctionDto, { expectedVersion: 1, organisationId: 'org-b' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(run(UpdateLogicFunctionDto, { expectedVersion: 1, ownerUserId: 'user-b' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a delete body or list query with an extra key is a 400', async () => {
    await expect(run(DeleteLogicFunctionDto, { confirm: true, expectedVersion: 1, organisationId: 'x' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(run(ListLogicFunctionsQueryDto, { search: 'a', ownerUserId: 'x' }, 'query')).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each(['toolInputSchema', 'aiTool'])('the AI tool schema is derived by the server: a body carrying %s is a 400', async (key) => {
    await expect(run(CreateLogicFunctionDto, { ...valid, [key]: { parameters: [] } })).rejects.toBeInstanceOf(BadRequestException);
    await expect(run(UpdateLogicFunctionDto, { expectedVersion: 1, [key]: {} })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('the declared keys pass through unchanged (values are validated by the service)', async () => {
    await expect(run(CreateLogicFunctionDto, { ...valid, timeoutSeconds: 300 })).resolves.toMatchObject({ ...valid, timeoutSeconds: 300 });
  });
});
