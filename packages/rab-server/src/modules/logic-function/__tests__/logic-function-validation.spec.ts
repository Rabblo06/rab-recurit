import { LOGIC_FUNCTION_LIMITS, LogicFunctionCreateRequest, LogicFunctionRecord } from '../contract/logic-function.contract';
import { LogicFunctionErrorCode } from '../constants/logic-function.constants';
import { LogicFunctionInvalidException } from '../exceptions/logic-function.exceptions';
import { DEFAULT_LOGIC_FUNCTION_AI_TOOL, DEFAULT_LOGIC_FUNCTION_TRIGGERS, normaliseSearch, validateCreate, validateUpdate } from '../services/logic-function-validation';

const SOURCE = 'export const main = async (params: { a: string }) => {\n  return { message: params.a };\n};';
const base = (over: Partial<LogicFunctionCreateRequest> = {}): LogicFunctionCreateRequest => ({ name: 'new-tool', mode: 'code', source: SOURCE, ...over });

function problemsOf(fn: () => unknown): { code: string; problems: Array<{ field: string; code: string; message: string }> } {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(LogicFunctionInvalidException);
    const body = (e as LogicFunctionInvalidException).getResponse() as { code: string; problems: Array<{ field: string; code: string; message: string }> };
    return body;
  }
  throw new Error('expected a LogicFunctionInvalidException');
}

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
  triggers: JSON.parse(JSON.stringify(DEFAULT_LOGIC_FUNCTION_TRIGGERS)),
  aiTool: { enabled: false, parameters: [] },
  createdAt: '2026-12-25T00:00:00.000Z',
  updatedAt: '2026-12-25T00:00:00.000Z',
  deletedAt: null,
  ...over,
});

describe('logic function validation: timeout (integer 1..900, server side)', () => {
  it('defaults to 300 seconds', () => {
    expect(validateCreate(base()).timeoutSeconds).toBe(300);
  });

  it.each([1, 900, 300])('accepts %p', (t) => {
    expect(validateCreate(base({ timeoutSeconds: t })).timeoutSeconds).toBe(t);
  });

  it.each([0, 901, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, '300', null, true])('refuses %p with the specific TIMEOUT_INVALID error', (t) => {
    const body = problemsOf(() => validateCreate(base({ timeoutSeconds: t as never })));
    expect(body.code).toBe(LogicFunctionErrorCode.TIMEOUT_INVALID);
    expect(body.problems).toEqual([{ field: 'timeoutSeconds', code: 'TIMEOUT_OUT_OF_RANGE', message: expect.stringContaining('between 1 and 900') }]);
  });

  it('refuses a bad timeout on update too, without touching anything else', () => {
    const body = problemsOf(() => validateUpdate(stored(), { timeoutSeconds: 0 }));
    expect(body.code).toBe(LogicFunctionErrorCode.TIMEOUT_INVALID);
  });

  it('a timeout problem together with another problem is the general INVALID code, listing both', () => {
    const body = problemsOf(() => validateCreate(base({ timeoutSeconds: 901, name: 'Bad Name' })));
    expect(body.code).toBe(LogicFunctionErrorCode.INVALID);
    expect(body.problems.map((p) => p.field).sort()).toEqual(['name', 'timeoutSeconds']);
  });
});

describe('logic function validation: name, description, source', () => {
  it.each(['a', 'Bad', '1abc', 'has space', 'x'.repeat(49), 'under_score', '', 'new-tool\n'])('refuses the name %p', (name) => {
    expect(problemsOf(() => validateCreate(base({ name }))).problems[0]!.field).toBe('name');
  });

  it('accepts a slug name and never trims or rewrites it', () => {
    expect(validateCreate(base({ name: 'new-tool-2' })).name).toBe('new-tool-2');
  });

  it('refuses a description over 300 characters or with a line break', () => {
    expect(problemsOf(() => validateCreate(base({ description: 'x'.repeat(301) }))).problems[0]!.code).toBe('TOO_LONG');
    expect(problemsOf(() => validateCreate(base({ description: 'a\nb' }))).problems[0]!.code).toBe('INVALID_CHARACTERS');
  });

  it('bounds the source in UTF-8 BYTES, not characters', () => {
    const fits = 'a'.repeat(LOGIC_FUNCTION_LIMITS.sourceMaxBytes);
    expect(validateCreate(base({ source: fits })).source).toBe(fits);
    const multibyte = '€'.repeat(Math.floor(LOGIC_FUNCTION_LIMITS.sourceMaxBytes / 3) + 1); // 3 bytes each
    expect(problemsOf(() => validateCreate(base({ source: multibyte }))).problems[0]!.code).toBe('TOO_LARGE');
  });

  it('refuses NUL and other control characters in the source (tabs and newlines are fine)', () => {
    expect(problemsOf(() => validateCreate(base({ source: 'return 1;\u0000' }))).problems[0]!.code).toBe('INVALID_CHARACTERS');
    expect(validateCreate(base({ source: '\treturn 1;\r\n' })).source).toBe('\treturn 1;\r\n');
  });

  it('code mode needs code', () => {
    expect(problemsOf(() => validateCreate(base({ source: '   ' }))).problems[0]).toMatchObject({ field: 'source', code: 'REQUIRED' });
  });
});

