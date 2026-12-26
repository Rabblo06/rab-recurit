import { LogicFunctionActor } from '../contract/logic-function.contract';
import { LogicFunctionRow } from '../entities/logic-function.row';
import { LogicFunctionContextMismatchError, LogicFunctionRepository } from '../services/logic-function.repository';

/**
 * Layer 3: every statement names organisation, workspace AND owner from the actor (never from a request), excludes
 * deleted rows and binds every value as a parameter. The port methods (be-exec) refuse a manager bound to anyone else.
 */
const SCHEMA = { type: 'object' as const, properties: { hours: { type: 'number' as const, description: 'Input for hours.' } }, required: ['hours'], additionalProperties: false as const };
const ACTOR: LogicFunctionActor = { organisationId: 'org-a', workspaceId: 'ws-a', userId: 'user-a' };
const ID = '44444444-4444-4444-8444-444444444444';

const row = (over: Partial<LogicFunctionRow> = {}): LogicFunctionRow => ({
  id: ID,
  organisation_id: 'org-a',
  workspace_id: 'ws-a',
  owner_user_id: 'user-a',
  version: '2',
  name: 'gross-pay',
  description: '',
  timeout_seconds: '300',
  mode: 'code',
  source: 'return 1;',
  guided: null,
  is_tool: true,
  tool_input_schema: JSON.stringify(SCHEMA),
  created_at: new Date('2026-12-25T00:00:00Z'),
  updated_at: '2026-12-25T01:00:00Z',
  deleted_at: null,
  ...over,
});

const bound = (over: Partial<{ org: string | null; ws: string | null; uid: string | null }> = {}) => [{ org: 'org-a', ws: 'ws-a', uid: 'user-a', ...over }];

