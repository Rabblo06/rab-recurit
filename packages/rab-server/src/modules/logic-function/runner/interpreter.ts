import { addPence, multiplyPence, subtractPence } from '@rab/shared';

import type { BinaryOperator, Expression, Position, Program, Read } from './ast';
import { fail, quote, RunnerError } from './errors';
import { formatCount, resolveLimits, utf8Length } from './limits';
import { publicFailure } from './redaction';
import type { Limits, ReadArgs, ReadLookupSpec, ReadParamSpec, ReadPort, RunnerErrorCode, RunResult, RunStats } from './runner.contract';
import { cloneUntrusted, FORBIDDEN_KEYS, hasOwn, isRec, measure, type Meter, Money, newRec, toJson, type Value } from './values';

type Env = Map<string, Value>;

const PARAM_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'date']);
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const INDEX = /^(?:0|[1-9][0-9]{0,8})$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isTimeoutReason(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError';
}

function truthy(v: Value): boolean {
  if (v instanceof Money) return v.pence !== 0;
  if (typeof v === 'object' && v !== null) return true;
  return Boolean(v);
}

function isComposite(v: Value): boolean {
  return Array.isArray(v) || isRec(v);
}

function kindOf(v: Value): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (v instanceof Money) return 'money';
  if (isRec(v)) return 'object';
  return typeof v;
}

/** Own-property read with the demo's semantics: never throws, never reaches a prototype. */
function member(obj: Value, key: string): Value {
  if (FORBIDDEN_KEYS.has(key)) return undefined;
  if (typeof obj === 'string') {
    if (key === 'length') return obj.length;
    if (INDEX.test(key)) {
      const i = Number(key);
      return i < obj.length ? obj.charAt(i) : undefined;
    }
    return undefined;
  }
  if (Array.isArray(obj)) {
    if (key === 'length') return obj.length;
    if (INDEX.test(key)) {
      const i = Number(key);
      return i < obj.length ? obj[i] : undefined;
    }
    return undefined;
  }
  if (isRec(obj)) return hasOwn(obj, key) ? obj[key] : undefined;
  return undefined;
}

/**
 * Evaluation yields to the event loop (a macrotask) every this many steps, so a caller's timer-based AbortSignal and
 * the internal wall-time timer can fire during pure computation, and a run never blocks the loop for long.
 */
const YIELD_EVERY_STEPS = 500;

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

class Runtime implements Meter {
  steps = 0;
  /** Port reads actually issued (audited). */
  readCalls = 0;
  private readUsed = false;
  private lastYield = 0;
  private readonly start = performance.now();
  private readonly controller = new AbortController();
  private abortCode: RunnerErrorCode | null = null;

  constructor(
    readonly limits: Limits,
    private readonly port: ReadPort,
  ) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  abort(code: 'TIMEOUT' | 'ABORTED'): void {
    if (this.abortCode) return;
    this.abortCode = code;
    this.controller.abort();
  }

  elapsedMs(): number {
    return performance.now() - this.start;
  }

  stats(): RunStats {
    return { steps: this.steps, durationMs: Math.round(this.elapsedMs()), readCalls: this.readCalls };
  }

  private abortError(): RunnerError {
    return new RunnerError(this.abortCode ?? 'ABORTED');
  }

  /** Abort and wall-clock check; runs on every step. */
  check(): void {
    if (this.controller.signal.aborted) throw this.abortError();
    if (this.elapsedMs() > this.limits.wallTimeMs) {
      this.abort('TIMEOUT');
      throw this.abortError();
    }
  }

  tick(count = 1): void {
    this.steps += count;
    if (this.steps > this.limits.maxSteps) fail('STEP_LIMIT', `The function did too much work (more than ${formatCount(this.limits.maxSteps)} steps). Simplify it.`);
    this.check();
  }

  // ---- input ---------------------------------------------------------------------------------------------------

