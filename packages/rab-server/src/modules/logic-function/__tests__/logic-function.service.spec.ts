import { QueryFailedError } from 'typeorm';

import { AuditAction } from '../../../engine/core-modules/audit/audit.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { AI_MAX_CUSTOM_TOOLS_PER_TURN } from '../../ai/tools/ai-tool.constants';
import { LOGIC_FUNCTION_LIMITS, LogicFunctionActor, LogicFunctionRecord } from '../contract/logic-function.contract';
import { LogicFunctionErrorCode } from '../constants/logic-function.constants';
import {
  LogicFunctionInvalidException,
  LogicFunctionLimitReachedException,
  LogicFunctionNameTakenException,
  LogicFunctionNotAvailableException,
  LogicFunctionNotFoundException,
  LogicFunctionToolLimitException,
  LogicFunctionVersionConflictException,
} from '../exceptions/logic-function.exceptions';
import { LogicFunctionService } from '../services/logic-function.service';

/**
 * LogicFunctionService (layer 2) with every collaborator mocked: the AI gates (LogicFunctionAccessService), the tenant
 * transaction, the repository and the audit service. The repository's own scoping (organisation + workspace + owner in
 * every statement) is pinned in logic-function.repository.spec.ts; RLS in the integration spec.
 * Abuse cases (CLAUDE.md "Testing floor", architecture §1.2): another member, another workspace, another organisation, a
 * restricted role, a non-owner update / delete, a stale version, a bad timeout, a body naming another organisation.
 */
const OWNER: AuthContext = { organisationId: 'org-a', workspaceId: 'ws-a', userId: 'user-a', role: '', sessionId: 'sid-a' };
const ACTOR: LogicFunctionActor = { organisationId: 'org-a', workspaceId: 'ws-a', userId: 'user-a' };
const ID = '22222222-2222-4222-8222-222222222222';
const SOURCE = 'export const main = async () => ({ ok: true });';

const record = (over: Partial<LogicFunctionRecord> = {}): LogicFunctionRecord => ({
  id: ID,
  organisationId: 'org-a',
  workspaceId: 'ws-a',
  ownerUserId: 'user-a',
  version: 2,
  name: 'gross-pay',
  description: 'Hours times rate',
  timeoutSeconds: 300,
  mode: 'code',
  source: SOURCE,
  guided: null,
  isTool: false,
  toolInputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  createdAt: '2026-12-25T00:00:00.000Z',
  updatedAt: '2026-12-25T00:00:00.000Z',
  deletedAt: null,
  ...over,
});

function setup() {
  const manager = { query: jest.fn() };
  const tenantContext = { runInTenantContext: jest.fn((_ctx: AuthContext, fn: (m: unknown) => unknown) => fn(manager)) };
  // One mock stands for both the read and the write policy (today both apply the same gates; policies spec pins that).
  const access = {
    assert: jest.fn(async (ctx: AuthContext) => ({ organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, userId: ctx.userId })),
    assertTx: jest.fn(async () => undefined),
  };
  const runner = {
    parse: jest.fn(() => ({ ok: true, program: { type: 'Program', paramName: null, parameters: [], readLookup: null, statements: [], result: {}, nodeCount: 1 } })),
  };
  const repository = {
    listOwnedTx: jest.fn(async () => [record()]),
    findOwnedTx: jest.fn(async () => record() as LogicFunctionRecord | null),
    lockAndCountLiveTx: jest.fn(async () => 0),
    insertTx: jest.fn(async () => record({ version: 1 })),
    updateTx: jest.fn(async () => record({ version: 3 }) as LogicFunctionRecord | null),
    softDeleteTx: jest.fn(async () => ({ version: 3 }) as { version: number } | null),
  };
  const audit = { record: jest.fn(async () => undefined) };
  const service = new LogicFunctionService(tenantContext as never, access as never, access as never, repository as never, audit as never, runner as never);
  return { service, manager, tenantContext, access, repository, audit, runner };
}

const writesNothing = (s: ReturnType<typeof setup>) => {
  expect(s.repository.insertTx).not.toHaveBeenCalled();
  expect(s.repository.updateTx).not.toHaveBeenCalled();
  expect(s.repository.softDeleteTx).not.toHaveBeenCalled();
  expect(s.audit.record).not.toHaveBeenCalled();
};

