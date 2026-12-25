import { EMPTY_LOGIC_FUNCTION_TOOL_INPUT_SCHEMA, LOGIC_FUNCTION_LIMITS, LogicFunctionCreateRequest, LogicFunctionRecord } from '../contract/logic-function.contract';
import { LogicFunctionErrorCode } from '../constants/logic-function.constants';
import { LogicFunctionInvalidException } from '../exceptions/logic-function.exceptions';
import { parse as runnerParse } from '../runner/runner';
import type { ParameterSpec, ParseResult } from '../runner/runner.contract';
import { LogicFunctionParse, normaliseSearch, validateCreate, validateUpdate } from '../services/logic-function-validation';

const SOURCE = 'export const main = async (params: { a: string }) => {\n  return { message: params.a };\n};';
const base = (over: Partial<LogicFunctionCreateRequest> = {}): LogicFunctionCreateRequest => ({ name: 'new-tool', mode: 'code', source: SOURCE, ...over });

/** A parse stub: these cases test be-core's validation, not the runner's grammar (the runner block below uses the real one). */
const program = (parameters: ParameterSpec[] = []): ParseResult =>
  ({ ok: true, program: { type: 'Program', paramName: 'params', parameters, readLookup: null, statements: [], result: { type: 'Null', pos: { line: 1, column: 1 } }, nodeCount: 1 } }) as unknown as ParseResult;
const okParse: LogicFunctionParse = () => program();
const vCreate = (input: LogicFunctionCreateRequest, parse: LogicFunctionParse = okParse) => validateCreate(input, parse);
const vUpdate = (stored: LogicFunctionRecord, input: Parameters<typeof validateUpdate>[1], parse: LogicFunctionParse = okParse) => validateUpdate(stored, input, parse);
const realParse: LogicFunctionParse = (source) => runnerParse(source, { maxSourceBytes: LOGIC_FUNCTION_LIMITS.sourceMaxBytes });

function problemsOf(fn: () => unknown): { code: string; problems: Array<{ field: string; code: string; message: string; line?: number; column?: number }> } {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(LogicFunctionInvalidException);
    return (e as LogicFunctionInvalidException).getResponse() as never;
  }
  throw new Error('expected a LogicFunctionInvalidException');
}

const emptySchema = () => ({ ...EMPTY_LOGIC_FUNCTION_TOOL_INPUT_SCHEMA, properties: {}, required: [] });
const stored = (over: Partial<LogicFunctionRecord> = {}): LogicFunctionRecord => ({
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
  toolInputSchema: emptySchema(),
  createdAt: '2026-12-25T00:00:00.000Z',
  updatedAt: '2026-12-25T00:00:00.000Z',
  deletedAt: null,
  ...over,
});

describe('logic function validation: timeout (integer 1..900, server side)', () => {
  it('defaults to 300 seconds', () => {
    expect(vCreate(base()).timeoutSeconds).toBe(300);
  });

  it.each([1, 900, 300])('accepts %p', (t) => {
    expect(vCreate(base({ timeoutSeconds: t })).timeoutSeconds).toBe(t);
  });

  it.each([0, 901, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, '300', null, true])('refuses %p with the specific TIMEOUT_INVALID error', (t) => {
    const body = problemsOf(() => vCreate(base({ timeoutSeconds: t as never })));
    expect(body.code).toBe(LogicFunctionErrorCode.TIMEOUT_INVALID);
    expect(body.problems).toEqual([{ field: 'timeoutSeconds', code: 'TIMEOUT_OUT_OF_RANGE', message: expect.stringContaining('between 1 and 900') }]);
  });

  it('refuses a bad timeout on update too, without touching anything else', () => {
    const body = problemsOf(() => vUpdate(stored(), { timeoutSeconds: 0 }));
    expect(body.code).toBe(LogicFunctionErrorCode.TIMEOUT_INVALID);
  });

  it('a timeout problem together with another problem is the general INVALID code, listing both', () => {
    const body = problemsOf(() => vCreate(base({ timeoutSeconds: 901, name: 'Bad Name' })));
    expect(body.code).toBe(LogicFunctionErrorCode.INVALID);
    expect(body.problems.map((p) => p.field).sort()).toEqual(['name', 'timeoutSeconds']);
  });
});