describe('logic function validation: mode decides which program is saved', () => {
  const guided = { lookup: 'list_shifts', dateFilter: 'today' as const, nameFilter: null, limit: 10 };

  it('guided mode stores the lookup and an empty source', () => {
    const def = validateCreate({ name: 'my-lookup', mode: 'guided', guided });
    expect(def).toMatchObject({ mode: 'guided', source: '', guided });
  });

  it('guided mode refuses code, and code mode refuses a lookup (never half-applied)', () => {
    expect(problemsOf(() => validateCreate({ name: 'my-lookup', mode: 'guided', guided, source: SOURCE })).problems[0]!.code).toBe('NOT_IN_GUIDED_MODE');
    expect(problemsOf(() => validateCreate(base({ guided }))).problems[0]!.code).toBe('NOT_IN_CODE_MODE');
  });

  it('switching an existing function to guided drops the stored code; back to code needs code again', () => {
    const toGuided = validateUpdate(stored(), { mode: 'guided', guided });
    expect(toGuided.next).toMatchObject({ mode: 'guided', source: '', guided });
    expect(toGuided.changed).toEqual(expect.arrayContaining(['mode', 'source', 'guided']));
    expect(problemsOf(() => validateUpdate(stored({ mode: 'guided', source: '', guided }), { mode: 'code' })).problems[0]).toMatchObject({ field: 'source', code: 'REQUIRED' });
  });

  it('guided spec is an exact allow-list with bounded values', () => {
    expect(problemsOf(() => validateCreate({ name: 'x1', mode: 'guided', guided: { ...guided, sql: 'DROP TABLE' } as never })).problems[0]).toMatchObject({
      field: 'guided',
      code: 'UNKNOWN_FIELD',
    });
    expect(problemsOf(() => validateCreate({ name: 'x1', mode: 'guided', guided: { ...guided, limit: 26 } })).problems[0]!.field).toBe('guided.limit');
    expect(problemsOf(() => validateCreate({ name: 'x1', mode: 'guided', guided: { ...guided, lookup: 'DROP;' } })).problems[0]!.field).toBe('guided.lookup');
    expect(problemsOf(() => validateCreate({ name: 'x1', mode: 'guided', guided: { ...guided, dateFilter: 'yesterday' as never } })).problems[0]!.field).toBe(
      'guided.dateFilter',
    );
  });

  it('refuses an unknown mode', () => {
    expect(problemsOf(() => validateCreate(base({ mode: 'javascript' as never }))).problems[0]!.field).toBe('mode');
  });
});

describe('logic function validation: triggers are inert settings with exact shapes', () => {
  const triggers = () => JSON.parse(JSON.stringify(DEFAULT_LOGIC_FUNCTION_TRIGGERS));

  it('defaults: every trigger off; AI tool off (fail closed)', () => {
    const def = validateCreate(base());
    expect(def.triggers).toEqual(DEFAULT_LOGIC_FUNCTION_TRIGGERS);
    expect(def.aiTool).toEqual(DEFAULT_LOGIC_FUNCTION_AI_TOOL);
  });

  it('an enabled HTTP trigger needs a /path; an enabled Cron trigger needs five fields', () => {
    const t = triggers();
    t.http = { ...t.http, enabled: true, path: 'no-slash' };
    t.cron = { ...t.cron, enabled: true, expression: '* * *' };
    const fields = problemsOf(() => validateCreate(base({ triggers: t }))).problems.map((p) => p.field);
    expect(fields).toEqual(['triggers.http.path', 'triggers.cron.expression']);
  });

  it('accepts valid enabled trigger settings', () => {
    const t = triggers();
    t.http = { enabled: true, method: 'GET', path: '/my-function/v2', requireAuth: true };
    t.cron = { enabled: true, expression: '0 9 * * 1-5' };
    t.database = { enabled: true, object: 'Shifts', event: 'created' };
    t.workflow = { enabled: true };
    expect(validateCreate(base({ triggers: t })).triggers).toEqual(t);
  });

  it('an unknown key anywhere is a problem, never dropped (organisationId, a callback URL, __proto__)', () => {
    const t = triggers();
    t.http.callbackUrl = 'https://evil.example';
    expect(problemsOf(() => validateCreate(base({ triggers: t }))).problems[0]).toMatchObject({ field: 'triggers.http', code: 'UNKNOWN_FIELD' });
    const t2 = { ...triggers(), organisationId: 'x' };
    expect(problemsOf(() => validateCreate(base({ triggers: t2 }))).problems[0]!.field).toBe('triggers');
    const polluted = JSON.parse('{"http":{"enabled":false,"method":"POST","path":"/a","requireAuth":true,"__proto__":{"admin":true}},"cron":{"enabled":false,"expression":"0 9 * * *"},"database":{"enabled":false,"object":"Shifts","event":"updated"},"workflow":{"enabled":false}}');
    expect(problemsOf(() => validateCreate(base({ triggers: polluted }))).problems[0]!.field).toBe('triggers.http');
  });

  it('never echoes the caller\'s key names and never grows with the input (one problem per object, at most 20 in all)', () => {
    const t = triggers() as unknown as Record<string, Record<string, unknown>>;
    for (let i = 0; i < 5000; i += 1) t.http![`k${i}`] = i;
    const body = problemsOf(() => validateCreate(base({ triggers: t as never })));
    expect(body.problems).toEqual([{ field: 'triggers.http', code: 'UNKNOWN_FIELD', message: expect.any(String) }]);
    expect(JSON.stringify(body)).not.toContain('k4999');
    const many = { name: 'x1', mode: 'guided', guided: { lookup: 'DROP;', dateFilter: 'x', nameFilter: 1, limit: 0 }, timeoutSeconds: 0, description: 1,
      triggers: { http: 1, cron: 1, database: 1, workflow: 1 }, aiTool: { enabled: 1, parameters: Array.from({ length: 30 }, () => ({})) } };
    expect(problemsOf(() => validateCreate(many as never)).problems.length).toBeLessThanOrEqual(20);
  });

  it('refuses an unpaired UTF-16 surrogate in text and in code (PostgreSQL jsonb would reject it as a 500)', () => {
    expect(problemsOf(() => validateCreate(base({ description: 'bad \ud800 text' }))).problems[0]).toMatchObject({ field: 'description', code: 'INVALID_CHARACTERS' });
    expect(problemsOf(() => validateCreate({ name: 'x1', mode: 'code', source: 'return 1; // \udc00' })).problems[0]).toMatchObject({ field: 'source', code: 'INVALID_CHARACTERS' });
    expect(validateCreate(base({ description: 'emoji \ud83d\ude00 ok' })).description).toBe('emoji \ud83d\ude00 ok');
  });

  it('a missing trigger section or an unknown method is refused', () => {
    const t = triggers();
    delete t.workflow;
    expect(problemsOf(() => validateCreate(base({ triggers: t }))).problems[0]!.field).toBe('triggers.workflow');
    const t2 = triggers();
    t2.http.method = 'TRACE';
    expect(problemsOf(() => validateCreate(base({ triggers: t2 }))).problems[0]!.field).toBe('triggers.http.method');
  });
});