describe('LogicFunctionService: the AI gates refuse before anything is read or written (restricted role, no workspace)', () => {
  it.each(['list', 'get', 'create', 'update', 'remove'] as const)('%s: a refused gate is the uniform 404 and touches nothing', async (op) => {
    const s = setup();
    s.access.assert.mockRejectedValue(new LogicFunctionNotAvailableException());
    const calls = {
      list: () => s.service.list(OWNER),
      get: () => s.service.get(OWNER, ID),
      create: () => s.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE }),
      update: () => s.service.update(OWNER, ID, { expectedVersion: 2, description: 'x' }),
      remove: () => s.service.remove(OWNER, ID, { confirm: true, expectedVersion: 2 }),
    };
    await expect(calls[op]()).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    expect(s.tenantContext.runInTenantContext).not.toHaveBeenCalled();
    writesNothing(s);
  });

  it('a role revoked after the request started: the in-transaction re-check refuses, nothing is written', async () => {
    const s = setup();
    s.access.assertTx.mockRejectedValue(new LogicFunctionNotAvailableException());
    await expect(s.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE })).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    await expect(s.service.get(OWNER, ID)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    writesNothing(s);
  });
});

describe('LogicFunctionService: private per owner — another member, workspace or organisation gets 404', () => {
  const others: Array<[string, AuthContext]> = [
    ['another member of the same workspace', { ...OWNER, userId: 'user-b', sessionId: 'sid-b' }],
    ['the same user in another workspace', { ...OWNER, workspaceId: 'ws-b' }],
    ['a user of another organisation', { organisationId: 'org-b', workspaceId: 'ws-x', userId: 'user-x', role: '', sessionId: 'sid-x' }],
  ];

  it.each(others)('%s: get is 404 and the repository is asked for the CALLER, never the owner', async (_label, ctx) => {
    const s = setup();
    s.repository.findOwnedTx.mockResolvedValue(null); // what RLS + the owner predicate return for a non-owner
    await expect(s.service.get(ctx, ID)).rejects.toBeInstanceOf(LogicFunctionNotFoundException);
    expect(s.repository.findOwnedTx).toHaveBeenCalledWith(s.manager, { organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, userId: ctx.userId }, ID);
  });

  it.each(others)('%s: update is 404, nothing written, no audit row', async (_label, ctx) => {
    const s = setup();
    s.repository.findOwnedTx.mockResolvedValue(null);
    await expect(s.service.update(ctx, ID, { expectedVersion: 2, description: 'mine now' })).rejects.toBeInstanceOf(LogicFunctionNotFoundException);
    writesNothing(s);
  });

  it.each(others)('%s: delete is 404, nothing written, no audit row', async (_label, ctx) => {
    const s = setup();
    s.repository.findOwnedTx.mockResolvedValue(null);
    await expect(s.service.remove(ctx, ID, { confirm: true, expectedVersion: 2 })).rejects.toBeInstanceOf(LogicFunctionNotFoundException);
    writesNothing(s);
  });

  it('list and its count include only what the repository returns for the caller (no one else’s function can reach a count)', async () => {
    const s = setup();
    s.repository.listOwnedTx.mockResolvedValue([record(), record({ id: '33333333-3333-4333-8333-333333333333', name: 'net-pay', description: 'Other' })]);
    const view = await s.service.list(OWNER, 'gross');
    expect(view.total).toBe(1);
    expect(view.items.map((i) => i.name)).toEqual(['gross-pay']);
    expect(s.repository.listOwnedTx).toHaveBeenCalledWith(s.manager, ACTOR);
    expect(view.items[0]).not.toHaveProperty('source');
  });

  it('reads run in a READ ONLY tenant transaction bound to the caller', async () => {
    const s = setup();
    await s.service.get(OWNER, ID);
    expect(s.tenantContext.runInTenantContext).toHaveBeenCalledWith(OWNER, expect.any(Function), { readOnly: true });
  });

  it('the view never exposes organisation, workspace or owner ids', async () => {
    const s = setup();
    const view = await s.service.get(OWNER, ID);
    expect(view).not.toHaveProperty('organisationId');
    expect(view).not.toHaveProperty('workspaceId');
    expect(view).not.toHaveProperty('ownerUserId');
  });
});

