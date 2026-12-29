import type { LogicFunctionRecord } from '../../contract/logic-function.contract';
import { LogicFunctionInvalidException } from '../../exceptions/logic-function.exceptions';
import { LogicFunctionNotAvailableException, LogicFunctionNotFoundException } from '../exceptions/execution.exceptions';
import { LogicFunctionTestRunService } from '../services/logic-function-test-run.service';

const ORG = '11111111-1111-4111-8111-111111111111';
const WS = '22222222-2222-4222-8222-222222222222';
const ME = '33333333-3333-4333-8333-333333333333';
const SESSION = '44444444-4444-4444-8444-444444444444';
const FN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const ctx = { organisationId: ORG, workspaceId: WS, userId: ME, sessionId: SESSION } as never;

function record(patch: Partial<LogicFunctionRecord> = {}): LogicFunctionRecord {
  return {
    id: FN, organisationId: ORG, workspaceId: WS, ownerUserId: ME, version: 2, name: 'gross-pay', description: '', timeoutSeconds: 60, mode: 'code',
    source: 'export const main = (params: { hours: number }) => params.hours;', guided: null,
    isTool: false, toolInputSchema: { type: 'object', properties: { hours: { type: 'number', description: '' } }, required: ['hours'], additionalProperties: false }, createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z', deletedAt: null, ...patch,
  };
}

function make(found: LogicFunctionRecord | null = record()) {
  const gate = { actor: { organisationId: ORG, workspaceId: WS, userId: ME, sessionId: SESSION, timezone: 'Europe/London' }, provider: 'available' };
  const runs = { gate: jest.fn(async () => gate), execute: jest.fn(async () => ({ ok: true, value: 8, text: '8', outputBytes: 1, durationMs: 1, provider: 'available' })) };
  const tenant = { runInTenantContext: jest.fn(async (_c: unknown, fn: (m: unknown) => Promise<unknown>, _o?: unknown) => fn({ manager: true })) };
  const repository = { findOwned: jest.fn(async () => found), listAiTools: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() };
  const service = new LogicFunctionTestRunService(runs as never, tenant as never, repository as never);
  return { service, runs, tenant, repository, gate };
}

