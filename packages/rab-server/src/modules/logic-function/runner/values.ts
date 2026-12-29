import { assertSafePence, formatPence } from '@rab/shared';

import { fail } from './errors';
import { utf8Length } from './limits';
import type { JsonValue, RunnerErrorCode } from './runner.contract';

/**
 * Runtime values. Objects are null-prototype records the runner built itself (from validated JSON or an object
 * literal), so a lookup of `toString`, `constructor` or `__proto__` can never reach a prototype. Arrays are arrays the
 * runner built. Money is its own type so it cannot silently mix with plain numbers.
 */
export type Value = string | number | boolean | null | undefined | Money | Value[] | Rec;
export type Rec = { [key: string]: Value };

/** Field names refused everywhere: in source, in the input, in object literals and at run time. */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Integer pence (a safe integer, as everywhere in this repo; the database column is bigint). Immutable. */
export class Money {
  readonly pence: number;

  constructor(pence: number) {
    this.pence = assertSafePence(pence, 'money value');
    Object.freeze(this);
  }

  format(): string {
    return formatPence(this.pence);
  }
}

export function newRec(): Rec {
  return Object.create(null) as Rec;
}

export function isRec(value: Value): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Money);
}

export function hasOwn(rec: Rec, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(rec, key);
}

/** Counts work; throws STEP_LIMIT, TIMEOUT or ABORTED. Shared by evaluation, cloning and measuring. */
export interface Meter {
  tick(count?: number): void;
}

/** Exact UTF-8 bytes of `JSON.stringify(text)`, refusing early once `budget` is certainly exceeded. */
export function jsonStringBytes(text: string, budget: number): number {
  // Every UTF-16 unit costs at least one byte, plus two quotes.
  if (text.length + 2 > budget) return text.length + 2;
  return utf8Length(JSON.stringify(text));
}

function numberBytes(n: number): number {
  return String(n).length;
}

export interface CloneOptions {
  maxBytes: number;
  maxDepth: number;
  tooLarge: RunnerErrorCode;
  tooDeep: RunnerErrorCode;
  invalid: RunnerErrorCode;
  tooLargeMessage: string;
  tooDeepMessage: string;
  invalidMessage: string;
  /** Keys allowed at any depth; others are dropped (lookup results). Absent: keep every key (the input). */
  fields?: ReadonlySet<string>;
  /** Keys whose value is integer pence and becomes Money (lookup results). */
  penceFields?: ReadonlySet<string>;
  /** Input: refuse a forbidden key. Lookup results: drop it. */
  forbiddenKey: 'refuse' | 'drop';
  meter: Meter;
}

/**
 * Copies an untrusted JSON-like value into runner values. Accepts only plain objects, arrays, strings, finite numbers,
 * booleans and null; reads own data properties only (an accessor is refused, never called); checks depth and size as
 * it goes and stops at the first limit, so an oversized value costs at most the budget to reject.
 */