  prepareInput(program: Program, input: unknown): Value {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_INPUT');
    const rec = cloneUntrusted(input, {
      maxBytes: this.limits.maxInputBytes,
      maxDepth: this.limits.maxJsonDepth,
      tooLarge: 'INPUT_TOO_LARGE',
      tooDeep: 'INPUT_TOO_DEEP',
      invalid: 'INVALID_INPUT',
      tooLargeMessage: `Enter a JSON object of up to ${formatCount(this.limits.maxInputBytes)} bytes.`,
      tooDeepMessage: `Nest the input at most ${formatCount(this.limits.maxJsonDepth)} levels deep.`,
      invalidMessage: 'Use plain JSON values in the input.',
      forbiddenKey: 'refuse',
      meter: this,
    }) as Value;
    if (!isRec(rec)) fail('INVALID_INPUT');
    for (const p of program.parameters) {
      const val = hasOwn(rec, p.name) ? rec[p.name] : undefined;
      if (val === undefined && !p.required) continue;
      if (kindOf(val) !== p.type) fail('INVALID_PARAMETER', `Provide ${quote(p.name)} as ${p.type}.`);
    }
    return rec;
  }

  // ---- evaluation ------------------------------------------------------------------------------------------------

  private bound<T extends Value>(v: T, pos: Position): T {
    try {
      measure(v, this.limits.maxValueBytes, this.limits.maxJsonDepth, this, 'VALUE_TOO_LARGE', `A value is larger than ${formatCount(this.limits.maxValueBytes)} bytes. Use fewer or shorter fields.`);
    } catch (e) {
      if (e instanceof RunnerError && !e.pos) throw new RunnerError(e.code, e.message, pos);
      throw e;
    }
    return v;
  }

  private str(s: string, pos: Position): string {
    if (s.length > this.limits.maxValueBytes || utf8Length(s) > this.limits.maxValueBytes) {
      fail('VALUE_TOO_LARGE', `Text is longer than ${formatCount(this.limits.maxValueBytes)} bytes. Use shorter values.`, pos);
    }
    return s;
  }

  private num(n: number, pos: Position): number {
    if (!Number.isFinite(n)) fail('NOT_FINITE', undefined, pos);
    return n;
  }

  private money(pence: number, pos: Position): Money {
    if (!Number.isSafeInteger(pence)) fail('MONEY_ERROR', 'The amount is too large.', pos);
    return new Money(pence);
  }

  private text(v: Value, pos: Position): string {
    if (isComposite(v)) fail('TYPE_ERROR', undefined, pos);
    if (v instanceof Money) return v.format();
    return String(v);
  }

  private key(v: Value, pos: Position): string {
    let key: string;
    if (typeof v === 'string') key = v;
    else if (typeof v === 'number' && Number.isFinite(v)) key = String(v);
    else fail('TYPE_ERROR', 'Use a text or number key inside [ ].', pos);
    if (FORBIDDEN_KEYS.has(key)) fail('FORBIDDEN_PROPERTY', `The field name ${quote(key)} is not allowed.`, pos);
    return key;
  }

