import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { LogicFunctionRunnerModule } from '../logic-function-runner.module';
import { LogicFunctionRunnerService } from '../logic-function-runner.service';
import { auditSummary, previewText, publicFailure, redactMessage, sanitizeFailure, truncateUtf8 } from '../redaction';
import { RunnerError } from '../errors';
import { parse, runSource } from '../runner';
import { LOGIC_FUNCTION_RUNNER, RUNNER_ERROR_CODES, type ReadPort } from '../runner.contract';

const RUNNER_DIR = join(__dirname, '..');

/** Every runner source file (not tests). */
function runnerSources(): { file: string; text: string }[] {
  return readdirSync(RUNNER_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => ({ file: e.name, text: readFileSync(join(RUNNER_DIR, e.name), 'utf8') }));
}

const noPort: ReadPort = { describe: async () => null, read: async () => ({ ok: false, reason: 'not_permitted' }) };

describe('logic-function runner: security', () => {
  describe('source scan: no code execution, I/O or environment access', () => {
    const BANNED: [string, RegExp][] = [
      ['eval', /\beval\b/],
      ['Function constructor', /\bFunction\s*\(|\bnew\s+Function\b/],
      ['vm', /\bvm\b|node:vm/],
      ['child_process', /child_process/],
      ['worker code loading', /worker_threads|\bWorker\b|importScripts/],
      ['dynamic import / require', /\bimport\s*\(|\brequire\s*\(/],
      ['filesystem', /\bfs\b|node:fs|readFile|writeFile/],
      ['network', /\bnet\b|\bhttps?\b|\bfetch\b|XMLHttpRequest|WebSocket|\bdgram\b|\btls\b|\bdns\b/],
      ['process / environment', /\bprocess\b|process\.env/],
      ['global object', /\bglobalThis\b|\bglobal\b/],
      ['string timers', /set(?:Timeout|Interval|Immediate)\s*\(\s*['"`]/],
      ['prototype mutation', /setPrototypeOf|__defineGetter__|__defineSetter__|\.__proto__\s*=/],
      ['reflection', /\bReflect\.|\bProxy\b/],
    ];

    it('finds the runner sources', () => {
      const files = runnerSources().map((s) => s.file);
      expect(files).toEqual(expect.arrayContaining(['tokenizer.ts', 'parser.ts', 'interpreter.ts', 'values.ts', 'runner.contract.ts', 'logic-function-runner.service.ts']));
    });

    it.each(BANNED)('no %s', (_name, pattern) => {
      const hits = runnerSources()
        .flatMap(({ file, text }) => text.split('\n').map((line, i) => ({ file, line: i + 1, text: line })))
        .filter((l) => pattern.test(l.text));
      expect(hits).toEqual([]);
    });

    it('imports only runner-local files, @rab/shared and @nestjs/common', () => {
      const allowed = new Set(['@rab/shared', '@nestjs/common']);
      for (const { file, text } of runnerSources()) {
        for (const m of text.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+'([^']+)'/gm)) {
          const spec = m[1];
          const ok = allowed.has(spec) || (spec.startsWith('./') && !spec.includes('..'));
          if (!ok) throw new Error(`${file} imports ${spec}`);
        }
        expect(text).not.toMatch(/^\s*import\s+'/m);
      }
    });
  });

  describe('property tests (seeded)', () => {
    function rng(seed: number): () => number {
      let s = seed >>> 0;
      return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 2 ** 32;
      };
    }

    it('parse never throws and always returns a known error code, on random token soup', () => {
      const atoms = ['export', 'const', 'main', '=', '=>', '(', ')', '{', '}', '[', ']', 'params', ':', 'number', ';', ',', '.', '?.', '?', '+', '*', '-', '/', '===', '"x"', '`a${', '}`', '1', 'crewflow', 'read', 'return', '__proto__', '\\', '\n', '/*', '//', 'async', 'await', '...', '!', '&&', '??'];
      const next = rng(42);
      for (let i = 0; i < 800; i++) {
        const length = 1 + Math.floor(next() * 40);
        const source = Array.from({ length }, () => atoms[Math.floor(next() * atoms.length)]).join(next() < 0.5 ? ' ' : '');
        const result = parse(source);
        if (!result.ok) expect(RUNNER_ERROR_CODES).toContain(result.errors[0].code);
      }
    });

    it('parse never throws on random bytes', () => {
      const next = rng(7);
      for (let i = 0; i < 300; i++) {
        const source = 'export const main = () => ' + String.fromCharCode(...Array.from({ length: 30 }, () => Math.floor(next() * 0x3000)));
        expect(() => parse(source)).not.toThrow();
      }
    });

    it('integer arithmetic matches TypeScript', async () => {
      const next = rng(99);
      const int = () => Math.floor(next() * 2_000) - 1_000;
      for (let i = 0; i < 100; i++) {
        const [a, b, c, d] = [int(), int(), int(), int() || 1];
        const result = await runSource('export const main = (p: { a: number; b: number; c: number; d: number }) => p.a * p.b + p.c - p.a % p.d;', { a, b, c, d }, noPort);
        expect(result).toMatchObject({ ok: true, value: a * b + c - (a % d) });
      }
    });

    it('an input object comes back unchanged through params', async () => {
      const next = rng(5);
      const leaf = (): unknown => [null, true, false, Math.floor(next() * 1e6), `s${Math.floor(next() * 1e6)}`][Math.floor(next() * 5)];
      const tree = (depth: number): unknown => {
        if (depth === 0 || next() < 0.3) return leaf();
        if (next() < 0.5) return Array.from({ length: Math.floor(next() * 4) }, () => tree(depth - 1));
        return Object.fromEntries(Array.from({ length: Math.floor(next() * 4) }, (_, i) => [`k${i}`, tree(depth - 1)]));
      };
      for (let i = 0; i < 100; i++) {
        const input = { v: tree(5) };
        const result = await runSource('export const main = (p: object) => p;', input, noPort);
        expect(result).toMatchObject({ ok: true, value: JSON.parse(JSON.stringify(input)) });
      }
    });
  });

  describe('redaction', () => {
    it('strips stack frames, paths and secret-looking tokens, and bounds length', () => {
      const raw =
        'failed at C:\\srv\\app\\dist\\main.js and /srv/app/node_modules/pg/lib/client.js with postgres://user:hunter2@db:5432/x token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc and opaqueTokenQ7v2abcdefghijklmnopqrstuvwxyz Bearer abc.def\n    at Object.<anonymous> (/srv/app/x.js:1:1)';
      const out = redactMessage(raw);
      for (const secret of ['C:\\srv', '/srv/app', 'hunter2', 'eyJhbGci', 'opaqueTokenQ7v2', 'abc.def', 'Object.<anonymous>']) expect(out).not.toContain(secret);
      expect(redactMessage('x'.repeat(2_000)).length).toBeLessThanOrEqual(300);
      expect(redactMessage('line\u0000one\u2028two')).toBe('line one two');
      expect(redactMessage(undefined)).toBe('The function could not run. Try again.');
    });

    it('keeps the runner’s own messages intact', () => {
      for (const message of ['Use === instead of ==.', 'Unknown variable “x”.', 'Provide “query” as today, tomorrow or a date in YYYY-MM-DD format.', 'Close the comment with */.']) {
        expect(redactMessage(message)).toBe(message);
      }
    });

    it('turns any non-runner error into INTERNAL with the fixed message', () => {
      const err = new Error('ENOENT: open /etc/secret');
      expect(publicFailure(err)).toEqual({ code: 'INTERNAL', message: 'The function could not run. Try again.' });
      expect(publicFailure('string thrown')).toEqual({ code: 'INTERNAL', message: 'The function could not run. Try again.' });
      expect(publicFailure(new RunnerError('TYPE_ERROR', undefined, { line: 2, column: 3 }))).toEqual({ code: 'TYPE_ERROR', message: 'Choose a text or number field for this expression.', line: 2, column: 3 });
      const forged = Object.assign(new RunnerError('TYPE_ERROR'), { code: 'NOPE' });
      expect(publicFailure(forged).code).toBe('INTERNAL');
    });

    it('sanitizes a stored failure and never echoes an unknown code', () => {
      expect(sanitizeFailure({ code: 'BOGUS' as never, message: 'at /srv/x' })).toEqual({ code: 'INTERNAL', message: 'The function could not run. Try again.' });
      expect(sanitizeFailure({ code: 'TIMEOUT', message: 'This function timed out.', line: 1, column: 2 })).toEqual({ code: 'TIMEOUT', message: 'This function timed out.', line: 1, column: 2 });
      expect(sanitizeFailure({ code: 'READ_FAILED', message: 'relation "staff" does not exist; password=abc' })).toEqual({ code: 'READ_FAILED', message: 'The lookup could not be completed. Try again.' });
    });

    it('truncates on a code-point boundary', () => {
      expect(truncateUtf8('abc', 10)).toEqual({ text: 'abc', truncated: false });
      const cut = truncateUtf8('😀😀😀😀', 9);
      expect(cut.truncated).toBe(true);
      expect(cut.text).toBe('😀…');
      expect(Buffer.byteLength(cut.text)).toBeLessThanOrEqual(9);
    });

    it('audit summaries carry counters only, never input, output or messages', async () => {
      const ok = await runSource('export const main = (p: { secret: string }) => p.secret;', { secret: 'TOP-SECRET-VALUE' }, noPort);
      const failed = await runSource('export const main = (p: { secret: string }) => p.secret * 2;', { secret: 'TOP-SECRET-VALUE' }, noPort);
      for (const r of [ok, failed]) {
        const summary = auditSummary(r);
        expect(JSON.stringify(summary)).not.toContain('SECRET');
        expect(Object.keys(summary).sort()).toEqual(['durationMs', 'errorCode', 'outcome', 'outputBytes', 'readCalls', 'steps']);
      }
      expect(auditSummary(failed)).toMatchObject({ outcome: 'failure', errorCode: 'NOT_FINITE', outputBytes: null });
      expect(previewText(ok, 8)).toEqual({ text: 'TOP-S…', truncated: true });
    });
  });

  describe('Nest provider', () => {
    it('provides one runner, also bound to the execution port token (an alias of the same instance, no second runner)', () => {
      const meta = (key: string): unknown => (Reflect as unknown as { getMetadata(k: string, t: object): unknown }).getMetadata(key, LogicFunctionRunnerModule);
      expect(meta('providers')).toEqual([LogicFunctionRunnerService, { provide: LOGIC_FUNCTION_RUNNER, useExisting: LogicFunctionRunnerService }]);
      expect(meta('exports')).toEqual([LogicFunctionRunnerService, LOGIC_FUNCTION_RUNNER]);
    });

    it('runs the acceptance case', async () => {
      const service = new LogicFunctionRunnerService();
      const parsed = service.parse('export const main = async (params: { hours: number; rate: number }) => ({ gross: params.hours * params.rate });');
      expect(parsed.ok && parsed.program.parameters.map((p) => p.name)).toEqual(['hours', 'rate']);
      const input = service.parseInput('{"hours":8,"rate":14}');
      if (!parsed.ok || !input.ok) throw new Error('acceptance inputs must parse');
      expect(await service.evaluate(parsed.program, input.value, noPort)).toMatchObject({ ok: true, value: { gross: 112 } });
      expect(await service.run('export const main = (p: { hours: number; rate: number }) => p.hours * p.rate;', '{"hours":8,"rate":14}', noPort)).toMatchObject({ ok: true, value: 112, text: '112' });
    });
  });
});