describe('logic function validation: name, description, source', () => {
  it.each(['a', 'Bad', '1abc', 'has space', 'x'.repeat(49), 'under_score', '', 'new-tool\n'])('refuses the name %p', (name) => {
    expect(problemsOf(() => vCreate(base({ name }))).problems[0]!.field).toBe('name');
  });

  it('accepts a slug name and never trims or rewrites it', () => {
    expect(vCreate(base({ name: 'new-tool-2' })).name).toBe('new-tool-2');
  });

  it('refuses a description over 300 characters or with a line break', () => {
    expect(problemsOf(() => vCreate(base({ description: 'x'.repeat(301) }))).problems[0]!.code).toBe('TOO_LONG');
    expect(problemsOf(() => vCreate(base({ description: 'a\nb' }))).problems[0]!.code).toBe('INVALID_CHARACTERS');
  });

  it('bounds the source in UTF-8 BYTES, not characters', () => {
    const fits = 'a'.repeat(LOGIC_FUNCTION_LIMITS.sourceMaxBytes);
    expect(vCreate(base({ source: fits })).source).toBe(fits);
    const multibyte = '€'.repeat(Math.floor(LOGIC_FUNCTION_LIMITS.sourceMaxBytes / 3) + 1); // 3 bytes each
    expect(problemsOf(() => vCreate(base({ source: multibyte }))).problems[0]!.code).toBe('TOO_LARGE');
  });

  it('refuses NUL and other control characters in the source (tabs and newlines are fine)', () => {
    expect(problemsOf(() => vCreate(base({ source: 'return 1;\u0000' }))).problems[0]!.code).toBe('INVALID_CHARACTERS');
    expect(vCreate(base({ source: '\treturn 1;\r\n' })).source).toBe('\treturn 1;\r\n');
  });

  it('code mode needs code', () => {
    expect(problemsOf(() => vCreate(base({ source: '   ' }))).problems[0]).toMatchObject({ field: 'source', code: 'REQUIRED' });
  });
});

describe('logic function validation: mode decides which program is saved', () => {
  const guided = { lookup: 'list_shifts', dateFilter: 'today' as const, nameFilter: null, limit: 10 };

  it('guided mode stores the lookup and an empty source', () => {
    const def = vCreate({ name: 'my-lookup', mode: 'guided', guided });
    expect(def).toMatchObject({ mode: 'guided', source: '', guided });
  });

  it('guided mode refuses code, and code mode refuses a lookup (never half-applied)', () => {
    expect(problemsOf(() => vCreate({ name: 'my-lookup', mode: 'guided', guided, source: SOURCE })).problems[0]!.code).toBe('NOT_IN_GUIDED_MODE');
    expect(problemsOf(() => vCreate(base({ guided }))).problems[0]!.code).toBe('NOT_IN_CODE_MODE');
  });

  it('switching an existing function to guided drops the stored code; back to code needs code again', () => {
    const toGuided = vUpdate(stored(), { mode: 'guided', guided });
    expect(toGuided.next).toMatchObject({ mode: 'guided', source: '', guided });
    expect(toGuided.changed).toEqual(expect.arrayContaining(['mode', 'source', 'guided']));
    expect(problemsOf(() => vUpdate(stored({ mode: 'guided', source: '', guided }), { mode: 'code' })).problems[0]).toMatchObject({ field: 'source', code: 'REQUIRED' });
  });

  it('guided spec is an exact allow-list with bounded values', () => {
    expect(problemsOf(() => vCreate({ name: 'x1', mode: 'guided', guided: { ...guided, sql: 'DROP TABLE' } as never })).problems[0]).toMatchObject({
      field: 'guided',
      code: 'UNKNOWN_FIELD',
    });
    expect(problemsOf(() => vCreate({ name: 'x1', mode: 'guided', guided: { ...guided, limit: 26 } })).problems[0]!.field).toBe('guided.limit');
    expect(problemsOf(() => vCreate({ name: 'x1', mode: 'guided', guided: { ...guided, lookup: 'DROP;' } })).problems[0]!.field).toBe('guided.lookup');
    expect(problemsOf(() => vCreate({ name: 'x1', mode: 'guided', guided: { ...guided, dateFilter: 'yesterday' as never } })).problems[0]!.field).toBe(
      'guided.dateFilter',
    );
  });

  it('refuses an unknown mode', () => {
    expect(problemsOf(() => vCreate(base({ mode: 'javascript' as never }))).problems[0]!.field).toBe('mode');
  });
});