  async visit(n: Expression, env: Env): Promise<Value> {
    if (this.steps - this.lastYield >= YIELD_EVERY_STEPS) {
      this.lastYield = this.steps;
      await yieldToEventLoop();
      this.check();
    }
    this.tick();
    switch (n.type) {
      case 'String':
      case 'Number':
      case 'Boolean':
        return n.value;
      case 'Null':
        return null;
      case 'Identifier':
        if (!env.has(n.name)) fail('UNKNOWN_VARIABLE', `Unknown variable ${quote(n.name)}.`, n.pos);
        return env.get(n.name);
      case 'Member': {
        const obj = await this.visit(n.object, env);
        const key = n.property !== null ? n.property : this.key(n.computed ? await this.visit(n.computed, env) : undefined, n.pos);
        if (FORBIDDEN_KEYS.has(key)) fail('FORBIDDEN_PROPERTY', `The field name ${quote(key)} is not allowed.`, n.pos);
        return member(obj, key);
      }
      case 'Object': {
        const rec = newRec();
        for (const entry of n.entries) {
          if (FORBIDDEN_KEYS.has(entry.key)) fail('FORBIDDEN_PROPERTY', `The field name ${quote(entry.key)} is not allowed.`, n.pos);
          rec[entry.key] = await this.visit(entry.value, env);
        }
        return this.bound(rec, n.pos);
      }
      case 'Array': {
        const out: Value[] = [];
        for (const element of n.elements) out.push(await this.visit(element, env));
        return this.bound(out, n.pos);
      }
      case 'Template': {
        let s = n.quasis[0] ?? '';
        for (let i = 0; i < n.expressions.length; i++) {
          s += this.text(await this.visit(n.expressions[i], env), n.expressions[i].pos) + (n.quasis[i + 1] ?? '');
          if (s.length > this.limits.maxValueBytes) this.str(s, n.pos);
        }
        return this.str(s, n.pos);
      }
      case 'Conditional':
        return truthy(await this.visit(n.test, env)) ? this.visit(n.consequent, env) : this.visit(n.alternate, env);
      case 'Logical': {
        const left = await this.visit(n.left, env);
        if (n.operator === '&&') return truthy(left) ? this.visit(n.right, env) : left;
        if (n.operator === '||') return truthy(left) ? left : this.visit(n.right, env);
        return left === null || left === undefined ? this.visit(n.right, env) : left;
      }
      case 'Unary': {
        const v = await this.visit(n.argument, env);
        if (n.operator === '!') return !truthy(v);
        if (isComposite(v)) fail('TYPE_ERROR', undefined, n.pos);
        if (v instanceof Money) return this.money(subtractPence(0, v.pence), n.pos);
        return this.num(-Number(v), n.pos);
      }
      case 'Binary':
        return this.binary(n.operator, await this.visit(n.left, env), await this.visit(n.right, env), n.pos);
      case 'Read':
        return this.read(n, env);
      default:
        return fail('UNSUPPORTED_SYNTAX', undefined, (n as { pos?: Position }).pos);
    }
  }

  private binary(op: BinaryOperator, a: Value, b: Value, pos: Position): Value {
    if (isComposite(a) || isComposite(b)) fail('TYPE_ERROR', undefined, pos);
    if (a instanceof Money || b instanceof Money) return this.moneyBinary(op, a, b, pos);
    const sa = a as string | number | boolean | null | undefined;
    const sb = b as string | number | boolean | null | undefined;
    switch (op) {
      case '+':
        if (typeof sa === 'string' || typeof sb === 'string') return this.str(String(sa) + String(sb), pos);
        return this.num(Number(sa) + Number(sb), pos);
      case '-':
        return this.num(Number(sa) - Number(sb), pos);
      case '*':
        return this.num(Number(sa) * Number(sb), pos);
      case '/':
        return this.num(Number(sa) / Number(sb), pos);
      case '%':
        return this.num(Number(sa) % Number(sb), pos);
      case '===':
        return sa === sb;
      case '!==':
        return sa !== sb;
      default: {
        let order: number;
        if (typeof sa === 'string' && typeof sb === 'string') order = sa < sb ? -1 : sa > sb ? 1 : 0;
        else {
          const x = Number(sa);
          const y = Number(sb);
          if (Number.isNaN(x) || Number.isNaN(y)) return false;
          order = x < y ? -1 : x > y ? 1 : 0;
        }
        if (op === '<') return order < 0;
        if (op === '>') return order > 0;
        if (op === '<=') return order <= 0;
        return order >= 0;
      }
    }
  }

