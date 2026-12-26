import { EMPTY_LOGIC_FUNCTION_TOOL_INPUT_SCHEMA, LOGIC_FUNCTION_COMING_SOON_TRIGGERS, LogicFunctionCreateRequest, LogicFunctionRecord } from '../../contract/logic-function.contract';
import { LogicFunctionInvalidException } from '../../exceptions/logic-function.exceptions';
import type { ParseResult } from '../../runner/runner.contract';
import { LogicFunctionParse, validateCreate, validateUpdate } from '../../services/logic-function-validation';
import { LOGIC_FUNCTION_COMING_SOON_TRIGGER_KINDS } from '../services/logic-function-trigger-settings';

/**
 * "Coming soon" triggers (owner decision 2026-12-25 12:50), through the record's real validation: any `triggers` value is
 * refused on create and on update, and the saved definition carries no trigger settings at all.
 */
const SOURCE = 'export const main = async (params: { a: string }) => {\n  return { message: params.a };\n};';
const base = (over: Partial<LogicFunctionCreateRequest> = {}): LogicFunctionCreateRequest => ({ name: 'new-tool', mode: 'code', source: SOURCE, ...over });
const okParse: LogicFunctionParse = () =>
  ({ ok: true, program: { type: 'Program', paramName: 'params', parameters: [], readLookup: null, statements: [], result: { type: 'Null', pos: { line: 1, column: 1 } }, nodeCount: 1 } }) as unknown as ParseResult;
const vCreate = (input: LogicFunctionCreateRequest) => validateCreate(input, okParse);
const vUpdate = (stored: LogicFunctionRecord, input: Parameters<typeof validateUpdate>[1]) => validateUpdate(stored, input, okParse);

function problemsOf(fn: () => unknown): { problems: Array<{ field: string; code: string }> } {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(LogicFunctionInvalidException);
    return (e as LogicFunctionInvalidException).getResponse() as never;
  }
  throw new Error('expected a LogicFunctionInvalidException');
}

const stored = (): LogicFunctionRecord => ({
  id: '11111111-1111-4111-8111-111111111111',
  organisationId: 'org',
  workspaceId: 'ws',
  ownerUserId: 'owner',
  version: 3,
  name: 'new-tool',
  description: '',
  timeoutSeconds: 300,
  mode: 'code',
  source: SOURCE,
  guided: null,
  isTool: false,
  toolInputSchema: { ...EMPTY_LOGIC_FUNCTION_TOOL_INPUT_SCHEMA, properties: {}, required: [] },
  createdAt: '2026-12-25T00:00:00.000Z',
  updatedAt: '2026-12-25T00:00:00.000Z',
  deletedAt: null,
});

describe('logic-function-trigger: "Coming soon" triggers are refused and nothing is stored', () => {
  it.each([
    ['an HTTP route', { http: { enabled: true, method: 'POST', path: '/x', requireAuth: true } }],
    ['a Cron schedule', { cron: { enabled: true, expression: '0 9 * * *' } }],
    ['a Database event', { database: { enabled: true, object: 'Shifts', event: 'updated' } }],
    ['a Workflow action', { workflow: { enabled: true } }],
    ['all switched OFF', { http: { enabled: false }, cron: { enabled: false } }],
    ['null', null],
    ['an empty object', {}],
  ])('refuses %s with TRIGGER_COMING_SOON, on create and on update', (_label, triggers) => {
    expect(problemsOf(() => vCreate(base({ triggers }))).problems[0]).toMatchObject({ field: 'triggers', code: 'TRIGGER_COMING_SOON' });
    expect(problemsOf(() => vUpdate(stored(), { triggers })).problems[0]).toMatchObject({ field: 'triggers', code: 'TRIGGER_COMING_SOON' });
  });

  it('the definition has no trigger settings at all; the AI tool is off by default (fail closed)', () => {
    const def = vCreate(base());
    expect(Object.keys(def).sort()).toEqual(['description', 'guided', 'isTool', 'mode', 'name', 'source', 'timeoutSeconds', 'toolInputSchema']);
    expect(def.isTool).toBe(false);
    // The contract's Coming-soon list and the availability table name the same four triggers.
    expect([...LOGIC_FUNCTION_COMING_SOON_TRIGGER_KINDS].sort()).toEqual([...LOGIC_FUNCTION_COMING_SOON_TRIGGERS].sort());
  });
});