describe('logic function validation: "Coming soon" triggers are refused and nothing is stored', () => {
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
  });

  it('isTool must be a boolean', () => {
    for (const isTool of ['true', 1, null]) expect(problemsOf(() => vCreate(base({ isTool: isTool as never }))).problems[0]).toMatchObject({ field: 'isTool', code: 'INVALID_TYPE' });
  });
});

describe('logic function validation: the AI tool input schema is DERIVED from the program (never client-supplied)', () => {
  const hours = 'export const main = async (params: { hours: number; rate: number; note?: string }) => {\n  return params.hours * params.rate;\n};';

  it('derives JSON Schema from the declared parameters with the real runner parser', () => {
    const def = vCreate(base({ source: hours, isTool: true }), realParse);
    expect(def.toolInputSchema).toEqual({
      type: 'object',
      properties: { hours: { type: 'number', description: expect.any(String) }, rate: { type: 'number', description: expect.any(String) }, note: { type: 'string', description: expect.any(String) } },
      required: ['hours', 'rate'],
      additionalProperties: false,
    });
  });

  it('re-derives on update when the source changes, and the schema change is listed', () => {
    const s = stored({ source: SOURCE, toolInputSchema: vCreate(base(), realParse).toolInputSchema });
    const { next, changed } = vUpdate(s, { source: hours }, realParse);
    expect(Object.keys(next.toolInputSchema.properties)).toEqual(['hours', 'rate', 'note']);
    expect(changed).toEqual(expect.arrayContaining(['source', 'toolInputSchema']));
  });

  it('guided mode has an empty schema', () => {
    const def = vCreate({ name: 'my-lookup', mode: 'guided', guided: { lookup: 'list_shifts', dateFilter: 'today', nameFilter: null, limit: 10 }, isTool: true });
    expect(def.toolInputSchema).toEqual(emptySchema());
  });

  it('a program that does not parse is not saved; the runner problem is reported with its position', () => {
    const body = problemsOf(() => vCreate(base({ source: 'eval("1")' }), realParse));
    expect(body.problems[0]).toMatchObject({ field: 'source' });
    expect(body.problems[0]!.code).not.toBe('INTERNAL');
  });

  it('a parser that throws is refused (fail closed), never saved', () => {
    expect(problemsOf(() => vCreate(base(), () => { throw new Error('boom'); })).problems[0]).toMatchObject({ field: 'source', code: 'INTERNAL' });
  });

  it('as an AI tool: at most 10 input fields, identifier names; refusals never echo a parameter name', () => {
    const many = Array.from({ length: 11 }, (_, i): ParameterSpec => ({ name: `p${i}`, type: 'string', required: true, description: 'x' }));
    expect(problemsOf(() => vCreate(base({ isTool: true }), () => program(many))).problems[0]).toMatchObject({ field: 'isTool', code: 'TOO_MANY_PARAMETERS' });
    expect(vCreate(base({ isTool: false }), () => program(many)).isTool).toBe(false); // not a tool: saved as is
    const bad: ParameterSpec[] = [{ name: '$secretName', type: 'string', required: true, description: 'x' }];
    const body = problemsOf(() => vCreate(base({ isTool: true }), () => program(bad)));
    expect(body.problems[0]).toMatchObject({ field: 'isTool', code: 'INVALID_PARAMETER_NAME' });
    expect(JSON.stringify(body)).not.toContain('secretName');
  });

  it('a parameter called __proto__ is an own key of the schema, never a prototype write', () => {
    const def = vCreate(base(), () => program([{ name: '__proto__', type: 'string', required: true, description: 'x' }]));
    expect(Object.getPrototypeOf(def.toolInputSchema.properties)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(def.toolInputSchema.properties, '__proto__')).toBe(true);
  });
});

