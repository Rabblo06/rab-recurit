import { evaluate, parse, parseInput, runSource } from '../runner';
import type { Limits, ReadArgs, ReadLookupSpec, ReadOutcome, ReadPort, RunResult } from '../runner.contract';

const STARTER = `export const main = async (params: {
  a: string;
  b: number;
}): Promise<object> => {
  const { a, b } = params;

  // Change the message or try your own calculation.
  // Use Guided to build a lookup without writing code.
  const message = \`Hello, input: \${a} and \${b}\`;

  return { message };
};`;

/** The demo's Guided output (LogicFunction.jsx toCode) for search_staff. */
const GUIDED_SEARCH = `export const main = async (params: {
  query?: string;
}) => {
  // Find staff by name
  const result = await crewflow.read("search_staff", params.query ?? "");

  return result;
};`;

const SEARCH_STAFF: ReadLookupSpec = {
  name: 'search_staff',
  params: [{ name: 'query', type: 'string', required: false }],
  fields: ['label', 'count', 'staff', 'name', 'role'],
};

interface FakeLookup {
  spec: ReadLookupSpec;
  run: (args: ReadArgs, signal: AbortSignal) => ReadOutcome | Promise<ReadOutcome>;
}

/** A read port over in-memory lookups. Unknown names are "not permitted", as the real port must report them. */
function fakePort(lookups: FakeLookup[]): ReadPort & { described: string[]; reads: { name: string; args: ReadArgs }[] } {
  const byName = new Map(lookups.map((l) => [l.spec.name, l]));
  const port = {
    described: [] as string[],
    reads: [] as { name: string; args: ReadArgs }[],
    async describe(name: string) {
      port.described.push(name);
      return byName.get(name)?.spec ?? null;
    },
    async read(name: string, args: ReadArgs, signal: AbortSignal) {
      port.reads.push({ name, args });
      const lookup = byName.get(name);
      if (!lookup) return { ok: false as const, reason: 'not_permitted' as const };
      return lookup.run(args, signal);
    },
  };
  return port;
}

const staffPort = () =>
  fakePort([
    {
      spec: SEARCH_STAFF,
      run: (args) => {
        const all = [
          { name: 'Alex Morgan', role: 'Bar', email: 'alex@example.test', hourlyRatePence: 1400 },
          { name: 'Sam Lee', role: 'Floor', email: 'sam@example.test', hourlyRatePence: 1300 },
        ];
        const q = String(args.query ?? '').toLowerCase();
        const staff = all.filter((s) => s.name.toLowerCase().includes(q));
        return { ok: true, data: { label: 'Staff', count: staff.length, staff } };
      },
    },
  ]);

const noPort = fakePort([]);

async function run(source: string, input: unknown = {}, port: ReadPort = noPort, limits?: Partial<Limits>, signal?: AbortSignal): Promise<RunResult> {
  return runSource(source, input, port, limits, signal);
}

