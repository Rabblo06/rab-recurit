import { isDeepStrictEqual } from 'util';

import {
  EMPTY_LOGIC_FUNCTION_TOOL_INPUT_SCHEMA,
  LOGIC_FUNCTION_GUIDED_DATE_FILTERS,
  LOGIC_FUNCTION_LIMITS,
  LOGIC_FUNCTION_MODES,
  LOGIC_FUNCTION_NAME_PATTERN,
  LOGIC_FUNCTION_TOOL_PARAMETER_NAME_PATTERN,
  LogicFunctionCreateRequest,
  LogicFunctionGuidedSpec,
  LogicFunctionMode,
  LogicFunctionProblem,
  LogicFunctionRecord,
  LogicFunctionToolInputSchema,
  LogicFunctionUpdateRequest,
} from '../contract/logic-function.contract';
import { LogicFunctionInvalidException } from '../exceptions/logic-function.exceptions';
import { triggerSettingsProblem } from '../logic-function-trigger/services/logic-function-trigger-settings';
import type { ParameterSpec, ParseResult } from '../runner/runner.contract';

/**
 * Pure, strict validation of a logic function's saved definition (layer 2: the service runs it for EVERY caller, HTTP or
 * not; the DTOs only whitelist the top-level keys). Every nested object is an exact allow-list: an unknown key anywhere is a
 * problem, never silently dropped or applied. The database CHECKs (LogicFunctionSchema1786724600000) repeat the bounds.
 *
 * Code mode: the source must PARSE (the runner's parser, never evaluated here) and the AI tool's input schema is derived
 * from the parsed program's declared parameters — the client never supplies it (owner decision 2026-12-25, item 4).
 * Whether the actor may use the program's lookup is NOT decided here: be-exec re-checks that permission on every run.
 * A saved value never grants anything.
 */

/** The runner's parse entry point (LogicFunctionRunnerService.parse), passed in so this module stays pure. */
export type LogicFunctionParse = (source: string) => ParseResult;

/** The definition columns the service writes (everything except identity, version and timestamps). */
export interface LogicFunctionDefinition {
  name: string;
  description: string;
  timeoutSeconds: number;
  mode: LogicFunctionMode;
  source: string;
  guided: LogicFunctionGuidedSpec | null;
  isTool: boolean;
  toolInputSchema: LogicFunctionToolInputSchema;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
// eslint-disable-next-line no-control-regex
const SOURCE_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** An unpaired UTF-16 surrogate: not valid Unicode, refused by PostgreSQL jsonb and silently replaced in text. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const LOOKUP = /^[a-z][a-z0-9_]{2,63}$/;

const utf8Bytes = (value: string) => Buffer.byteLength(value, 'utf8');
const jsonBytes = (value: unknown) => utf8Bytes(JSON.stringify(value));
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

/** A response never grows with the input: at most this many problems are reported (the rest are dropped). */
export const LOGIC_FUNCTION_MAX_PROBLEMS = 20;

class Problems {
  readonly list: LogicFunctionProblem[] = [];
  add(field: string, code: string, message: string, at?: { line?: number; column?: number }): void {
    if (this.list.length >= LOGIC_FUNCTION_MAX_PROBLEMS) return;
    const problem: LogicFunctionProblem = { field, code, message };
    if (at?.line !== undefined) problem.line = at.line;
    if (at?.column !== undefined) problem.column = at.column;
    this.list.push(problem);
  }
  /**
   * Exact key allow-list for a nested object. Unknown keys give ONE problem on the parent, without echoing the caller's
   * key names (a body with thousands of keys must not amplify the response); each missing key is named (ours, bounded).
   */
  keys(field: string, value: Record<string, unknown>, allowed: readonly string[]): boolean {
    let ok = true;
    if (Object.keys(value).some((key) => !allowed.includes(key))) {
      this.add(field, 'UNKNOWN_FIELD', `Only these fields are supported: ${allowed.join(', ')}.`);
      ok = false;
    }
    for (const key of allowed) {
      if (!(key in value)) {
        this.add(`${field}.${key}`, 'REQUIRED', 'This field is required.');
        ok = false;
      }
    }
    return ok;
  }
  bool(field: string, value: unknown): value is boolean {
    if (typeof value === 'boolean') return true;
    this.add(field, 'INVALID_TYPE', 'Use true or false.');
    return false;
  }
  oneOf<T extends string>(field: string, value: unknown, allowed: readonly T[]): value is T {
    if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return true;
    this.add(field, 'INVALID_VALUE', `Use one of: ${allowed.join(', ')}.`);
    return false;
  }
  text(field: string, value: unknown, max: number): value is string {
    if (typeof value !== 'string') {
      this.add(field, 'INVALID_TYPE', 'Use text.');
      return false;
    }
    if (value.length > max) {
      this.add(field, 'TOO_LONG', `Use at most ${max} characters.`);
      return false;
    }
    if (CONTROL.test(value) || LONE_SURROGATE.test(value)) {
      this.add(field, 'INVALID_CHARACTERS', 'Remove line breaks and control characters.');
      return false;
    }
    return true;
  }
}

function checkName(p: Problems, value: unknown): string | undefined {
  if (typeof value !== 'string' || !LOGIC_FUNCTION_NAME_PATTERN.test(value)) {
    p.add(
      'name',
      'INVALID_NAME',
      `Use 2 to ${LOGIC_FUNCTION_LIMITS.nameMaxChars} characters: a lower-case letter first, then lower-case letters, digits or hyphens.`,
    );
    return undefined;
  }
  return value;
}

/** Integer 1..900 — 0, 901, 1.5, '300', NaN, Infinity and null are all refused with the same specific problem. */
function checkTimeout(p: Problems, value: unknown): number | undefined {
  const { timeoutMinSeconds: min, timeoutMaxSeconds: max } = LOGIC_FUNCTION_LIMITS;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    p.add('timeoutSeconds', 'TIMEOUT_OUT_OF_RANGE', `Set the timeout to a whole number of seconds between ${min} and ${max}.`);
    return undefined;
  }
  return value;
}