describe('LogicFunctionRepository', () => {
  const repo = new LogicFunctionRepository();

  it('a malformed id answers null without a query (→ 404, never a 500)', async () => {
    const m = { query: jest.fn() };
    for (const id of ['not-a-uuid', '', "' OR 1=1 --", 42 as never]) expect(await repo.findOwnedTx(m as never, ACTOR, id)).toBeNull();
    expect(m.query).not.toHaveBeenCalled();
  });

  it('find: scoped to organisation + workspace + owner + live rows, values as parameters; maps the row', async () => {
    const m = { query: jest.fn(async () => [row()]) };
    const record = await repo.findOwnedTx(m as never, ACTOR, ID);
    const [sql, params] = m.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toMatch(/organisation_id = \$2 AND workspace_id = \$3 AND owner_user_id = \$4 AND deleted_at IS NULL/);
    expect(sql).not.toMatch(/FOR UPDATE/);
    expect(params).toEqual([ID, 'org-a', 'ws-a', 'user-a']);
    expect(record).toMatchObject({ version: 2, timeoutSeconds: 300, isTool: true, toolInputSchema: SCHEMA, createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T01:00:00.000Z' });
    await repo.findOwnedTx(m as never, ACTOR, ID, true);
    expect((m.query.mock.calls[1] as unknown as [string])[0]).toMatch(/FOR UPDATE/);
  });

  it('list: owner-scoped and never selects the source', async () => {
    const m = { query: jest.fn(async () => [row({ source: '' })]) };
    await repo.listOwnedTx(m as never, ACTOR);
    const [sql, params] = m.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toMatch(/'' AS source/);
    expect(sql).toMatch(/owner_user_id = \$3 AND deleted_at IS NULL/);
    expect(params).toEqual(['org-a', 'ws-a', 'user-a', 50]);
  });

  it('insert: identity columns come from the actor; JSON as parameters', async () => {
    const m = { query: jest.fn(async () => [row()]) };
    await repo.insertTx(m as never, ACTOR, {
      name: 'gross-pay',
      description: '',
      timeoutSeconds: 300,
      mode: 'code',
      source: 'return 1;',
      guided: null,
      isTool: true,
      toolInputSchema: SCHEMA,
    });
    const [sql, params] = m.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).not.toMatch(/\bversion\b.*VALUES/s);
    expect(params.slice(0, 3)).toEqual(['org-a', 'ws-a', 'user-a']);
    expect(params[8]).toBeNull();
    expect(params[9]).toBe(true);
    expect(JSON.parse(params[10] as string)).toEqual(SCHEMA);
    expect(sql).not.toMatch(/triggers/);
  });

  it('update and soft delete: owner-scoped, at the expected version, live rows only; bump the version', async () => {
    // TypeORM's Postgres runner resolves UPDATE … RETURNING to [rows, rowCount]: a stale save matches nothing.
    const m = { query: jest.fn(async () => [[], 0]) };
    const def = { name: 'a1', description: '', timeoutSeconds: 1, mode: 'code' as const, source: 'x', guided: null, isTool: false, toolInputSchema: SCHEMA };
    expect(await repo.updateTx(m as never, ACTOR, ID, 2, def)).toBeNull();
    expect(await repo.softDeleteTx(m as never, ACTOR, ID, 2)).toBeNull();
    for (const call of m.query.mock.calls as unknown as Array<[string, unknown[]]>) {
      expect(call[0]).toMatch(/owner_user_id = \$4 AND version = \$5 AND deleted_at IS NULL/);
      expect(call[0]).toMatch(/version = version \+ 1/);
      expect(call[1].slice(0, 5)).toEqual([ID, 'org-a', 'ws-a', 'user-a', 2]);
    }
    expect((m.query.mock.calls[1] as unknown as [string])[0]).toMatch(/deleted_at = now\(\), is_tool = false/);
  });

  it('update and soft delete read the matched row out of the [rows, rowCount] tuple, and refuse any other shape', async () => {
    const def = { name: 'a1', description: '', timeoutSeconds: 1, mode: 'code' as const, source: 'x', guided: null, isTool: false, toolInputSchema: SCHEMA };
    const updated = await repo.updateTx({ query: jest.fn(async () => [[row({ version: 3 })], 1]) } as never, ACTOR, ID, 2, def);
    expect(updated).toMatchObject({ id: row().id, version: 3 });
    const deleted = await repo.softDeleteTx({ query: jest.fn(async () => [[{ version: 3 }], 1]) } as never, ACTOR, ID, 2);
    expect(deleted).toEqual({ version: 3 });
    expect(Number.isInteger(deleted!.version)).toBe(true);
    // A bare rows array is not what the driver returns for UPDATE: fail closed instead of reading the array as the row.
    await expect(repo.updateTx({ query: jest.fn(async () => [row()]) } as never, ACTOR, ID, 2, def)).rejects.toThrow(/unexpected UPDATE/);
    await expect(repo.softDeleteTx({ query: jest.fn(async () => [{ version: 3 }]) } as never, ACTOR, ID, 2)).rejects.toThrow(/unexpected UPDATE/);
  });

  it('port (be-exec): refuses a manager bound to another user, workspace or organisation, or to nothing', async () => {
    for (const ctx of [bound({ uid: 'user-b' }), bound({ ws: 'ws-b' }), bound({ org: 'org-b' }), bound({ org: null, ws: null, uid: null }), []]) {
      const m = { query: jest.fn(async () => ctx) };
      await expect(repo.findOwned(m as never, ACTOR, ID)).rejects.toBeInstanceOf(LogicFunctionContextMismatchError);
      await expect(repo.listAiTools(m as never, ACTOR)).rejects.toBeInstanceOf(LogicFunctionContextMismatchError);
    }
  });

  it('port (be-exec): listAiTools returns only the owner’s live AI-tool functions, and only while the owner is still eligible', async () => {
    const m = { query: jest.fn().mockResolvedValueOnce(bound()).mockResolvedValueOnce([row()]) };
    const list = await repo.listAiTools(m as never, ACTOR);
    expect(list).toHaveLength(1);
    const [sql, params] = m.query.mock.calls[1] as unknown as [string, unknown[]];
    expect(sql).toMatch(/owner_user_id = \$3 AND deleted_at IS NULL AND is_tool\s+AND core\.ai_actor_eligible\(\)/);
    // H80 (layer 3): the organisation's logic-functions admin switch, bound to the actor's organisation ($1).
    expect(sql).toMatch(/AND EXISTS \(SELECT 1 FROM core\.organisation_ai_setting s WHERE s\.organisation_id = \$1 AND s\.logic_functions_enabled\)/);
    expect(params).toEqual(['org-a', 'ws-a', 'user-a', 50]);
  });

  it('port (be-exec): findOwned is owner-scoped AND requires the owner’s current AI eligibility (a removed owner’s function stops running)', async () => {
    const m = { query: jest.fn().mockResolvedValueOnce(bound()).mockResolvedValueOnce([]) };
    expect(await repo.findOwned(m as never, ACTOR, ID)).toBeNull();
    const [sql, params] = m.query.mock.calls[1] as unknown as [string, unknown[]];
    expect(sql).toMatch(/owner_user_id = \$4 AND deleted_at IS NULL\s+AND core\.ai_actor_eligible\(\)/);
    // H80 (layer 3): with the switch off no saved function loads, so none can run ($2 = the actor's organisation).
    expect(sql).toMatch(/AND EXISTS \(SELECT 1 FROM core\.organisation_ai_setting s WHERE s\.organisation_id = \$2 AND s\.logic_functions_enabled\)/);
    expect(params).toEqual([ID, 'org-a', 'ws-a', 'user-a']);
    const bad = { query: jest.fn().mockResolvedValueOnce(bound()) };
    expect(await repo.findOwned(bad as never, ACTOR, 'not-a-uuid')).toBeNull();
    expect(bad.query).toHaveBeenCalledTimes(1);
  });
});