async function value(source: string, input: unknown = {}, port: ReadPort = noPort): Promise<unknown> {
  const result = await run(source, input, port);
  if (!result.ok) throw new Error(`run failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

async function error(source: string, input: unknown = {}, port: ReadPort = noPort, limits?: Partial<Limits>, signal?: AbortSignal) {
  const result = await run(source, input, port, limits, signal);
  if (result.ok) throw new Error(`expected a failure, got ${result.text}`);
  return result.error;
}

describe('logic-function runner: evaluate', () => {
  describe('demo parity', () => {
    it('acceptance: {"hours":8,"rate":14} with the demo gross calculation returns 112', async () => {
      const source = 'export const main = async (params: { hours: number; rate: number }) => ({ gross: params.hours * params.rate });';
      const result = await run(source, '{"hours":8,"rate":14}');
      expect(result).toMatchObject({ ok: true, value: { gross: 112 } });
      if (result.ok) expect(result.text).toContain('112');
    });

    it('runs the starter with the demo sample input', async () => {
      const result = await run(STARTER, '{"a":"Alex","b":2}');
      expect(result).toMatchObject({ ok: true, value: { message: 'Hello, input: Alex and 2' } });
      if (result.ok) expect(result.text).toBe('{\n  "message": "Hello, input: Alex and 2"\n}');
    });

    it('returns a string result as-is', async () => {
      const result = await run('export const main = () => "plain text";');
      expect(result.ok && result.text).toBe('plain text');
    });

    it('rejects invalid JSON with the demo message', async () => {
      expect(await error(STARTER, '{')).toMatchObject({ code: 'INVALID_JSON', message: expect.stringContaining('valid JSON') });
      expect(await error(STARTER, '[1]')).toMatchObject({ code: 'INVALID_INPUT' });
      expect(await error(STARTER, 'null')).toMatchObject({ code: 'INVALID_INPUT' });
      expect(await error(STARTER, '"x"')).toMatchObject({ code: 'INVALID_INPUT' });
    });

    it('validates declared input types like the demo', async () => {
      expect(await error(STARTER, { a: 'x' })).toMatchObject({ code: 'INVALID_PARAMETER', message: 'Provide “b” as number.' });
      expect(await error(STARTER, { a: 'x', b: '2' })).toMatchObject({ code: 'INVALID_PARAMETER' });
      expect(await error(STARTER, { a: null, b: 2 })).toMatchObject({ code: 'INVALID_PARAMETER' });
      expect(await error('export const main = (p: { l: string[] }) => p.l;', { l: {} })).toMatchObject({ code: 'INVALID_PARAMETER', message: 'Provide “l” as array.' });
      expect(await value('export const main = (p: { o?: object }) => p.o ?? "none";', {})).toBe('none');
      expect(await value('export const main = (p: { o?: object }) => p.o;', { o: { x: 1 } })).toEqual({ x: 1 });
    });

    it('reports a missing result like the demo', async () => {
      expect(await error('export const main = (p: object) => p.missing;')).toMatchObject({ code: 'NO_RESULT', message: expect.stringContaining('returned no value') });
    });

    it('runs the Guided lookup source and a direct lookup', async () => {
      const guided = await run(GUIDED_SEARCH, '{"query":"Alex"}', staffPort());
      expect(guided.ok).toBe(true);
      if (guided.ok) expect(guided.text).toContain('Alex Morgan');
      const direct = await value('export const main = async (params: { query: string }) => await crewflow.read("search_staff", params.query);', { query: 'Alex' }, staffPort());
      expect(direct).toEqual({ label: 'Staff', count: 1, staff: [{ name: 'Alex Morgan', role: 'Bar' }] });
    });

    it('refuses a lookup the role does not have, with the demo wording', async () => {
      expect(await error('export const main = () => crewflow.read("create_staff");', {}, staffPort())).toMatchObject({
        code: 'READ_NOT_PERMITTED',
        message: expect.stringContaining('available to your role'),
        line: 1,
      });
    });
  });

  describe('language semantics', () => {
    it.each<[string, unknown]>([
      ['1 + 2 * 3 - 4 / 2 % 3', 5],
      ['(1 + 2) * 3', 9],
      ['-2 * -3', 6],
      ['"a" + 1 + 2', 'a12'],
      ['1 + 2 + "a"', '3a'],
      ['3 > 2 && 2 >= 2 && 1 < 2 && 2 <= 2', true],
      ['"b" > "a"', true],
      ['1 === 1 && "1" !== 1', true],
      ['null ?? "x"', 'x'],
      ['0 ?? "x"', 0],
      ['0 || "x"', 'x'],
      ['"" && "x"', ''],
      ['!0 && !""', true],
      ['true ? "yes" : "no"', 'yes'],
      ['[1, "a", null, true]', [1, 'a', null, true]],
      ['({ a: 1, b: { c: [2] } })', { a: 1, b: { c: [2] } }],
      ['`${1 + 1} items, ${null}, ${true}`', '2 items, null, true'],
      ['"abc".length', 3],
      ['"abc"[1]', 'b'],
      ['[5, 6][1]', 6],
      ['[5, 6].length', 2],
      ['[5, 6][9] ?? "none"', 'none'],
      ['0.1 * 3', 0.30000000000000004],
    ])('%s', async (body, expected) => {
      expect(await value(`export const main = () => ${body};`)).toEqual(expected);
    });

    it('binds consts, destructuring and aliases in order', async () => {
      const source = `export function main(p: { first: string; last: string; n: number }) {
        const { first, last: surname } = p;
        const full = first + " " + surname;
        const doubled = p.n * 2, label = \`\${full} (\${doubled})\`;
        return { label };
      }`;
      expect(await value(source, { first: 'Alex', last: 'Morgan', n: 4 })).toEqual({ label: 'Alex Morgan (8)' });
    });

    it('member access never throws and never reaches a prototype', async () => {
      const source = `export const main = (p: object) => ({
        missing: p.nope ?? "none",
        deep: p.nope?.deeper ?? "none",
        onNull: p.n?.x ?? "none",
        toString: p.toString ?? "none",
        hasOwn: p.hasOwnProperty ?? "none",
        valueOf: p.s.valueOf ?? "none",
        map: p.list.map ?? "none",
        num: p.k.toFixed ?? "none",
        dynamic: p[p.key] ?? "none",
      });`;
      expect(await value(source, { n: null, s: 'x', list: [1], k: 1, key: 'toString' })).toEqual({
        missing: 'none',
        deep: 'none',
        onNull: 'none',
        toString: 'none',
        hasOwn: 'none',
        valueOf: 'none',
        map: 'none',
        num: 'none',
        dynamic: 'none',
      });
    });

    it('rejects arithmetic on objects and non-finite results', async () => {
      expect(await error('export const main = (p: object) => p + 1;')).toMatchObject({ code: 'TYPE_ERROR' });
      expect(await error('export const main = (p: object) => `${p}`;')).toMatchObject({ code: 'TYPE_ERROR' });
      expect(await error('export const main = () => [1] === [1];')).toMatchObject({ code: 'TYPE_ERROR' });
      expect(await error('export const main = () => 1 / 0;')).toMatchObject({ code: 'NOT_FINITE' });
      expect(await error('export const main = () => "a" * 2;')).toMatchObject({ code: 'NOT_FINITE' });
      expect(await error('export const main = (p: object) => p.missing + 1;')).toMatchObject({ code: 'NOT_FINITE' });
      expect(await error('export const main = (p: object) => p[{}];')).toMatchObject({ code: 'TYPE_ERROR' });
    });

    it('evaluates only the taken branch, so an untaken lookup is never described', async () => {
      const port = staffPort();
      expect(await value('export const main = (p: { go: boolean }) => p.go ? crewflow.read("search_staff") : "skipped";', { go: false }, port)).toBe('skipped');
      expect(port.described).toEqual([]);
    });
  });

  describe('read port', () => {
    it('passes a scalar to the primary parameter and an object by name, as frozen null-prototype args', async () => {
      const port = staffPort();
      await value('export const main = () => crewflow.read("search_staff", "sam");', {}, port);
      await value('export const main = () => crewflow.read("search_staff", { query: "alex" });', {}, port);
      await value('export const main = () => crewflow.read("search_staff");', {}, port);
      expect(port.reads.map((r) => ({ ...r.args }))).toEqual([{ query: 'sam' }, { query: 'alex' }, {}]);
      for (const r of port.reads) {
        expect(Object.isFrozen(r.args)).toBe(true);
        expect(Object.getPrototypeOf(r.args)).toBeNull();
      }
    });

    it('drops every field the lookup did not declare, at any depth', async () => {
      const result = await value('export const main = () => crewflow.read("search_staff", "Alex");', {}, staffPort());
      expect(JSON.stringify(result)).not.toContain('email');
      expect(JSON.stringify(result)).not.toContain('hourlyRate');
    });

    it.each<[string, string, RegExp]>([
      ['an undeclared argument', '{ name: "x" }', /“name” is not an input of search_staff/],
      ['a wrong type', '{ query: 5 }', /Provide “query” as text/],
      ['an over-long string', `"${'x'.repeat(141)}"`, /under 140 characters/],
      ['an array', '[1]', /text, a number, or an object/],
    ])('rejects %s', async (_name, arg, message) => {
      const port = staffPort();
      expect(await error(`export const main = () => crewflow.read("search_staff", ${arg});`, {}, port)).toMatchObject({ code: 'READ_INVALID_ARGUMENT', message: expect.stringMatching(message) });
      expect(port.reads).toEqual([]);
    });

    it('validates date, integer and required parameters', async () => {
      const port = fakePort([
        {
          spec: {
            name: 'get_staff_availability',
            params: [
              { name: 'date', type: 'date', required: true },
              { name: 'limit', type: 'integer', required: false },
            ],
            fields: ['available'],
          },
          run: () => ({ ok: true, data: { available: 3 } }),
        },
      ]);
      const call = (arg: string) => run(`export const main = () => crewflow.read("get_staff_availability", ${arg});`, {}, port);
      expect((await call('"Today"')).ok).toBe(true);
      expect((await call('{ date: "2026-12-25", limit: 5 }')).ok).toBe(true);
      expect(port.reads.map((r) => r.args.date)).toEqual(['today', '2026-12-25']);
      for (const bad of ['"2026-02-30"', '"next week"', '{ date: "2026-12-25", limit: 1.5 }', '{ limit: 5 }']) {
        const r = await call(bad);
        expect(r).toMatchObject({ ok: false, error: { code: 'READ_INVALID_ARGUMENT' } });
      }
      const none = fakePort([{ spec: { name: 'count_all', params: [], fields: ['n'] }, run: () => ({ ok: true, data: { n: 1 } }) }]);
      expect(await error('export const main = () => crewflow.read("count_all", "x");', {}, none)).toMatchObject({ message: 'count_all takes no input.' });
    });

    it('maps port refusals and hides port errors', async () => {
      const outcomes: ReadOutcome[] = [
        { ok: false, reason: 'not_permitted' },
        { ok: false, reason: 'invalid_argument' },
        { ok: false, reason: 'failed' },
      ];
      const codes: string[] = [];
      for (const outcome of outcomes) {
        const port = fakePort([{ spec: SEARCH_STAFF, run: () => outcome }]);
        codes.push((await error('export const main = () => crewflow.read("search_staff");', {}, port)).code);
      }
      expect(codes).toEqual(['READ_NOT_PERMITTED', 'READ_INVALID_ARGUMENT', 'READ_FAILED']);

      const leaky = fakePort([
        {
          spec: SEARCH_STAFF,
          run: () => {
            throw new Error('connect ECONNREFUSED postgres://crewflow_app:hunter2@db:5432 at C:\\srv\\app\\dist\\x.js:1');
          },
        },
      ]);
      const failure = await error('export const main = () => crewflow.read("search_staff");', {}, leaky);
      expect(failure).toEqual({ code: 'READ_FAILED', message: 'The lookup could not be completed. Try again.', line: 1, column: 27 });
    });

    it('fails closed on a malformed spec or outcome', async () => {
      const specs: unknown[] = [
        { ...SEARCH_STAFF, name: 'other' },
        { ...SEARCH_STAFF, fields: ['__proto__'] },
        { ...SEARCH_STAFF, params: [{ name: 'q', type: 'regex', required: false }] },
        { ...SEARCH_STAFF, primaryParam: 'nope' },
        { ...SEARCH_STAFF, fields: 'name' },
      ];
      for (const spec of specs) {
        const port: ReadPort = { describe: async () => spec as ReadLookupSpec, read: async () => ({ ok: true, data: {} }) };
        expect((await error('export const main = () => crewflow.read("search_staff");', {}, port)).code).toBe('READ_FAILED');
      }
      for (const outcome of [null, 'yes', { ok: 'true', data: {} }, { data: {} }]) {
        const port: ReadPort = { describe: async () => SEARCH_STAFF, read: async () => outcome as unknown as ReadOutcome };
        expect((await error('export const main = () => crewflow.read("search_staff");', {}, port)).code).toBe('READ_FAILED');
      }
    });

    it('refuses lookup data that is not plain JSON, without calling accessors', async () => {
      const getter = jest.fn(() => 'secret');
      const withGetter = {};
      Object.defineProperty(withGetter, 'name', { get: getter, enumerable: true });
      for (const data of [{ staff: [withGetter] }, { label: new Date() }, { label: () => 1 }, { count: Number.NaN }, { label: Symbol('x') }]) {
        const port = fakePort([{ spec: SEARCH_STAFF, run: () => ({ ok: true, data }) }]);
        expect((await error('export const main = () => crewflow.read("search_staff");', {}, port)).code).toBe('READ_FAILED');
      }
      expect(getter).not.toHaveBeenCalled();
    });

    it('refuses a scalar or a list of scalars from a lookup (nothing to project)', async () => {
      for (const data of ['secret', ['secret'], 42, null]) {
        const port = fakePort([{ spec: { ...SEARCH_STAFF, fields: [] }, run: () => ({ ok: true, data }) }]);
        expect((await error('export const main = () => crewflow.read("search_staff");', {}, port)).code).toBe('READ_FAILED');
      }
      const rows = fakePort([{ spec: SEARCH_STAFF, run: () => ({ ok: true, data: [{ name: 'A', email: 'x' }] }) }]);
      expect(await value('export const main = () => crewflow.read("search_staff");', {}, rows)).toEqual([{ name: 'A' }]);
    });

    it('audits only reads actually issued', async () => {
      const refused = await run('export const main = () => crewflow.read("create_staff");', {}, staffPort());
      expect(refused.stats.readCalls).toBe(0);
      const issued = await run('export const main = () => crewflow.read("search_staff");', {}, staffPort());
      expect(issued.stats.readCalls).toBe(1);
    });

    it('bounds the size of a lookup result', async () => {
      const port = fakePort([{ spec: SEARCH_STAFF, run: () => ({ ok: true, data: { staff: Array.from({ length: 5_000 }, (_, i) => ({ name: `Person ${i}` })) } }) }]);
      expect(await error('export const main = () => crewflow.read("search_staff");', {}, port)).toMatchObject({ code: 'VALUE_TOO_LARGE', message: expect.stringContaining('Narrow the filter') });
    });
  });

  describe('money (integer pence via @rab/shared money.ts)', () => {
    const payPort = (gross: unknown, other: unknown = 5_000) =>
      fakePort([
        {
          spec: { name: 'compare_payroll_runs', params: [], fields: ['current', 'previous', 'grossTotalPence'], penceFields: ['grossTotalPence'] },
          run: () => ({ ok: true, data: { current: { grossTotalPence: gross }, previous: { grossTotalPence: other } } }),
        },
      ]);
    const src = (body: string) => `export const main = async () => { const r = await crewflow.read("compare_payroll_runs"); const c = r.current.grossTotalPence; const p = r.previous.grossTotalPence; return ${body}; };`;

    it.each<[string, unknown]>([
      ['c', 11_200],
      ['c + p', 16_200],
      ['c - p', 6_200],
      ['c * 3', 33_600],
      ['2 * c', 22_400],
      ['-c', -11_200],
      ['c > p', true],
      ['c === c', true],
      ['c !== p', true],
      ['c === 11200', false],
      ['`Gross ${c}`', 'Gross £112.00'],
      ['"Gross " + c', 'Gross £112.00'],
      ['({ total: c })', { total: 11_200 }],
    ])('%s', async (body, expected) => {
      expect(await value(src(body), {}, payPort(11_200))).toEqual(expected);
    });

    it('accepts bigint pence from the port', async () => {
      expect(await value(src('c + p'), {}, payPort(11_200n, 1n))).toBe(11_201);
    });

    it.each(['c * 1.5', 'c / 2', 'c % 2', 'c + 1', 'c - 1', 'c > 1', 'c * c', 'c * "2"'])('refuses %s (no invented rounding, no unit mixing)', async (body) => {
      expect((await error(src(body), {}, payPort(11_200))).code).toBe('MONEY_ERROR');
    });

    it('refuses non-integer or unsafe pence from the port', async () => {
      expect((await error(src('c'), {}, payPort(1.5))).code).toBe('READ_FAILED');
      expect((await error(src('c'), {}, payPort(2n ** 60n))).code).toBe('READ_FAILED');
      expect((await error(src('c'), {}, payPort('112.00'))).code).toBe('READ_FAILED');
    });

    it('refuses money that overflows the safe range', async () => {
      expect((await error(src('c * 1000000'), {}, payPort(Number.MAX_SAFE_INTEGER - 1))).code).toBe('MONEY_ERROR');
    });
  });

  describe('prototype pollution', () => {
    afterEach(() => {
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
    });

    it('refuses __proto__, constructor and prototype in the input text', async () => {
      for (const text of ['{"__proto__":{"polluted":true}}', '{"a":{"constructor":{"prototype":{"polluted":true}}}}', '{"list":[{"prototype":1}]}']) {
        expect(parseInput(text)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      }
    });

    it('refuses them in an already-parsed input object too', async () => {
      const input = JSON.parse('{"__proto__":{"polluted":true},"a":"x","b":1}');
      expect(await error(STARTER, input)).toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('__proto__') });
    });

    it('refuses a dynamic key that names a prototype property', async () => {
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        expect(await error('export const main = (p: { k: string }) => p[p.k];', { k: key })).toMatchObject({ code: 'FORBIDDEN_PROPERTY' });
      }
    });

    it('drops __proto__ keys a lookup returns', async () => {
      const data = JSON.parse('{"label":"x","__proto__":{"polluted":true},"staff":[{"name":"A","__proto__":{"polluted":true}}]}');
      const port = fakePort([{ spec: SEARCH_STAFF, run: () => ({ ok: true, data }) }]);
      const result = await value('export const main = () => crewflow.read("search_staff");', {}, port);
      expect(result).toEqual({ label: 'x', staff: [{ name: 'A' }] });
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    });

    it('input objects with accessors or class instances are refused and accessors never run', async () => {
      const getter = jest.fn(() => 1);
      const input = { a: 'x' };
      Object.defineProperty(input, 'b', { get: getter, enumerable: true });
      expect(await error(STARTER, input)).toMatchObject({ code: 'INVALID_INPUT' });
      expect(getter).not.toHaveBeenCalled();
      expect(await error(STARTER, { a: 'x', b: 2, when: new Date() })).toMatchObject({ code: 'INVALID_INPUT' });
      expect(await error(STARTER, new (class Input {})())).toMatchObject({ code: 'INVALID_INPUT' });
    });
  });

  describe('limits', () => {
    it('input bytes', async () => {
      expect(await error(STARTER, JSON.stringify({ a: 'x'.repeat(8_000), b: 1 }))).toMatchObject({ code: 'INPUT_TOO_LARGE', message: 'Enter a JSON object of up to 8,000 bytes.' });
      expect(await error(STARTER, { a: 'x'.repeat(8_000), b: 1 })).toMatchObject({ code: 'INPUT_TOO_LARGE' });
      expect(await error(STARTER, { a: '€'.repeat(3_000), b: 1 })).toMatchObject({ code: 'INPUT_TOO_LARGE' });
      expect(await error(STARTER, { a: 'x', b: 1, list: new Array(100_000).fill(0) })).toMatchObject({ code: 'INPUT_TOO_LARGE' });
    });

    it('deeply nested input, as text (refused before JSON.parse) and as an object', async () => {
      expect(parseInput(`{"a":${'['.repeat(5_000)}${']'.repeat(5_000)}}`, { maxInputBytes: 64_000 })).toMatchObject({ ok: false, error: { code: 'INPUT_TOO_DEEP' } });
      let deep: unknown = 1;
      for (let i = 0; i < 100; i++) deep = { d: deep };
      expect(await error(STARTER, { a: 'x', b: 1, deep })).toMatchObject({ code: 'INPUT_TOO_DEEP' });
      let ok: unknown = 1;
      for (let i = 0; i < 14; i++) ok = { d: ok };
      expect((await run(STARTER, { a: 'x', b: 1, ok })).ok).toBe(true);
    });

    it('a cyclic input object is refused by the depth limit, not a stack overflow', async () => {
      const cyclic: Record<string, unknown> = { a: 'x', b: 1 };
      cyclic.self = cyclic;
      expect(await error(STARTER, cyclic)).toMatchObject({ code: 'INPUT_TOO_DEEP' });
    });

    it('huge strings: doubling a string is stopped at the value limit', async () => {
      const source = `export const main = (p: { s: string }) => {
        const a = p.s + p.s; const b = a + a; const c = b + b; const d = c + c; const e = d + d; const f = e + e;
        return f;
      };`;
      expect(await error(source, { s: 'x'.repeat(1_000) })).toMatchObject({ code: 'VALUE_TOO_LARGE', line: 2 });
      const template = 'export const main = (p: { s: string }) => { const a = `${p.s}${p.s}${p.s}${p.s}`; const b = `${a}${a}${a}${a}`; return `${b}${b}${b}${b}`; };';
      expect(await error(template, { s: 'y'.repeat(1_000) })).toMatchObject({ code: 'VALUE_TOO_LARGE' });
    });

    it('shared structure cannot blow up a value', async () => {
      const source = `export const main = (p: { s: string }) => {
        const a = [p.s, p.s]; const b = [a, a]; const c = [b, b]; const d = [c, c]; const e = [d, d]; const f = [e, e]; const g = [f, f];
        return g;
      };`;
      expect(await error(source, { s: 'z'.repeat(500) })).toMatchObject({ code: 'VALUE_TOO_LARGE' });
    });

    it('output bytes', async () => {
      expect(await error('export const main = (p: { s: string }) => p.s;', { s: 'x'.repeat(100) }, noPort, { maxOutputBytes: 50 })).toMatchObject({ code: 'OUTPUT_TOO_LARGE' });
    });

    it('the indented text never exceeds the output limit (falls back to compact JSON)', async () => {
      const source = `export const main = () => ({ a: { b: { c: { d: [${Array.from({ length: 30 }, (_, i) => i).join(', ')}] } } } });`;
      const result = await run(source, {}, noPort, { maxOutputBytes: 200 });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(200);
      expect(result.text).toBe(JSON.stringify(result.value));
    });

    it('evaluation steps', async () => {
      expect(await error('export const main = () => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];', {}, noPort, { maxSteps: 5 })).toMatchObject({ code: 'STEP_LIMIT' });
    });

    it('clamps limits to the hard ceilings and ignores invalid overrides', async () => {
      const big = { a: 'x'.repeat(70_000), b: 1 };
      expect(await error(STARTER, big, noPort, { maxInputBytes: 10_000_000 })).toMatchObject({ code: 'INPUT_TOO_LARGE' });
      expect((await run(STARTER, { a: 'x', b: 1 }, noPort, { maxSteps: -1, maxInputBytes: Number.NaN })).ok).toBe(true);
    });
  });

  describe('wall time and cancellation', () => {
    const hanging = (onCall?: () => void): ReadPort => ({
      describe: async () => SEARCH_STAFF,
      read: () => {
        onCall?.();
        return new Promise<ReadOutcome>(() => undefined);
      },
    });
    const READ = 'export const main = () => crewflow.read("search_staff");';

    it('times out a lookup that never answers (internal wall-time limit)', async () => {
      const result = await run(READ, {}, hanging(), { wallTimeMs: 30 });
      expect(result).toMatchObject({ ok: false, error: { code: 'TIMEOUT', message: 'This function timed out.' } });
    });

    it('honours a caller timeout signal (the function timeout) as TIMEOUT', async () => {
      expect(await error(READ, {}, hanging(), undefined, AbortSignal.timeout(30))).toMatchObject({ code: 'TIMEOUT' });
    });

    it('a caller abort while the lookup is pending is ABORTED, and the port sees the abort', async () => {
      const controller = new AbortController();
      let portSignal: AbortSignal | undefined;
      const port: ReadPort = {
        describe: async () => SEARCH_STAFF,
        read: (_n, _a, signal) => {
          portSignal = signal;
          setTimeout(() => controller.abort(), 5);
          return new Promise<ReadOutcome>(() => undefined);
        },
      };
      expect(await error(READ, {}, port, undefined, controller.signal)).toMatchObject({ code: 'ABORTED' });
      expect(portSignal?.aborted).toBe(true);
    });

    it('an abort raised inside the lookup stops the run', async () => {
      const controller = new AbortController();
      const port = fakePort([
        {
          spec: SEARCH_STAFF,
          run: () => {
            controller.abort();
            return { ok: true, data: { staff: [] } };
          },
        },
      ]);
      const result = await run(READ, {}, port, undefined, controller.signal);
      expect(result).toMatchObject({ ok: false, error: { code: 'ABORTED' }, stats: { readCalls: 1 } });
    });

    it('aborts mid-loop: an abort landing after the lookup answered is caught at the next step check', async () => {
      const controller = new AbortController();
      const port: ReadPort = {
        describe: async () => SEARCH_STAFF,
        // A bare promise (no async wrapper), settled from a timer, with the abort queued right behind the settlement.
        read: () =>
          new Promise<ReadOutcome>((resolve) => {
            setTimeout(() => {
              resolve({ ok: true, data: { staff: Array.from({ length: 50 }, (_, i) => ({ name: `P${i}` })) } });
              void Promise.resolve().then(() => controller.abort());
            }, 1);
          }),
      };
      const source = 'export const main = async () => { const r = await crewflow.read("search_staff"); const n = r.staff.length; return { n, again: n + 1 }; };';
      const result = await run(source, {}, port, undefined, controller.signal);
      expect(result).toMatchObject({ ok: false, error: { code: 'ABORTED' }, stats: { readCalls: 1 } });
    });

    it('the step loop checks the wall clock even with no lookup', async () => {
      let now = 0;
      const spy = jest.spyOn(performance, 'now').mockImplementation(() => (now += 1_000));
      try {
        const body = Array.from({ length: 40 }, (_, i) => String(i)).join(', ');
        expect(await error(`export const main = () => [${body}];`, {}, noPort, { wallTimeMs: 10_000 })).toMatchObject({ code: 'TIMEOUT' });
      } finally {
        spy.mockRestore();
      }
    });

    it('a caller timeout fires during pure computation, because evaluation yields to the event loop', async () => {
      const list = Array.from({ length: 1_000 }, (_, i) => i % 10);
      const result = await run('export const main = (p: { l: number[] }) => p.l.length;', { l: list }, noPort, undefined, AbortSignal.timeout(1));
      expect(result).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    });

    it('a port that aborts and then rejects leaves no unhandled rejection', async () => {
      const controller = new AbortController();
      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const port: ReadPort = {
          describe: () => {
            controller.abort();
            return new Promise((_resolve, reject) => setTimeout(() => reject(new Error('late failure')), 1));
          },
          read: async () => ({ ok: true, data: {} }),
        };
        expect(await error(READ, {}, port, undefined, controller.signal)).toMatchObject({ code: 'ABORTED' });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('an already-aborted signal does no work', async () => {
      const controller = new AbortController();
      controller.abort();
      const result = await run(READ, {}, staffPort(), undefined, controller.signal);
      expect(result).toMatchObject({ ok: false, error: { code: 'ABORTED' }, stats: { steps: 0, readCalls: 0 } });
    });
  });

  describe('entry points', () => {
    it('evaluate never rejects, even on a hand-made program or a broken port', async () => {
      const parsed = parse(STARTER);
      if (!parsed.ok) throw new Error('starter must parse');
      await expect(evaluate({} as never, {}, noPort)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
      await expect(evaluate(parsed.program, { a: 'x', b: 1 }, null as never)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
      const throwing: ReadPort = {
        describe: () => {
          throw new Error('boom /srv/app/secret.ts');
        },
        read: async () => ({ ok: true, data: {} }),
      };
      expect(await error(READ_SOURCE, {}, throwing)).toEqual(expect.objectContaining({ code: 'READ_FAILED', message: 'The lookup could not be completed. Try again.' }));
    });

    it('reports run statistics', async () => {
      const result = await run(STARTER, { a: 'x', b: 1 });
      expect(result.stats.steps).toBeGreaterThan(5);
      expect(result.stats.readCalls).toBe(0);
      expect(result.ok && result.outputBytes).toBe(Buffer.byteLength(JSON.stringify({ message: 'Hello, input: x and 1' })));
    });
  });
});

const READ_SOURCE = 'export const main = () => crewflow.read("search_staff");';