function checkSource(p: Problems, value: unknown): string | undefined {
  if (typeof value !== 'string') {
    p.add('source', 'INVALID_TYPE', 'Use text.');
    return undefined;
  }
  if (utf8Bytes(value) > LOGIC_FUNCTION_LIMITS.sourceMaxBytes) {
    p.add('source', 'TOO_LARGE', `Keep the code under ${LOGIC_FUNCTION_LIMITS.sourceMaxBytes} bytes.`);
    return undefined;
  }
  if (SOURCE_FORBIDDEN.test(value) || LONE_SURROGATE.test(value)) {
    p.add('source', 'INVALID_CHARACTERS', 'Remove control characters from the code.');
    return undefined;
  }
  return value;
}

function checkGuided(p: Problems, value: unknown): LogicFunctionGuidedSpec | undefined {
  if (!isPlainObject(value)) {
    p.add('guided', 'INVALID_TYPE', 'Choose a lookup.');
    return undefined;
  }
  if (!p.keys('guided', value, ['lookup', 'dateFilter', 'nameFilter', 'limit'])) return undefined;
  const before = p.list.length;
  if (typeof value.lookup !== 'string' || !LOOKUP.test(value.lookup)) p.add('guided.lookup', 'INVALID_LOOKUP', 'Choose a lookup.');
  if (value.dateFilter !== null) p.oneOf('guided.dateFilter', value.dateFilter, LOGIC_FUNCTION_GUIDED_DATE_FILTERS);
  if (value.nameFilter !== null) p.text('guided.nameFilter', value.nameFilter, LOGIC_FUNCTION_LIMITS.guidedNameFilterMaxChars);
  if (typeof value.limit !== 'number' || !Number.isInteger(value.limit) || value.limit < 1 || value.limit > LOGIC_FUNCTION_LIMITS.guidedResultLimitMax) {
    p.add('guided.limit', 'INVALID_LIMIT', `Use a whole number from 1 to ${LOGIC_FUNCTION_LIMITS.guidedResultLimitMax}.`);
  }
  if (p.list.length !== before) return undefined;
  const spec: LogicFunctionGuidedSpec = {
    lookup: value.lookup as string,
    dateFilter: value.dateFilter as LogicFunctionGuidedSpec['dateFilter'],
    nameFilter: value.nameFilter as string | null,
    limit: value.limit as number,
  };
  if (jsonBytes(spec) > LOGIC_FUNCTION_LIMITS.jsonMaxBytes) {
    p.add('guided', 'TOO_LARGE', 'The guided settings are too large.');
    return undefined;
  }
  return spec;
}

/** HTTP, Cron, Database event and Workflow action are "Coming soon" (logic-function-trigger/): any `triggers` value is refused. */
function checkNoTriggers(p: Problems, value: unknown): void {
  const problem = triggerSettingsProblem(value);
  if (problem) p.add(problem.field, problem.code, problem.message);
}

/** Runner messages are fixed text naming at most a construct or a limit of the caller's OWN source; bounded anyway. */
const clip = (text: string) => (text.length > 300 ? `${text.slice(0, 299)}…` : text);