describe('LogicFunctionService: create', () => {
  it('writes the caller as owner (from the session) and one audit row with metadata only', async () => {
    const s = setup();
    const view = await s.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE, description: 'Hours times rate' });
    expect(view.version).toBe(1);
    expect(s.repository.insertTx).toHaveBeenCalledWith(s.manager, ACTOR, expect.objectContaining({ name: 'gross-pay', timeoutSeconds: 300 }));
    expect(s.audit.record).toHaveBeenCalledTimes(1);
    const [, ctx, action, opts] = s.audit.record.mock.calls[0] as unknown as [unknown, AuthContext, string, { entityType: string; entityId: string; metadata: Record<string, unknown> }];
    expect(ctx).toBe(OWNER);
    expect(action).toBe(AuditAction.LOGIC_FUNCTION_CREATED);
    expect(opts).toEqual({ entityType: 'logic_function', entityId: ID, metadata: { functionId: ID, workspaceId: 'ws-a', version: 1, outcome: 'success' } });
    const serialised = JSON.stringify(opts);
    expect(serialised).not.toContain(SOURCE);
    expect(serialised).not.toContain('gross-pay');
    expect(serialised).not.toContain('Hours times rate');
  });

  it.each([0, 901, 1.5])('timeout %p: 400 TIMEOUT_INVALID before any transaction', async (timeoutSeconds) => {
    const s = setup();
    const error = await s.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE, timeoutSeconds }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LogicFunctionInvalidException);
    expect(((error as LogicFunctionInvalidException).getResponse() as { code: string }).code).toBe(LogicFunctionErrorCode.TIMEOUT_INVALID);
    expect(s.tenantContext.runInTenantContext).not.toHaveBeenCalled();
    writesNothing(s);
  });

  it('the per-owner limit is a clean 409', async () => {
    const s = setup();
    s.repository.lockAndCountLiveTx.mockResolvedValue(50);
    await expect(s.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE })).rejects.toBeInstanceOf(LogicFunctionLimitReachedException);
    writesNothing(s);
  });

  it('a duplicate name (the partial unique index) is 409 NAME_TAKEN; an RLS refusal (42501) is the uniform 404', async () => {
    const dup = setup();
    dup.repository.insertTx.mockRejectedValue(Object.assign(new QueryFailedError('INSERT', [], new Error('dup')), { driverError: { code: '23505', constraint: 'logic_function_owner_name_key' } }));
    await expect(dup.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE })).rejects.toBeInstanceOf(LogicFunctionNameTakenException);
    const rls = setup();
    rls.repository.insertTx.mockRejectedValue(Object.assign(new QueryFailedError('INSERT', [], new Error('new row violates row-level security policy for table "logic_function"')), { driverError: { code: '42501' } }));
    await expect(rls.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE })).rejects.toBeInstanceOf(LogicFunctionNotFoundException);
  });

  it('a 42501 on ANOTHER table (e.g. the audit insert) is not disguised as Not found', async () => {
    const s = setup();
    s.repository.insertTx.mockRejectedValue(Object.assign(new QueryFailedError('INSERT', [], new Error('new row violates row-level security policy for table "audit_log"')), { driverError: { code: '42501' } }));
    await expect(s.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE })).rejects.toBeInstanceOf(QueryFailedError);
  });

  it('an unrelated database error is not disguised', async () => {
    const s = setup();
    s.repository.insertTx.mockRejectedValue(Object.assign(new QueryFailedError('INSERT', [], new Error('x')), { driverError: { code: '23505', constraint: 'other' } }));
    await expect(s.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE })).rejects.toBeInstanceOf(QueryFailedError);
  });
});

