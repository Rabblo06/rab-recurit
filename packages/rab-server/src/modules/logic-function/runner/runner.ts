import { evaluateProgram } from './interpreter';
import { formatCount, resolveLimits, utf8Length } from './limits';
import { parseProgram } from './parser';
import { publicFailure } from './redaction';
import { fail } from './errors';
import type { EvaluateFn, InputParseResult, Limits, ParseFn, ParseInputFn, ReadPort, RunResult } from './runner.contract';
import { cloneUntrusted, toJson } from './values';

/** See `ParseFn`. */
export const parse: ParseFn = (source, limits) => {
  try {
    return { ok: true, program: parseProgram(source, resolveLimits(limits)) };
  } catch (e) {
    return { ok: false, errors: [publicFailure(e)] };
  }
};

/** Container nesting of JSON text, scanned without parsing, so deep input is refused before JSON.parse recurses. */
function jsonDepth(text: string, max: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) {
      if (++depth > max) return false;
    } else if (c === 0x7d || c === 0x5d) depth--;
  }
  return true;
}

/** See `ParseInputFn`. Returns sanitized plain JSON (a forbidden key such as __proto__ is refused). */
export const parseInput: ParseInputFn = (text, overrides) => {
  const limits = resolveLimits(overrides);
  try {
    if (typeof text !== 'string') fail('INVALID_JSON');
    if (utf8Length(text) > limits.maxInputBytes) fail('INPUT_TOO_LARGE', `Enter a JSON object of up to ${formatCount(limits.maxInputBytes)} bytes.`);
    if (!jsonDepth(text, limits.maxJsonDepth)) fail('INPUT_TOO_DEEP', `Nest the input at most ${formatCount(limits.maxJsonDepth)} levels deep.`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail('INVALID_JSON');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) fail('INVALID_INPUT');
    let steps = 0;
    const value = cloneUntrusted(parsed, {
      maxBytes: limits.maxInputBytes,
      maxDepth: limits.maxJsonDepth,
      tooLarge: 'INPUT_TOO_LARGE',
      tooDeep: 'INPUT_TOO_DEEP',
      invalid: 'INVALID_INPUT',
      tooLargeMessage: `Enter a JSON object of up to ${formatCount(limits.maxInputBytes)} bytes.`,
      tooDeepMessage: `Nest the input at most ${formatCount(limits.maxJsonDepth)} levels deep.`,
      invalidMessage: 'Use plain JSON values in the input.',
      forbiddenKey: 'refuse',
      meter: {
        tick: () => {
          if (++steps > limits.maxSteps) fail('STEP_LIMIT');
        },
      },
    });
    return { ok: true, value: toJson(value) };
  } catch (e) {
    return { ok: false, error: publicFailure(e) } satisfies InputParseResult;
  }
};

/** See `EvaluateFn`. */
export const evaluate: EvaluateFn = evaluateProgram;

/**
 * Parse, read the input and evaluate in one call: what the Test tab and an AI tool invocation both need. `input` is
 * JSON text (from the Test tab) or an already-parsed value (AI tool arguments). Never throws.
 */
export async function runSource(source: string, input: unknown, port: ReadPort, limits?: Partial<Limits>, signal?: AbortSignal): Promise<RunResult> {
  const zero = { steps: 0, durationMs: 0, readCalls: 0 };
  try {
    const parsed = parse(source, limits);
    if (!parsed.ok) return { ok: false, error: parsed.errors[0], stats: zero };
    let value = input;
    if (typeof input === 'string') {
      const read = parseInput(input, limits);
      if (!read.ok) return { ok: false, error: read.error, stats: zero };
      value = read.value;
    }
    return await evaluate(parsed.program, value, port, limits, signal);
  } catch (e) {
    return { ok: false, error: publicFailure(e), stats: zero };
  }
}