export function cloneUntrusted(input: unknown, opts: CloneOptions): Value {
  let bytes = 0;
  const add = (n: number): void => {
    bytes += n;
    if (bytes > opts.maxBytes) fail(opts.tooLarge, opts.tooLargeMessage);
  };
  const invalid = (): never => fail(opts.invalid, opts.invalidMessage);

  const visit = (value: unknown, depth: number, pence: boolean): Value => {
    opts.meter.tick();
    if (pence && value !== null) {
      let n: number;
      if (typeof value === 'bigint') {
        if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER)) invalid();
        n = Number(value);
      } else if (typeof value === 'number' && Number.isSafeInteger(value)) n = value;
      else return invalid();
      add(numberBytes(n));
      return new Money(n);
    }
    if (value === null) {
      add(4);
      return null;
    }
    switch (typeof value) {
      case 'string':
        add(jsonStringBytes(value, opts.maxBytes - bytes));
        return value;
      case 'number':
        if (!Number.isFinite(value)) invalid();
        add(numberBytes(value));
        return value;
      case 'boolean':
        add(value ? 4 : 5);
        return value;
      case 'object':
        break;
      default:
        return invalid();
    }
    if (depth >= opts.maxDepth) fail(opts.tooDeep, opts.tooDeepMessage);
    const proto = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      if (proto !== Array.prototype) invalid();
      const length = (value as unknown[]).length;
      // Each element costs at least one byte: refuse a huge array before touching it.
      if (length > opts.maxBytes) fail(opts.tooLarge, opts.tooLargeMessage);
      add(2 + Math.max(0, length - 1));
      const out: Value[] = [];
      for (let i = 0; i < length; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc) {
          add(4);
          out.push(null);
          continue;
        }
        if (!('value' in desc)) invalid();
        const item = desc.value as unknown;
        out.push(item === undefined ? (add(4), null) : visit(item, depth + 1, false));
      }
      return out;
    }
    if (proto !== Object.prototype && proto !== null) invalid();
    const out = newRec();
    add(2);
    let first = true;
    for (const key of Object.keys(value as object)) {
      opts.meter.tick();
      if (FORBIDDEN_KEYS.has(key)) {
        if (opts.forbiddenKey === 'refuse') fail(opts.invalid, `The field name “${key}” is not allowed.`);
        continue;
      }
      if (opts.fields && !opts.fields.has(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !('value' in desc)) return invalid();
      if (desc.value === undefined) continue;
      add((first ? 0 : 1) + jsonStringBytes(key, opts.maxBytes - bytes) + 1);
      first = false;
      out[key] = visit(desc.value, depth + 1, opts.penceFields?.has(key) ?? false);
    }
    return out;
  };

  return visit(input, 0, false);
}

/**
 * Compact-JSON byte size of a runner value, as `toJson` would serialize it, refusing once `maxBytes` or `maxDepth` is
 * passed. Charges one meter step per element, so repeated measuring of shared structure is bounded by the step limit.
 */
export function measure(value: Value, maxBytes: number, maxDepth: number, meter: Meter, code: RunnerErrorCode, message: string): number {
  let bytes = 0;
  const add = (n: number): void => {
    bytes += n;
    if (bytes > maxBytes) fail(code, message);
  };
  const visit = (v: Value, depth: number, inArray: boolean): void => {
    meter.tick();
    if (v === undefined) {
      if (inArray) add(4);
      return;
    }
    if (v === null) return add(4);
    if (v instanceof Money) return add(numberBytes(v.pence));
    switch (typeof v) {
      case 'string':
        return add(jsonStringBytes(v, maxBytes - bytes));
      case 'number':
        return add(numberBytes(v));
      case 'boolean':
        return add(v ? 4 : 5);
    }
    if (depth >= maxDepth) fail(code, 'A value is nested too deeply. Return a flatter result.');
    if (Array.isArray(v)) {
      add(2 + Math.max(0, v.length - 1));
      for (const item of v) visit(item, depth + 1, true);
      return;
    }
    add(2);
    let first = true;
    for (const key of Object.keys(v)) {
      const item = v[key];
      if (item === undefined) {
        meter.tick();
        continue;
      }
      add((first ? 0 : 1) + jsonStringBytes(key, maxBytes - bytes) + 1);
      first = false;
      visit(item, depth + 1, false);
    }
  };
  visit(value, 0, false);
  return bytes;
}

/** Converts a runner value to plain JSON: Money → integer pence, `undefined` dropped (or null inside an array). */
export function toJson(value: Value): JsonValue {
  if (value === undefined || value === null) return null;
  if (value instanceof Money) return value.pence;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : toJson(item)));
  const out: { [key: string]: JsonValue } = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item === undefined || FORBIDDEN_KEYS.has(key)) continue;
    Object.defineProperty(out, key, { value: toJson(item), enumerable: true, writable: true, configurable: true });
  }
  return out;
}
