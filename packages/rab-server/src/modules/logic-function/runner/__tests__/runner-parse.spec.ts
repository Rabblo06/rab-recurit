import { parse } from '../runner';
import { RUNNER_ERROR_CODES, type RunnerErrorCode } from '../runner.contract';

/** The demo's starter source (LogicFunction.jsx), verbatim. */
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

function failure(source: string, limits?: Parameters<typeof parse>[1]): { code: RunnerErrorCode; message: string; line?: number } {
  const result = parse(source, limits);
  if (result.ok) throw new Error(`expected a parse failure for: ${source}`);
  expect(result.errors).toHaveLength(1);
  expect(RUNNER_ERROR_CODES).toContain(result.errors[0].code);
  return result.errors[0];
}

const expr = (body: string): string => `export const main = (params: { a: number; s: string; list: number[]; o: object }) => ${body};`;

describe('logic-function runner: parse', () => {
  it('accepts the demo starter and reports its typed parameters', () => {
    const result = parse(STARTER);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.program.paramName).toBe('params');
    expect(result.program.parameters).toEqual([
      { name: 'a', type: 'string', required: true, description: 'Input for a.' },
      { name: 'b', type: 'number', required: true, description: 'Input for b.' },
    ]);
    expect(result.program.readLookup).toBeNull();
  });

  it.each([
    ['arrow with expression body', 'export const main = async (params: { hours: number; rate: number }) => ({ gross: params.hours * params.rate });'],
    ['function declaration', 'export function main(params: { x: number }) { return params.x * 2 }'],
    ['async function declaration', 'export async function main(params: { x: number }): Promise<number> { return params.x }'],
    ['no parameter', 'export const main = () => 42;'],
    ['bare parameter', 'export const main = params => params;'],
    ['object and any annotations', 'export const main = (p: object) => p;'],
    ['optional fields, commas, arrays', 'export const main = (p: { a?: string, list: string[]; "quoted": boolean }) => p.a ?? "none";'],
    ['nested generic return type', 'export const main = (p: object): Promise<Array<Record<string, number>>> => 1;'],
    ['const annotations and destructuring alias', 'export const main = (p: { a: number }) => { const x: number = p.a; const { a: y } = p; return x + y; };'],
    ['comments everywhere', 'export /* c */ const main = (p: object) => { // c\n  return /* c */ 1; };'],
    ['template literal nesting', 'export const main = (p: { a: string }) => `x ${`y ${p.a}`} z`;'],
    ['hex, exponent and decimal numbers', 'export const main = () => [0x1f, 1e3, .5, 0b101, 0o7];'],
    ['optional chaining', 'export const main = (p: object) => p?.a?.["b"];'],
  ])('accepts %s', (_name, source) => {
    const result = parse(source);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
  });

  it('records the one lookup statically', () => {
    const result = parse('export const main = async (params: { query?: string }) => await crewflow.read("search_staff", params.query ?? "");');
    expect(result.ok && result.program.readLookup).toBe('search_staff');
  });

  describe('signature', () => {
    it.each([
      ['no export', 'const main = () => 1;'],
      ['default export', 'export default () => 1;'],
      ['wrong name', 'export const run = () => 1;'],
      ['two parameters', 'export const main = (a: object, b: object) => 1;'],
      ['generator', 'export function* main() { return 1 }'],
      ['two declarators', 'export const main = () => 1, other = 2;'],
      ['a second statement', 'export const main = () => 1; export const x = 2;'],
      ['function expression', 'export const main = function () { return 1 };'],
      ['destructured parameter', 'export const main = ({ a }: { a: number }) => a;'],
      ['default parameter', 'export const main = (p = {}) => p;'],
      ['import first', 'import x from "y"; export const main = () => 1;'],
    ])('rejects %s', (_name, source) => {
      expect(failure(source).code).toBe('INVALID_SIGNATURE');
    });

    it('rejects field types outside the demo set, naming the allowed ones', () => {
      const f = failure('export const main = (p: { a: Date }) => 1;');
      expect(f).toMatchObject({ code: 'INVALID_SIGNATURE', message: 'Use string, number, boolean, object or an array.' });
      expect(failure('export const main = (p: string) => 1;').message).toBe('Describe your input fields inline.');
    });
  });

  describe('unsupported constructs are named', () => {
    it.each<[string, string, RunnerErrorCode, RegExp]>([
      ['exponent', expr('params.a ** 2'), 'UNSUPPORTED_SYNTAX', /\*\* operator/],
      ['loose equality', expr('params.a == 1'), 'UNSUPPORTED_SYNTAX', /Use === instead of ==/],
      ['loose inequality', expr('params.a != 1'), 'UNSUPPORTED_SYNTAX', /Use !== instead/],
      ['method call', expr('params.s.toUpperCase()'), 'UNSUPPORTED_SYNTAX', /Calling “params\.s\.toUpperCase” is not supported/],
      ['global call', expr('params.list.map(params.a)'), 'UNSUPPORTED_SYNTAX', /Only crewflow\.read/],
      ['optional call', expr('params.o?.()'), 'UNSUPPORTED_SYNTAX', /Only crewflow\.read/],
      ['new', expr('new params.o()'), 'UNSUPPORTED_SYNTAX', /“new” is not supported/],
      ['typeof', expr('typeof params.a'), 'UNSUPPORTED_SYNTAX', /typeof/],
      ['void', expr('void 0'), 'UNSUPPORTED_SYNTAX', /void/],
      ['delete', expr('delete params.a'), 'UNSUPPORTED_SYNTAX', /delete/],
      ['increment', expr('params.a++'), 'UNSUPPORTED_SYNTAX', /Increment/],
      ['assignment', expr('params.a = 1'), 'UNSUPPORTED_SYNTAX', /Assignment is not supported/],
      ['compound assignment', expr('params.a += 1'), 'UNSUPPORTED_SYNTAX', /Assignment/],
      ['inner arrow function', expr('(x) => x'), 'UNSUPPORTED_SYNTAX', /Functions inside main/],
      ['inner bare arrow', expr('x => x'), 'UNSUPPORTED_SYNTAX', /Functions inside main/],
      ['array spread', expr('[...params.list]'), 'UNSUPPORTED_SYNTAX', /Spread/],
      ['object spread', expr('({ ...params })'), 'UNSUPPORTED_SYNTAX', /Spread/],
      ['regular expression', expr('/ab+/'), 'UNSUPPORTED_SYNTAX', /Regular expressions/],
      ['this', expr('this'), 'UNSUPPORTED_SYNTAX', /“this”/],
      ['in operator', expr('"a" in params'), 'UNSUPPORTED_SYNTAX', /“in” operator/],
      ['instanceof', expr('params instanceof params.o'), 'UNSUPPORTED_SYNTAX', /instanceof/],
      ['type assertion', expr('params.a as number'), 'UNSUPPORTED_SYNTAX', /Type assertions/],
      ['satisfies', expr('params satisfies object'), 'UNSUPPORTED_SYNTAX', /satisfies/],
      ['non-null assertion', expr('params.o!.x'), 'UNSUPPORTED_SYNTAX', /Non-null/],
      ['tagged template', expr('params.s`x`'), 'UNSUPPORTED_SYNTAX', /Tagged templates/],
      ['bitwise', expr('params.a & 1'), 'UNSUPPORTED_SYNTAX', /Bitwise/],
      ['shift', expr('params.a << 1'), 'UNSUPPORTED_SYNTAX', /Bitwise/],
      ['unary plus', expr('+params.s'), 'UNSUPPORTED_SYNTAX', /Unary \+/],
      ['comma expression', expr('(params.a, params.s)'), 'UNSUPPORTED_SYNTAX', /Comma/],
      ['dynamic import', expr('import("fs")'), 'UNSUPPORTED_SYNTAX', /Imports/],
      ['computed object key', expr('({ [params.s]: 1 })'), 'UNSUPPORTED_SYNTAX', /named fields/],
      ['numeric object key', expr('({ 1: 2 })'), 'UNSUPPORTED_SYNTAX', /named fields/],
      ['object method', expr('({ f() { return 1 } })'), 'UNSUPPORTED_SYNTAX', /Methods/],
      ['getter', expr('({ get x() { return 1 } })'), 'UNSUPPORTED_SYNTAX', /Methods/],
      ['array hole', expr('[1,,2]'), 'UNSUPPORTED_SYNTAX', /Empty array slots/],
      ['bigint literal', expr('10n'), 'UNSUPPORTED_SYNTAX', /BigInt/],
      ['numeric separator', expr('1_000'), 'UNSUPPORTED_SYNTAX', /separators/],
      ['class', expr('class {}'), 'UNSUPPORTED_SYNTAX', /Classes/],
      ['mixing ?? and ||', expr('params.a ?? 1 || 2'), 'SYNTAX_ERROR', /parentheses/],
    ])('%s', (_name, source, code, message) => {
      const f = failure(source);
      expect(f.code).toBe(code);
      expect(f.message).toMatch(message);
      expect(f.line).toBe(1);
    });

    it.each<[string, string, RegExp]>([
      ['let', 'let x = 1; return x;', /“let” is not supported/],
      ['var', 'var x = 1; return x;', /“var” is not supported/],
      ['if', 'if (p.a) { return 1 } return 2;', /“if” statements/],
      ['for', 'for (const x of p.list) {} return 1;', /Loops/],
      ['while', 'while (true) {} return 1;', /Loops/],
      ['try', 'try { return 1 } catch {} ', /“try”/],
      ['throw', 'throw p;', /“throw”/],
      ['inner function', 'function f() { return 1 } return 1;', /Functions inside main/],
      ['expression statement', 'p.a; return 1;', /Use const variables followed by a return statement/],
      ['statement after return', 'return 1; const x = 2;', /Return must be the last statement/],
      ['array destructuring', 'const [x] = p.list; return x;', /Array destructuring/],
      ['nested destructuring', 'const { o: { x } } = p; return x;', /Nested destructuring/],
      ['default value', 'const { a = 1 } = p; return a;', /Default values/],
      ['rest pattern', 'const { ...rest } = p; return rest;', /Rest patterns/],
    ])('statement: %s', (_name, body, message) => {
      const f = failure(`export const main = (p: { a: number; list: number[]; o: object }) => {\n  ${body}\n};`);
      expect(f.code).toBe('UNSUPPORTED_SYNTAX');
      expect(f.message).toMatch(message);
      expect(f.line).toBe(2);
    });

    it.each([
      ['missing return', 'export const main = () => { const x = 1; };', /End your function with a return statement/],
      ['bare return', 'export const main = () => { return; };', /Return a value/],
      ['value on the next line', 'export const main = () => { return\n 1; };', /same line as return/],
      ['unterminated string', 'export const main = () => "abc;', /Close the text/],
      ['unterminated template', 'export const main = () => `abc;', /Close the template/],
      ['unterminated comment', 'export const main = () => 1; /* x', /Close the comment/],
      ['legacy octal', 'export const main = () => 012;', /cannot start with 0/],
      ['stray character', 'export const main = () => 1 ¤ 2;', /Unexpected character/],
      ['non-ASCII name', 'export const main = (p: object) => { const café = 1; return café; };', /letters A to Z/],
      ['missing value', 'export const main = () => 1 +;', /Expected a value|Unexpected/],
      ['empty substitution', 'export const main = () => `${}`;', /Put a value inside/],
    ])('syntax: %s', (_name, source, message) => {
      const f = failure(source);
      expect(f.code).toBe('SYNTAX_ERROR');
      expect(f.message).toMatch(message);
    });
  });

  describe('names', () => {
    it('reports an unknown variable by name, including globals', () => {
      for (const name of ['eval', 'Function', 'globalThis', 'process', 'require', 'Math', 'undefined', 'window', 'x']) {
        const f = failure(expr(`${name}`));
        expect(f).toMatchObject({ code: 'UNKNOWN_VARIABLE', message: `Unknown variable “${name}”.` });
      }
      expect(failure(expr('process.env.SECRET')).code).toBe('UNKNOWN_VARIABLE');
    });

    it('scopes a const after its own initializer, as JavaScript does', () => {
      expect(failure('export const main = () => { const x = x; return x; };').code).toBe('UNKNOWN_VARIABLE');
    });

    it('rejects duplicate and reserved names', () => {
      expect(failure('export const main = (p: object) => { const p = 1; return p; };').code).toBe('DUPLICATE_NAME');
      expect(failure('export const main = () => { const a = 1; const a = 2; return a; };').code).toBe('DUPLICATE_NAME');
      expect(failure('export const main = () => { const crewflow = 1; return crewflow; };').code).toBe('DUPLICATE_NAME');
      expect(failure('export const main = (p: { a: string; a: number }) => 1;').code).toBe('DUPLICATE_NAME');
      expect(failure('export const main = () => { const if = 1; return 1; };').code).toBe('SYNTAX_ERROR');
    });
  });

  describe('crewflow.read', () => {
    it.each([
      ['a read nested in the argument', 'export const main = () => crewflow.read("a", crewflow.read("b"));', /one crewflow\.read call/],
      ['a read nested in an object argument', 'export const main = () => crewflow.read("a", { q: crewflow.read("b") });', /one crewflow\.read call/],
      ['a read nested in a template argument', 'export const main = () => crewflow.read("a", `${crewflow.read("b")}`);', /one crewflow\.read call/],
      ['a second read','export const main = async () => ({ a: await crewflow.read("x"), b: await crewflow.read("y") });', /one crewflow\.read call/],
      ['another method', 'export const main = () => crewflow.write("x");', /crewflow\.write is not available/],
      ['no action name', 'export const main = () => crewflow.read();', /Name the action as text/],
      ['a computed action name', 'export const main = (p: { s: string }) => crewflow.read(p.s);', /Name the action as text/],
      ['a template action name', 'export const main = () => crewflow.read(`x`);', /Name the action as text/],
      ['a malformed action name', 'export const main = () => crewflow.read("DROP TABLE");', /available action name/],
      ['three arguments', 'export const main = () => crewflow.read("x", 1, 2);', /at most one value/],
      ['optional member', 'export const main = () => crewflow?.read("x");', /one crewflow\.read call/],
      ['computed member', 'export const main = () => crewflow["read"]("x");', /one crewflow\.read call/],
    ])('rejects %s', (_name, source, message) => {
      const f = failure(source);
      expect(f.code).toBe('INVALID_READ');
      expect(f.message).toMatch(message);
    });

    it('treats a bare crewflow as an unknown variable', () => {
      expect(failure('export const main = () => crewflow;').code).toBe('UNKNOWN_VARIABLE');
    });
  });

  describe('forbidden property names (prototype access)', () => {
    it.each([
      ['dot access', expr('params.__proto__')],
      ['constructor', expr('params.s.constructor')],
      ['prototype', expr('params.o.prototype')],
      ['string key', expr('params["__proto__"]')],
      ['optional chain', expr('params?.constructor')],
      ['object literal key', expr('({ __proto__: params })')],
      ['quoted object literal key', expr('({ "constructor": 1 })')],
      ['destructuring', 'export const main = (p: object) => { const { constructor } = p; return 1; };'],
      ['destructuring alias', 'export const main = (p: object) => { const { __proto__: x } = p; return 1; };'],
      ['parameter field', 'export const main = (p: { __proto__: string }) => 1;'],
    ])('%s', (_name, source) => {
      expect(failure(source).code).toBe('FORBIDDEN_PROPERTY');
    });
  });

  describe('limits', () => {
    it('source bytes, counted in UTF-8', () => {
      expect(failure(`export const main = () => 1; // ${'x'.repeat(8_000)}`)).toMatchObject({ code: 'SOURCE_TOO_LARGE', message: 'Keep the function under 8,000 bytes.' });
      // 2,700 three-byte characters: under 8,000 UTF-16 units, over 8,000 bytes.
      expect(failure(`export const main = () => 1; // ${'€'.repeat(2_700)}`).code).toBe('SOURCE_TOO_LARGE');
      expect(failure('export const main = () => 1;', { maxSourceBytes: 10 }).code).toBe('SOURCE_TOO_LARGE');
    });

    it('expression nodes (the demo limit, 220)', () => {
      const wide = `[${Array.from({ length: 221 }, () => '1').join(', ')}]`;
      expect(failure(`export const main = () => ${wide};`).code).toBe('TOO_COMPLEX');
      expect(parse(`export const main = () => [${Array.from({ length: 200 }, () => '1').join(', ')}];`).ok).toBe(true);
    });

    it.each([
      ['parentheses', `${'('.repeat(100)}1${')'.repeat(100)}`],
      ['unary chain', `${'!'.repeat(100)}true`],
      ['nested arrays', `${'['.repeat(100)}1${']'.repeat(100)}`],
      ['nested objects', `${'({ a: '.repeat(1)}${'{ a: '.repeat(99)}1${' }'.repeat(99)} })`],
      ['nested templates', `${'`${'.repeat(80)}1${'}`'.repeat(80)}`],
      ['long left-deep chain', Array.from({ length: 100 }, () => '1').join(' + ')],
      ['nested conditionals', `${'true ? '.repeat(100)}1${' : 2'.repeat(100)}`],
    ])('nesting depth: %s', (_name, body) => {
      expect(failure(`export const main = () => ${body};`).code).toBe('TOO_DEEP');
    });

    it('a deep type annotation is bounded too', () => {
      expect(failure(`export const main = (p: object): ${'Array<'.repeat(100)}number${'>'.repeat(100)} => 1;`).code).toBe('TOO_DEEP');
    });

    it('never throws on hostile input: a huge unbalanced bracket run', () => {
      const result = parse(`export const main = () => ${'['.repeat(7_900)}`);
      expect(result.ok).toBe(false);
    });

    it('rejects a non-string source', () => {
      expect(failure(42 as unknown as string).code).toBe('INVALID_SIGNATURE');
    });
  });
});