  /**
   * Money is integer pence and only combines exactly: money ± money, money × whole number, comparisons between money.
   * Division, remainder and fractional multipliers would need a rounding rule, which is a payroll business rule this
   * runner does not invent (CLAUDE.md); they are refused.
   */
  private moneyBinary(op: BinaryOperator, a: Value, b: Value, pos: Position): Value {
    const am = a instanceof Money ? a : null;
    const bm = b instanceof Money ? b : null;
    switch (op) {
      case '+':
        if (am && bm) return this.money(addPence(am.pence, bm.pence), pos);
        if (typeof a === 'string' || typeof b === 'string') return this.str(this.text(a, pos) + this.text(b, pos), pos);
        return fail('MONEY_ERROR', 'Add money only to money.', pos);
      case '-':
        if (am && bm) return this.money(subtractPence(am.pence, bm.pence), pos);
        return fail('MONEY_ERROR', 'Subtract money only from money.', pos);
      case '*': {
        const m = am ?? bm;
        const factor = am ? b : a;
        if (m && typeof factor === 'number' && Number.isSafeInteger(factor)) return this.money(multiplyPence(m.pence, factor), pos);
        return fail('MONEY_ERROR', 'Multiply money only by a whole number. Rounding money is not supported in functions.', pos);
      }
      case '/':
      case '%':
        return fail('MONEY_ERROR', 'Money cannot be divided in a function, because that needs a rounding rule.', pos);
      case '===':
        return !!am && !!bm && am.pence === bm.pence;
      case '!==':
        return !(am && bm && am.pence === bm.pence);
      default: {
        if (!am || !bm) return fail('MONEY_ERROR', 'Compare money only with money.', pos);
        if (op === '<') return am.pence < bm.pence;
        if (op === '>') return am.pence > bm.pence;
        if (op === '<=') return am.pence <= bm.pence;
        return am.pence >= bm.pence;
      }
    }
  }

  // ---- the read port ---------------------------------------------------------------------------------------------