describe('logic function validation: AI tool parameters', () => {
  const param = (name: string, over: Record<string, unknown> = {}) => ({ name, type: 'string', required: true, description: 'A value.', ...over });

  it('accepts typed parameters', () => {
    const aiTool = { enabled: true, parameters: [param('hours', { type: 'number' }), param('rate', { type: 'number', required: false })] };
    expect(validateCreate(base({ aiTool: aiTool as never })).aiTool).toEqual(aiTool);
  });

  it('refuses more than 10, duplicates, bad names and unknown types', () => {
    const many = Array.from({ length: 11 }, (_, i) => param(`p${i}`));
    expect(problemsOf(() => validateCreate(base({ aiTool: { enabled: true, parameters: many as never } }))).problems[0]!.code).toBe('TOO_MANY');
    expect(problemsOf(() => validateCreate(base({ aiTool: { enabled: true, parameters: [param('a'), param('a')] as never } }))).problems[0]!.code).toBe('DUPLICATE_NAME');
    expect(problemsOf(() => validateCreate(base({ aiTool: { enabled: true, parameters: [param('1bad')] as never } }))).problems[0]!.code).toBe('INVALID_NAME');
    expect(problemsOf(() => validateCreate(base({ aiTool: { enabled: true, parameters: [param('a', { type: 'function' })] as never } }))).problems[0]!.field).toBe(
      'aiTool.parameters[0].type',
    );
  });
});

describe('logic function validation: update diff and search', () => {
  it('lists the changed field NAMES only (for the audit row)', () => {
    const { changed } = validateUpdate(stored(), { description: 'Gross pay', timeoutSeconds: 60 });
    expect(changed.sort()).toEqual(['description', 'timeoutSeconds']);
  });

  it('an update that changes nothing reports no change', () => {
    expect(validateUpdate(stored(), { name: 'new-tool' }).changed).toEqual([]);
  });

  it('re-sending the stored triggers in another key order (jsonb reorders keys) is not a change', () => {
    const s = stored();
    const reordered = JSON.parse(JSON.stringify({ workflow: s.triggers.workflow, database: s.triggers.database, cron: s.triggers.cron,
      http: { requireAuth: s.triggers.http.requireAuth, path: s.triggers.http.path, method: s.triggers.http.method, enabled: s.triggers.http.enabled } }));
    expect(validateUpdate(s, { triggers: reordered }).changed).toEqual([]);
  });

  it('search is optional, bounded and lower-cased', () => {
    expect(normaliseSearch(undefined)).toBeNull();
    expect(normaliseSearch('  Pay ')).toBe('pay');
    expect(() => normaliseSearch('x'.repeat(81))).toThrow(LogicFunctionInvalidException);
    expect(() => normaliseSearch(['a'] as never)).toThrow(LogicFunctionInvalidException);
  });
});