/**
 * The AI tool input schema, derived from the program's declared parameters (Object.fromEntries: an own property even for a
 * name like `__proto__`, never a prototype write). When the AI tool is ON the parameters must also suit a model's tool
 * schema: at most LOGIC_FUNCTION_LIMITS.toolParametersMax, identifier names. Refusals never echo a parameter name.
 */
function deriveToolInputSchema(p: Problems, parameters: readonly ParameterSpec[], isTool: boolean): LogicFunctionToolInputSchema | undefined {
  if (isTool) {
    if (parameters.length > LOGIC_FUNCTION_LIMITS.toolParametersMax) {
      p.add('isTool', 'TOO_MANY_PARAMETERS', `An AI tool takes at most ${LOGIC_FUNCTION_LIMITS.toolParametersMax} input fields.`);
      return undefined;
    }
    if (parameters.some((x) => !LOGIC_FUNCTION_TOOL_PARAMETER_NAME_PATTERN.test(x.name))) {
      p.add(
        'isTool',
        'INVALID_PARAMETER_NAME',
        `For an AI tool, name each input field with a letter first, then letters, digits or underscores (at most ${LOGIC_FUNCTION_LIMITS.toolParameterNameMaxChars}).`,
      );
      return undefined;
    }
  }
  if (parameters.length === 0) return { ...EMPTY_LOGIC_FUNCTION_TOOL_INPUT_SCHEMA, properties: {}, required: [] };
  const schema: LogicFunctionToolInputSchema = {
    type: 'object',
    properties: Object.fromEntries(parameters.map((x) => [x.name, { type: x.type, description: clip(x.description) }])),
    required: parameters.filter((x) => x.required).map((x) => x.name),
    additionalProperties: false,
  };
  if (jsonBytes(schema) > LOGIC_FUNCTION_LIMITS.jsonMaxBytes) {
    p.add('source', 'TOO_MANY_PARAMETERS', 'Declare fewer input fields.');
    return undefined;
  }
  return schema;
}

/**
 * The mode decides which program is saved (the editor explains this): guided mode stores the guided spec and an EMPTY
 * source; code mode stores the source and NO guided spec. A request that sends the other mode's program is refused, never
 * half-applied; switching mode on update drops the other mode's stored program (that is the documented save rule).
 */
function resolveProgram(
  p: Problems,
  mode: LogicFunctionMode,
  input: { source?: unknown; guided?: unknown },
  stored: { source: string; guided: LogicFunctionGuidedSpec | null; mode: LogicFunctionMode } | null,
  parse: LogicFunctionParse,
): { source: string; guided: LogicFunctionGuidedSpec | null; parameters: readonly ParameterSpec[] } | undefined {
  const sameMode = stored?.mode === mode;
  if (mode === 'guided') {
    if (input.source !== undefined && input.source !== '') {
      p.add('source', 'NOT_IN_GUIDED_MODE', 'Guided mode saves the lookup, not code. Switch to index.ts to save code.');
      return undefined;
    }
    const raw = input.guided !== undefined ? input.guided : sameMode ? stored?.guided : undefined;
    if (raw === undefined || raw === null) {
      p.add('guided', 'REQUIRED', 'Choose a lookup.');
      return undefined;
    }
    const guided = checkGuided(p, raw);
    return guided ? { source: '', guided, parameters: [] } : undefined;
  }
  if (input.guided !== undefined && input.guided !== null) {
    p.add('guided', 'NOT_IN_CODE_MODE', 'index.ts saves code, not a guided lookup. Switch to Guided to save a lookup.');
    return undefined;
  }
  const raw = input.source !== undefined ? input.source : sameMode ? stored?.source : undefined;
  const source = checkSource(p, raw ?? '');
  if (source === undefined) return undefined;
  if (source.trim().length === 0) {
    p.add('source', 'REQUIRED', 'Write the function code, or switch to Guided.');
    return undefined;
  }
  // Parse only (the runner's own parser; nothing is evaluated). A program that does not parse is not saved.
  let parsed: ParseResult;
  try {
    parsed = parse(source);
  } catch {
    parsed = { ok: false, errors: [{ code: 'INTERNAL', message: 'The function could not be checked. Try again.' }] };
  }
  if (!parsed.ok) {
    for (const e of parsed.errors) p.add('source', e.code, clip(e.message), { line: e.line, column: e.column });
    return undefined;
  }
  return { source, guided: null, parameters: parsed.program.parameters };
}

function checkDescription(p: Problems, value: unknown): string | undefined {
  return p.text('description', value, LOGIC_FUNCTION_LIMITS.descriptionMaxChars) ? value : undefined;
}