  /** Awaits a port call, racing it against cancellation. A rejection is READ_FAILED; its message is never used. */
  private async guarded<T>(call: () => Promise<T>, pos: Position): Promise<T> {
    this.check();
    let pending: Promise<T>;
    try {
      pending = Promise.resolve(call());
    } catch {
      return fail('READ_FAILED', undefined, pos);
    }
    const signal = this.controller.signal;
    const result = await new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(this.abortError());
      // Handlers go on first, so a port promise that rejects after an abort is never an unhandled rejection.
      pending.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        () => {
          signal.removeEventListener('abort', onAbort);
          reject(new RunnerError('READ_FAILED', undefined, pos));
        },
      );
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    });
    this.check();
    return result;
  }

  private async read(n: Read, env: Env): Promise<Value> {
    if (this.readUsed) fail('INVALID_READ', 'Use one crewflow.read call per function.', n.pos);
    this.readUsed = true;
    const arg = n.argument ? await this.visit(n.argument, env) : undefined;
    const described = await this.guarded(() => this.port.describe(n.lookup, this.signal), n.pos);
    if (described === null || described === undefined) fail('READ_NOT_PERMITTED', undefined, n.pos);
    const spec = checkSpec(described, n.lookup, n.pos);
    const args = this.args(spec, arg, n.pos);
    this.readCalls++;
    const outcome = (await this.guarded(() => this.port.read(n.lookup, args, this.signal), n.pos)) as unknown;
    if (typeof outcome !== 'object' || outcome === null) fail('READ_FAILED', undefined, n.pos);
    const ok = (outcome as { ok?: unknown }).ok;
    if (ok === false) {
      const reason = (outcome as { reason?: unknown }).reason;
      if (reason === 'not_permitted') fail('READ_NOT_PERMITTED', undefined, n.pos);
      if (reason === 'invalid_argument') fail('READ_INVALID_ARGUMENT', undefined, n.pos);
      fail('READ_FAILED', undefined, n.pos);
    }
    if (ok !== true) fail('READ_FAILED', undefined, n.pos);
    const data = (outcome as { data?: unknown }).data;
    let result: Value;
    try {
      result = cloneUntrusted(data, {
        maxBytes: this.limits.maxReadResultBytes,
        maxDepth: this.limits.maxJsonDepth,
        tooLarge: 'VALUE_TOO_LARGE',
        tooDeep: 'READ_FAILED',
        invalid: 'READ_FAILED',
        tooLargeMessage: 'The lookup returned too much data. Narrow the filter.',
        tooDeepMessage: 'The lookup could not be completed. Try again.',
        invalidMessage: 'The lookup could not be completed. Try again.',
        fields: new Set(spec.fields),
        penceFields: new Set(spec.penceFields ?? []),
        forbiddenKey: 'drop',
        meter: this,
      });
    } catch (e) {
      if (e instanceof RunnerError && !e.pos) throw new RunnerError(e.code, e.message, n.pos);
      throw e;
    }
    // Only objects can be projected to the field allow-list: a scalar or a list of scalars is refused, not passed on.
    if (!(isRec(result) || (Array.isArray(result) && result.every(isRec)))) fail('READ_FAILED', undefined, n.pos);
    return result;
  }

  private args(spec: ReadLookupSpec, arg: Value, pos: Position): ReadArgs {
    const out = Object.create(null) as Record<string, string | number | boolean>;
    const byName = new Map(spec.params.map((p) => [p.name, p]));
    if (arg === undefined || arg === null || arg === '') {
      // No filter: the demo passes '' for "all".
    } else if (isRec(arg)) {
      for (const key of Object.keys(arg)) {
        const value = arg[key];
        if (value === undefined) continue;
        const param = byName.get(key);
        if (!param) fail('READ_INVALID_ARGUMENT', `${quote(key)} is not an input of ${spec.name}.`, pos);
        out[key] = this.argValue(param, value, pos);
      }
    } else if (Array.isArray(arg) || arg instanceof Money) {
      fail('READ_INVALID_ARGUMENT', 'Pass crewflow.read text, a number, or an object of named inputs.', pos);
    } else {
      const primary = spec.primaryParam ?? spec.params[0]?.name;
      const param = primary === undefined ? undefined : byName.get(primary);
      if (!param) fail('READ_INVALID_ARGUMENT', `${spec.name} takes no input.`, pos);
      out[param.name] = this.argValue(param, arg, pos);
    }
    for (const p of spec.params) {
      if (p.required && !Object.prototype.hasOwnProperty.call(out, p.name)) fail('READ_INVALID_ARGUMENT', `Provide ${quote(p.name)} to ${spec.name}.`, pos);
    }
    return Object.freeze(out);
  }

  private argValue(p: ReadParamSpec, v: Value, pos: Position): string | number | boolean {
    const name = quote(p.name);
    switch (p.type) {
      case 'string': {
        if (typeof v !== 'string') return fail('READ_INVALID_ARGUMENT', `Provide ${name} as text.`, pos);
        const max = Math.min(p.maxLength ?? Infinity, this.limits.maxReadArgChars);
        if (v.length > max) fail('READ_INVALID_ARGUMENT', `Keep ${name} under ${formatCount(max)} characters.`, pos);
        return v;
      }
      case 'number':
        if (typeof v !== 'number' || !Number.isFinite(v)) return fail('READ_INVALID_ARGUMENT', `Provide ${name} as a number.`, pos);
        return v;
      case 'integer':
        if (typeof v !== 'number' || !Number.isSafeInteger(v)) return fail('READ_INVALID_ARGUMENT', `Provide ${name} as a whole number.`, pos);
        return v;
      case 'boolean':
        if (typeof v !== 'boolean') return fail('READ_INVALID_ARGUMENT', `Provide ${name} as true or false.`, pos);
        return v;
      case 'date': {
        const message = `Provide ${name} as today, tomorrow or a date in YYYY-MM-DD format.`;
        if (typeof v !== 'string') return fail('READ_INVALID_ARGUMENT', message, pos);
        const text = v.trim().toLowerCase();
        if (text === 'today' || text === 'tomorrow') return text;
        const m = ISO_DATE.exec(text);
        if (!m) return fail('READ_INVALID_ARGUMENT', message, pos);
        const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
        const date = new Date(Date.UTC(y, mo - 1, d));
        if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return fail('READ_INVALID_ARGUMENT', message, pos);
        return text;
      }
      default:
        return fail('READ_FAILED', undefined, pos);
    }
  }
}

