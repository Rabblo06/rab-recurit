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

function access(evaluate: jest.Mock, opts: { aiUse?: boolean; eligible?: boolean } = {}) {
  const aiAccess = { evaluate };
  const permissions = { userHasPermissionTx: jest.fn(async () => opts.aiUse ?? true) };
  const service = new LogicFunctionAccessService(aiAccess as never, permissions as never);
  const manager = { query: jest.fn(async () => [{ eligible: opts.eligible ?? true }]) };
  return { service, aiAccess, permissions, manager };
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