describe('LogicFunctionTestRunService (the Test tab; the only place a manual trigger runs)', () => {
  it('a draft runs from the body after the gate, as tested / test, with no function id, and stores nothing', async () => {
    const { service, runs, repository, gate } = make();
    await service.testDraft(ctx, { mode: 'code', source: 'export const main = () => 1;', timeoutSeconds: 10, input: '{}' } as never);
    expect(runs.gate).toHaveBeenCalledWith({ organisationId: ORG, workspaceId: WS, userId: ME, sessionId: SESSION });
    expect(runs.execute).toHaveBeenCalledWith(gate, { mode: 'code', source: 'export const main = () => 1;', guided: null, timeoutSeconds: 10 }, { text: '{}' }, { action: 'tested', trigger: 'test', functionId: null, version: null }, undefined);
    for (const write of [repository.create, repository.update, repository.delete, repository.findOwned]) expect(write).not.toHaveBeenCalled();
  });

  it('a code-mode draft drops any guided spec it was sent', async () => {
    const { service, runs } = make();
    await service.testDraft(ctx, { mode: 'code', source: 'x', guided: { lookup: 'find_shifts', limit: 5 }, timeoutSeconds: 10, input: '' } as never);
    expect((runs.execute.mock.calls[0] as unknown[])[1]).toMatchObject({ guided: null });
  });

  it.each([
    ['a line break', 'River\nside'],
    ['a control character', 'River\u0007'],
    ['a line separator', 'River\u2028'],
    ['a lone surrogate', 'River\ud800'],
  ])('a guided draft whose name filter holds %s is a 400 INVALID_CHARACTERS (the saved-spec rule) and nothing runs', async (_label, nameFilter) => {
    const { service, runs } = make();
    const body = { mode: 'guided', guided: { lookup: 'find_shifts', dateFilter: 'today', nameFilter, limit: 5 }, timeoutSeconds: 10, input: '{}' } as never;
    const error = await service.testDraft(ctx, body).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LogicFunctionInvalidException);
    expect((error as LogicFunctionInvalidException).getStatus()).toBe(400);
    expect((error as LogicFunctionInvalidException).problems).toEqual([{ field: 'guided.nameFilter', code: 'INVALID_CHARACTERS', message: 'Remove line breaks and control characters.' }]);
    expect(runs.execute).not.toHaveBeenCalled();
  });

  it('a guided draft with a plain (or no) name filter runs', async () => {
    const { service, runs } = make();
    for (const nameFilter of ['Riverside', null, undefined]) {
      await service.testDraft(ctx, { mode: 'guided', guided: { lookup: 'find_shifts', dateFilter: 'today', nameFilter, limit: 5 }, timeoutSeconds: 10, input: '{}' } as never);
    }
    expect(runs.execute).toHaveBeenCalledTimes(3);
  });

  it("a saved test loads the caller's own function fresh, read-only, in the caller's tenant context, and runs the SAVED program", async () => {
    const { service, runs, tenant, repository, gate } = make();
    const signal = new AbortController().signal;
    await service.testSaved(ctx, FN, { input: '{"hours":8}' } as never, signal);
    expect(tenant.runInTenantContext.mock.calls[0]![0]).toMatchObject({ organisationId: ORG, workspaceId: WS, userId: ME });
    expect(tenant.runInTenantContext.mock.calls[0]![2]).toEqual({ readOnly: true });
    expect(repository.findOwned).toHaveBeenCalledWith({ manager: true }, { organisationId: ORG, workspaceId: WS, userId: ME }, FN);
    expect(runs.execute).toHaveBeenCalledWith(gate, expect.objectContaining({ mode: 'code', timeoutSeconds: 60 }), { text: '{"hours":8}' }, { action: 'tested', trigger: 'test', functionId: FN, version: 2 }, signal);
  });

  it.each<[string, LogicFunctionRecord | null]>([
    ['unknown or malformed id', null],
    ["another member's function", record({ ownerUserId: '99999999-9999-4999-8999-999999999999' })],
    ["another organisation's function", record({ organisationId: '77777777-7777-4777-8777-777777777777' })],
    ["another workspace's function", record({ workspaceId: '88888888-8888-4888-8888-888888888888' })],
    ['a deleted function', record({ deletedAt: '2026-12-25T01:00:00.000Z' })],
  ])('%s is the same 404 and never runs', async (_label, found) => {
    const { service, runs } = make(found);
    await expect(service.testSaved(ctx, 'not-a-uuid', { input: '' } as never)).rejects.toBeInstanceOf(LogicFunctionNotFoundException);
    expect(runs.execute).not.toHaveBeenCalled();
  });

  it('a revoked role or AI switch (gate refuses) stops before any load or run, on an already-open editor', async () => {
    const { service, runs, repository } = make();
    runs.gate.mockRejectedValueOnce(new LogicFunctionNotAvailableException());
    await expect(service.testSaved(ctx, FN, { input: '' } as never)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    expect(repository.findOwned).not.toHaveBeenCalled();
    expect(runs.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['an admin Inspect session', { ...(ctx as object), inspectedBy: '55555555-5555-4555-8555-555555555555' }],
    ['no workspace', { ...(ctx as object), workspaceId: undefined }],
    ['no session', { ...(ctx as object), sessionId: undefined }],
  ])('%s is refused before the gate', async (_label, c) => {
    const { service, runs } = make();
    await expect(service.testDraft(c as never, { mode: 'code', source: '', timeoutSeconds: 1, input: '' } as never)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    expect(runs.gate).not.toHaveBeenCalled();
  });
});