/** Validates a spec the port returned (it is server code, but a malformed spec must fail closed, not widen access). */
function checkSpec(raw: unknown, lookup: string, pos: Position): ReadLookupSpec {
  const bad = (): never => fail('READ_FAILED', undefined, pos);
  if (typeof raw !== 'object' || raw === null) return bad();
  const spec = raw as Partial<ReadLookupSpec>;
  if (spec.name !== lookup || !Array.isArray(spec.params) || !Array.isArray(spec.fields)) return bad();
  const names = new Set<string>();
  const params: ReadParamSpec[] = [];
  for (const p of spec.params as unknown[]) {
    if (typeof p !== 'object' || p === null) return bad();
    const { name, type, required, maxLength } = p as Partial<ReadParamSpec>;
    if (typeof name !== 'string' || !PARAM_NAME.test(name) || FORBIDDEN_KEYS.has(name) || names.has(name)) return bad();
    if (typeof type !== 'string' || !PARAM_TYPES.has(type) || typeof required !== 'boolean') return bad();
    if (maxLength !== undefined && (typeof maxLength !== 'number' || !Number.isSafeInteger(maxLength) || maxLength < 0)) return bad();
    names.add(name);
    params.push({ name, type, required, ...(maxLength !== undefined ? { maxLength } : {}) });
  }
  const strings = (list: unknown): string[] => {
    if (!Array.isArray(list)) return bad();
    return list.map((f) => (typeof f === 'string' && f.length > 0 && !FORBIDDEN_KEYS.has(f) ? f : bad()));
  };
  const fields = strings(spec.fields);
  const penceFields = spec.penceFields === undefined ? [] : strings(spec.penceFields);
  if (spec.primaryParam !== undefined && (typeof spec.primaryParam !== 'string' || !names.has(spec.primaryParam))) return bad();
  return { name: lookup, params, fields, penceFields, ...(spec.primaryParam !== undefined ? { primaryParam: spec.primaryParam } : {}) };
}

/** See `EvaluateFn` in the contract. Never throws, never rejects. */
export async function evaluateProgram(program: Program, input: unknown, port: ReadPort, overrides?: Partial<Limits>, external?: AbortSignal): Promise<RunResult> {
  const limits = resolveLimits(overrides);
  const rt = new Runtime(limits, port);
  const onExternal = (): void => rt.abort(isTimeoutReason(external?.reason) ? 'TIMEOUT' : 'ABORTED');
  const timer = setTimeout(() => rt.abort('TIMEOUT'), limits.wallTimeMs);
  try {
    if (external?.aborted) onExternal();
    else external?.addEventListener('abort', onExternal, { once: true });
    rt.check();
    if (typeof program !== 'object' || program === null || program.type !== 'Program' || typeof port !== 'object' || port === null) fail('INTERNAL');
    const env: Env = new Map();
    const params = rt.prepareInput(program, input);
    if (program.paramName !== null) env.set(program.paramName, params);
    for (const statement of program.statements) {
      const value = await rt.visit(statement.init, env);
      for (const b of statement.bindings) env.set(b.name, b.key === null ? value : member(value, b.key));
    }
    const value = await rt.visit(program.result, env);
    if (value === undefined) fail('NO_RESULT');
    const outputBytes = measure(value, limits.maxOutputBytes, limits.maxJsonDepth, rt, 'OUTPUT_TOO_LARGE', `The result is larger than ${formatCount(limits.maxOutputBytes)} bytes. Return fewer fields.`);
    const json = toJson(value);
    const pretty = typeof json === 'string' ? json : JSON.stringify(json, null, 2);
    // Indentation can multiply a deep result's size: past the output limit, show the compact form (already measured).
    const text = utf8Length(pretty) <= limits.maxOutputBytes ? pretty : JSON.stringify(json);
    rt.check();
    return { ok: true, value: json, text, outputBytes, stats: rt.stats() };
  } catch (e) {
    return { ok: false, error: publicFailure(e), stats: rt.stats() };
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternal);
  }
}