/** Create: every field validated; omitted optional fields take the documented defaults. Throws on any problem. */
export function validateCreate(input: LogicFunctionCreateRequest, parse: LogicFunctionParse): LogicFunctionDefinition {
  const p = new Problems();
  checkNoTriggers(p, input.triggers);
  const name = checkName(p, input.name);
  // `=== undefined`, never `??`: an explicit null is a value the caller sent and is refused, not silently defaulted.
  const description = checkDescription(p, input.description === undefined ? '' : input.description);
  const timeoutSeconds = checkTimeout(p, input.timeoutSeconds === undefined ? LOGIC_FUNCTION_LIMITS.timeoutDefaultSeconds : input.timeoutSeconds);
  const isTool = input.isTool === undefined ? false : p.bool('isTool', input.isTool) ? input.isTool : undefined;
  const mode = p.oneOf('mode', input.mode, LOGIC_FUNCTION_MODES) ? input.mode : undefined;
  const program = mode ? resolveProgram(p, mode, input, null, parse) : undefined;
  const toolInputSchema = program && isTool !== undefined ? deriveToolInputSchema(p, program.parameters, isTool) : undefined;
  if (p.list.length) throw new LogicFunctionInvalidException(p.list);
  return {
    name: name!,
    description: description!,
    timeoutSeconds: timeoutSeconds!,
    mode: mode!,
    source: program!.source,
    guided: program!.guided,
    isTool: isTool!,
    toolInputSchema: toolInputSchema!,
  };
}

const DEFINITION_KEYS: ReadonlyArray<keyof LogicFunctionDefinition> = [
  'name',
  'description',
  'timeoutSeconds',
  'mode',
  'source',
  'guided',
  'isTool',
  'toolInputSchema',
];

/**
 * Update: the stored definition with the request's fields applied, every resulting field re-validated and the tool schema
 * re-derived from the resulting program. Throws on any problem. `changed` lists the field NAMES that differ (for the
 * audit row; never their values), compared key-order independently (jsonb reorders keys).
 */
export function validateUpdate(
  stored: LogicFunctionRecord,
  input: Omit<LogicFunctionUpdateRequest, 'expectedVersion'>,
  parse: LogicFunctionParse,
): { next: LogicFunctionDefinition; changed: string[] } {
  const p = new Problems();
  checkNoTriggers(p, input.triggers);
  const name = input.name !== undefined ? checkName(p, input.name) : stored.name;
  const description = input.description !== undefined ? checkDescription(p, input.description) : stored.description;
  const timeoutSeconds = input.timeoutSeconds !== undefined ? checkTimeout(p, input.timeoutSeconds) : stored.timeoutSeconds;
  const isTool = input.isTool !== undefined ? (p.bool('isTool', input.isTool) ? input.isTool : undefined) : stored.isTool;
  const mode = input.mode !== undefined ? (p.oneOf('mode', input.mode, LOGIC_FUNCTION_MODES) ? input.mode : undefined) : stored.mode;
  const program = mode ? resolveProgram(p, mode, input, stored, parse) : undefined;
  const toolInputSchema = program && isTool !== undefined ? deriveToolInputSchema(p, program.parameters, isTool) : undefined;
  if (p.list.length) throw new LogicFunctionInvalidException(p.list);
  const next: LogicFunctionDefinition = {
    name: name!,
    description: description!,
    timeoutSeconds: timeoutSeconds!,
    mode: mode!,
    source: program!.source,
    guided: program!.guided,
    isTool: isTool!,
    toolInputSchema: toolInputSchema!,
  };
  const changed = DEFINITION_KEYS.filter((k) => !isDeepStrictEqual(next[k], stored[k]));
  return { next, changed };
}

/**
 * The guided name filter of an UNSAVED draft sent to Test (it never goes through validateCreate / validateUpdate): the
 * same text rule as a saved guided spec (≤ 80 characters, no line break, control character or lone surrogate), the same
 * 400 LOGIC_FUNCTION_INVALID with an INVALID_CHARACTERS problem on `guided.nameFilter`. Null or absent: nothing to check.
 */
export function assertDraftGuidedNameFilter(nameFilter: unknown): void {
  if (nameFilter === null || nameFilter === undefined) return;
  const p = new Problems();
  if (!p.text('guided.nameFilter', nameFilter, LOGIC_FUNCTION_LIMITS.guidedNameFilterMaxChars)) throw new LogicFunctionInvalidException(p.list);
}

/** `?search=` of the list route: optional, ≤ 80 characters, no control characters; matched case-insensitively in code. */
export function normaliseSearch(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const p = new Problems();
  if (!p.text('search', value, LOGIC_FUNCTION_LIMITS.searchMaxChars)) throw new LogicFunctionInvalidException(p.list);
  const trimmed = (value as string).trim().toLowerCase();
  return trimmed.length ? trimmed : null;
}