describe('LogicFunctionService: at most 20 functions with AI tool on per owner (one chat turn offers 20), 50 in all', () => {
  const tools = (n: number, over: Partial<LogicFunctionRecord> = {}) => Array.from({ length: n }, (_, i) => record({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, isTool: true, ...over }));
  const toolLimit = async (p: Promise<unknown>) => {
    const error = await p.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LogicFunctionToolLimitException);
    expect((error as LogicFunctionToolLimitException).getStatus()).toBe(409);
    expect((error as LogicFunctionToolLimitException).getResponse()).toMatchObject({ code: 'LOGIC_FUNCTION_TOOL_LIMIT', message: 'You can have AI tool turned on for at most 20 functions. Turn it off for another function first.' });
  };

  it('the tool cap is the per-turn custom tool cap; the total cap stays 50', () => {
    expect(LOGIC_FUNCTION_LIMITS.maxToolsPerOwner).toBe(AI_MAX_CUSTOM_TOOLS_PER_TURN);
    expect(LOGIC_FUNCTION_LIMITS.maxPerOwner).toBe(50);
  });

  it('create: a 21st function with AI tool on is 409 LOGIC_FUNCTION_TOOL_LIMIT, counted in the save transaction under the owner lock, nothing written', async () => {
    const s = setup();
    s.repository.lockAndCountLiveTx.mockResolvedValue(30);
    s.repository.listOwnedTx.mockResolvedValue([...tools(20), ...tools(10, { isTool: false })]);
    await toolLimit(s.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE, isTool: true }));
    expect(s.repository.listOwnedTx).toHaveBeenCalledWith(s.manager, ACTOR);
    expect(s.repository.lockAndCountLiveTx.mock.invocationCallOrder[0]).toBeLessThan(s.repository.listOwnedTx.mock.invocationCallOrder[0]!);
    writesNothing(s);
  });

  it('create: the 20th tool, or any function with AI tool off, is still saved', async () => {
    const s = setup();
    s.repository.listOwnedTx.mockResolvedValue(tools(19));
    await s.service.create(OWNER, { name: 'gross-pay', mode: 'code', source: SOURCE, isTool: true });
    s.repository.listOwnedTx.mockResolvedValue(tools(20));
    await s.service.create(OWNER, { name: 'net-pay', mode: 'code', source: SOURCE, isTool: false });
    expect(s.repository.insertTx).toHaveBeenCalledTimes(2);
  });

  it('update: turning AI tool on for a 21st function is 409 LOGIC_FUNCTION_TOOL_LIMIT, the owner lock taken before the row, nothing written', async () => {
    const s = setup();
    s.repository.listOwnedTx.mockResolvedValue(tools(20));
    await toolLimit(s.service.update(OWNER, ID, { expectedVersion: 2, isTool: true }));
    expect(s.repository.lockAndCountLiveTx).toHaveBeenCalledWith(s.manager, ACTOR);
    expect(s.repository.lockAndCountLiveTx.mock.invocationCallOrder[0]).toBeLessThan(s.repository.findOwnedTx.mock.invocationCallOrder[0]!);
    writesNothing(s);
  });

  it('update: turning it on for the 20th is saved; a function that already has it on is not counted again', async () => {
    const s = setup();
    s.repository.listOwnedTx.mockResolvedValue(tools(19));
    await s.service.update(OWNER, ID, { expectedVersion: 2, isTool: true });
    expect(s.repository.updateTx).toHaveBeenCalledTimes(1);
    const on = setup();
    on.repository.findOwnedTx.mockResolvedValue(record({ isTool: true }));
    on.repository.listOwnedTx.mockResolvedValue(tools(20));
    await on.service.update(OWNER, ID, { expectedVersion: 2, isTool: true, description: 'Changed' });
    expect(on.repository.updateTx).toHaveBeenCalledTimes(1);
    expect(on.repository.listOwnedTx).not.toHaveBeenCalled();
  });

  it('update: turning AI tool off never needs a slot', async () => {
    const s = setup();
    s.repository.findOwnedTx.mockResolvedValue(record({ isTool: true }));
    s.repository.listOwnedTx.mockResolvedValue(tools(20));
    await s.service.update(OWNER, ID, { expectedVersion: 2, isTool: false });
    expect(s.repository.updateTx).toHaveBeenCalledTimes(1);
    expect(s.repository.lockAndCountLiveTx).not.toHaveBeenCalled();
  });
});