describe('logic function validation: bounded problems and characters', () => {
  it('never echoes the caller\'s key names and never grows with the input (one problem per object, at most 20 in all)', () => {
    const guided: Record<string, unknown> = { lookup: 'list_shifts', dateFilter: null, nameFilter: null, limit: 1 };
    for (let i = 0; i < 5000; i += 1) guided[`k${i}`] = i;
    const body = problemsOf(() => vCreate({ name: 'x1', mode: 'guided', guided: guided as never }));
    expect(body.problems).toEqual([{ field: 'guided', code: 'UNKNOWN_FIELD', message: expect.any(String) }]);
    expect(JSON.stringify(body)).not.toContain('k4999');
    const many = { name: 'x1', mode: 'guided', guided: { lookup: 'DROP;', dateFilter: 'x', nameFilter: 1, limit: 0 }, timeoutSeconds: 0, description: 1, isTool: 1, triggers: 1 };
    expect(problemsOf(() => vCreate(many as never)).problems.length).toBeLessThanOrEqual(20);
  });

  it('refuses an unpaired UTF-16 surrogate in text and in code (PostgreSQL jsonb would reject it as a 500)', () => {
    expect(problemsOf(() => vCreate(base({ description: 'bad \ud800 text' }))).problems[0]).toMatchObject({ field: 'description', code: 'INVALID_CHARACTERS' });
    expect(problemsOf(() => vCreate({ name: 'x1', mode: 'code', source: 'return 1; // \udc00' })).problems[0]).toMatchObject({ field: 'source', code: 'INVALID_CHARACTERS' });
    expect(vCreate(base({ description: 'emoji \ud83d\ude00 ok' })).description).toBe('emoji \ud83d\ude00 ok');
  });
});

describe('logic function validation: update diff and search', () => {
  it('lists the changed field NAMES only (for the audit row)', () => {
    const { changed } = vUpdate(stored(), { description: 'Gross pay', timeoutSeconds: 60 });
    expect(changed.sort()).toEqual(['description', 'timeoutSeconds']);
  });

  it('an update that changes nothing reports no change', () => {
    expect(vUpdate(stored(), { name: 'new-tool' }).changed).toEqual([]);
  });

  it('a stored schema whose keys jsonb reordered is not a change (key-order independent)', () => {
    const reordered = JSON.parse('{"required": [], "properties": {}, "additionalProperties": false, "type": "object"}');
    expect(vUpdate(stored({ toolInputSchema: reordered }), { description: '' }).changed).toEqual([]);
  });

  it('switching the AI tool on is a change of isTool only', () => {
    expect(vUpdate(stored(), { isTool: true }).changed).toEqual(['isTool']);
  });

  it('search is optional, bounded and lower-cased', () => {
    expect(normaliseSearch(undefined)).toBeNull();
    expect(normaliseSearch('  Pay ')).toBe('pay');
    expect(() => normaliseSearch('x'.repeat(81))).toThrow(LogicFunctionInvalidException);
    expect(() => normaliseSearch(['a'] as never)).toThrow(LogicFunctionInvalidException);
  });
});