describe('LogicFunctionService: update bumps the version, optimistically', () => {
  it('applies the patch at the expected version and audits the changed field NAMES', async () => {
    const s = setup();
    const view = await s.service.update(OWNER, ID, { expectedVersion: 2, timeoutSeconds: 60 });
    expect(view.version).toBe(3);
    expect(s.repository.findOwnedTx).toHaveBeenCalledWith(s.manager, ACTOR, ID, true);
    expect(s.repository.updateTx).toHaveBeenCalledWith(s.manager, ACTOR, ID, 2, expect.objectContaining({ timeoutSeconds: 60 }));
    expect(s.audit.record).toHaveBeenCalledWith(s.manager, OWNER, AuditAction.LOGIC_FUNCTION_UPDATED, {
      entityType: 'logic_function',
      entityId: ID,
      metadata: { functionId: ID, workspaceId: 'ws-a', version: 3, outcome: 'success', changed: ['timeoutSeconds'] },
    });
  });

  it('a stale expectedVersion is 409 and writes nothing', async () => {
    const s = setup();
    await expect(s.service.update(OWNER, ID, { expectedVersion: 1, description: 'x' })).rejects.toBeInstanceOf(LogicFunctionVersionConflictException);
    writesNothing(s);
  });

  it('a concurrent save between the read and the write (UPDATE matched nothing) is 409, no audit row', async () => {
    const s = setup();
    s.repository.updateTx.mockResolvedValue(null);
    await expect(s.service.update(OWNER, ID, { expectedVersion: 2, description: 'x' })).rejects.toBeInstanceOf(LogicFunctionVersionConflictException);
    expect(s.audit.record).not.toHaveBeenCalled();
  });

  it.each([undefined, 0, 1.5, '2', null])('expectedVersion %p is a 400, before any transaction', async (expectedVersion) => {
    const s = setup();
    await expect(s.service.update(OWNER, ID, { expectedVersion: expectedVersion as never, description: 'x' })).rejects.toBeInstanceOf(LogicFunctionInvalidException);
    expect(s.tenantContext.runInTenantContext).not.toHaveBeenCalled();
  });

  it('a timeout of 901 on update is 400 and writes nothing', async () => {
    const s = setup();
    await expect(s.service.update(OWNER, ID, { expectedVersion: 2, timeoutSeconds: 901 })).rejects.toBeInstanceOf(LogicFunctionInvalidException);
    writesNothing(s);
  });

  it('an update that changes nothing writes nothing and keeps the version', async () => {
    const s = setup();
    const view = await s.service.update(OWNER, ID, { expectedVersion: 2, name: 'gross-pay' });
    expect(view.version).toBe(2);
    writesNothing(s);
  });
});

describe('LogicFunctionService: confirmed delete', () => {
  it('soft-deletes at the expected version and audits it', async () => {
    const s = setup();
    await expect(s.service.remove(OWNER, ID, { confirm: true, expectedVersion: 2 })).resolves.toEqual({ deleted: true });
    expect(s.repository.softDeleteTx).toHaveBeenCalledWith(s.manager, ACTOR, ID, 2);
    expect(s.audit.record).toHaveBeenCalledWith(s.manager, OWNER, AuditAction.LOGIC_FUNCTION_DELETED, {
      entityType: 'logic_function',
      entityId: ID,
      metadata: { functionId: ID, workspaceId: 'ws-a', version: 3, outcome: 'success' },
    });
  });

  it.each([{ confirm: false, expectedVersion: 2 }, { expectedVersion: 2 }, { confirm: 'true', expectedVersion: 2 }, { confirm: true }])(
    'without an explicit confirmation and version (%p) nothing is deleted',
    async (body) => {
      const s = setup();
      await expect(s.service.remove(OWNER, ID, body as never)).rejects.toBeInstanceOf(LogicFunctionInvalidException);
      writesNothing(s);
    },
  );

  it('a stale version is 409', async () => {
    const s = setup();
    await expect(s.service.remove(OWNER, ID, { confirm: true, expectedVersion: 9 })).rejects.toBeInstanceOf(LogicFunctionVersionConflictException);
    writesNothing(s);
  });
});
