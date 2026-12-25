import { isDeepStrictEqual } from 'util';

import {
  LOGIC_FUNCTION_AI_PARAMETER_NAME_PATTERN,
  LOGIC_FUNCTION_AI_PARAMETER_TYPES,
  LOGIC_FUNCTION_CRON_PATTERN,
  LOGIC_FUNCTION_DATABASE_EVENTS,
  LOGIC_FUNCTION_GUIDED_DATE_FILTERS,
  LOGIC_FUNCTION_HTTP_METHODS,
  LOGIC_FUNCTION_HTTP_PATH_PATTERN,
  LOGIC_FUNCTION_LIMITS,
  LOGIC_FUNCTION_MODES,
  LOGIC_FUNCTION_NAME_PATTERN,
  LogicFunctionAiParameter,
  LogicFunctionAiTool,
  LogicFunctionCreateRequest,
  LogicFunctionGuidedSpec,
  LogicFunctionMode,
  LogicFunctionProblem,
  LogicFunctionRecord,
  LogicFunctionTriggers,
  LogicFunctionUpdateRequest,
} from '../contract/logic-function.contract';
import { LogicFunctionInvalidException } from '../exceptions/logic-function.exceptions';

/**
 * Pure, strict validation of a logic function's saved definition (layer 2: the service runs it for EVERY caller, HTTP or
 * not; the DTOs only whitelist the top-level keys). Every nested object is an exact allow-list: an unknown key anywhere is a
 * problem, never silently dropped or applied. The database CHECKs (LogicFunctionSchema1786724600000) repeat the bounds.
 *
 * What is NOT decided here: whether the source parses, which operations it uses and whether the actor may use a lookup.
 * The runner (be-runner) validates the program on every test and invocation; be-exec re-checks the lookup's permission.
 * A saved value never grants anything.
 */

/** The definition columns the service writes (everything except identity, version and timestamps). */
export interface LogicFunctionDefinition {
  name: string;
  description: string;
  timeoutSeconds: number;
  mode: LogicFunctionMode;
  source: string;
  guided: LogicFunctionGuidedSpec | null;
  triggers: LogicFunctionTriggers;
  aiTool: LogicFunctionAiTool;
}

export const DEFAULT_LOGIC_FUNCTION_TRIGGERS: Readonly<LogicFunctionTriggers> = Object.freeze({
  http: Object.freeze({ enabled: false, method: 'POST' as const, path: '/my-function', requireAuth: true }),
  cron: Object.freeze({ enabled: false, expression: '0 9 * * *' }),
  database: Object.freeze({ enabled: false, object: 'Shifts', event: 'updated' as const }),
  workflow: Object.freeze({ enabled: false }),
});

/** Off by default (fail closed): a function is exposed to chat only when its owner switches the AI tool on. */
export const DEFAULT_LOGIC_FUNCTION_AI_TOOL: Readonly<LogicFunctionAiTool> = Object.freeze({ enabled: false, parameters: [] });

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
// eslint-disable-next-line no-control-regex
const SOURCE_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** An unpaired UTF-16 surrogate: not valid Unicode, refused by PostgreSQL jsonb and silently replaced in text. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const LOOKUP = /^[a-z][a-z0-9_]{2,63}$/;
const DATABASE_OBJECT = /^[A-Za-z][A-Za-z ]{0,39}$/;

const utf8Bytes = (value: string) => Buffer.byteLength(value, 'utf8');
const jsonBytes = (value: unknown) => utf8Bytes(JSON.stringify(value));
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

/** A response never grows with the input: at most this many problems are reported (the rest are dropped). */
export const LOGIC_FUNCTION_MAX_PROBLEMS = 20;

class Problems {
  readonly list: LogicFunctionProblem[] = [];
  add(field: string, code: string, message: string): void {
    if (this.list.length < LOGIC_FUNCTION_MAX_PROBLEMS) this.list.push({ field, code, message });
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

function checkTriggers(p: Problems, value: unknown): LogicFunctionTriggers | undefined {
  if (!isPlainObject(value)) {
    p.add('triggers', 'INVALID_TYPE', 'The trigger settings are not valid.');
    return undefined;
  }
  if (!p.keys('triggers', value, ['http', 'cron', 'database', 'workflow'])) return undefined;
  const before = p.list.length;
  const { http, cron, database, workflow } = value;

  if (!isPlainObject(http)) p.add('triggers.http', 'INVALID_TYPE', 'The HTTP settings are not valid.');
  else if (p.keys('triggers.http', http, ['enabled', 'method', 'path', 'requireAuth'])) {
    p.bool('triggers.http.enabled', http.enabled);
    p.oneOf('triggers.http.method', http.method, LOGIC_FUNCTION_HTTP_METHODS);
    p.bool('triggers.http.requireAuth', http.requireAuth);
    if (p.text('triggers.http.path', http.path, LOGIC_FUNCTION_LIMITS.httpPathMaxChars) && http.enabled === true && !LOGIC_FUNCTION_HTTP_PATH_PATTERN.test(http.path)) {
      p.add('triggers.http.path', 'INVALID_PATH', 'Enter a path such as /my-function.');
    }
  }

  if (!isPlainObject(cron)) p.add('triggers.cron', 'INVALID_TYPE', 'The Cron settings are not valid.');
  else if (p.keys('triggers.cron', cron, ['enabled', 'expression'])) {
    p.bool('triggers.cron.enabled', cron.enabled);
    if (
      p.text('triggers.cron.expression', cron.expression, LOGIC_FUNCTION_LIMITS.cronExpressionMaxChars) &&
      cron.enabled === true &&
      !LOGIC_FUNCTION_CRON_PATTERN.test(cron.expression.trim())
    ) {
      p.add('triggers.cron.expression', 'INVALID_CRON', 'Use a five-field cron expression.');
    }
  }

  if (!isPlainObject(database)) p.add('triggers.database', 'INVALID_TYPE', 'The database event settings are not valid.');
  else if (p.keys('triggers.database', database, ['enabled', 'object', 'event'])) {
    p.bool('triggers.database.enabled', database.enabled);
    if (typeof database.object !== 'string' || !DATABASE_OBJECT.test(database.object)) p.add('triggers.database.object', 'INVALID_OBJECT', 'Choose an object.');
    p.oneOf('triggers.database.event', database.event, LOGIC_FUNCTION_DATABASE_EVENTS);
  }

  if (!isPlainObject(workflow)) p.add('triggers.workflow', 'INVALID_TYPE', 'The workflow settings are not valid.');
  else if (p.keys('triggers.workflow', workflow, ['enabled'])) p.bool('triggers.workflow.enabled', workflow.enabled);

  if (p.list.length !== before) return undefined;
  const h = http as Record<string, unknown>;
  const c = cron as Record<string, unknown>;
  const d = database as Record<string, unknown>;
  const w = workflow as Record<string, unknown>;
  const triggers: LogicFunctionTriggers = {
    http: { enabled: h.enabled as boolean, method: h.method as LogicFunctionTriggers['http']['method'], path: h.path as string, requireAuth: h.requireAuth as boolean },
    cron: { enabled: c.enabled as boolean, expression: c.expression as string },
    database: { enabled: d.enabled as boolean, object: d.object as string, event: d.event as LogicFunctionTriggers['database']['event'] },
    workflow: { enabled: w.enabled as boolean },
  };
  if (jsonBytes(triggers) > LOGIC_FUNCTION_LIMITS.jsonMaxBytes) {
    p.add('triggers', 'TOO_LARGE', 'The trigger settings are too large.');
    return undefined;
  }
  return triggers;
}

function checkAiTool(p: Problems, value: unknown): LogicFunctionAiTool | undefined {
  if (!isPlainObject(value)) {
    p.add('aiTool', 'INVALID_TYPE', 'The AI tool settings are not valid.');
    return undefined;
  }
  if (!p.keys('aiTool', value, ['enabled', 'parameters'])) return undefined;
  const before = p.list.length;
  p.bool('aiTool.enabled', value.enabled);
  const parameters: LogicFunctionAiParameter[] = [];
  if (!Array.isArray(value.parameters)) p.add('aiTool.parameters', 'INVALID_TYPE', 'The parameters are not valid.');
  else if (value.parameters.length > LOGIC_FUNCTION_LIMITS.aiParametersMax) {
    p.add('aiTool.parameters', 'TOO_MANY', `Use at most ${LOGIC_FUNCTION_LIMITS.aiParametersMax} parameters.`);
  } else {
    const seen = new Set<string>();
    value.parameters.forEach((raw: unknown, i: number) => {
      const at = `aiTool.parameters[${i}]`;
      if (!isPlainObject(raw)) return p.add(at, 'INVALID_TYPE', 'The parameter is not valid.');
      if (!p.keys(at, raw, ['name', 'type', 'required', 'description'])) return;
      const ok = [
        typeof raw.name === 'string' && LOGIC_FUNCTION_AI_PARAMETER_NAME_PATTERN.test(raw.name)
          ? true
          : (p.add(`${at}.name`, 'INVALID_NAME', 'Use a letter first, then letters, digits or underscores (at most 40).'), false),
        p.oneOf(`${at}.type`, raw.type, LOGIC_FUNCTION_AI_PARAMETER_TYPES),
        p.bool(`${at}.required`, raw.required),
        p.text(`${at}.description`, raw.description, LOGIC_FUNCTION_LIMITS.aiParameterDescriptionMaxChars),
      ].every(Boolean);
      if (!ok) return;
      if (seen.has(raw.name as string)) return p.add(`${at}.name`, 'DUPLICATE_NAME', 'Each parameter needs a different name.');
      seen.add(raw.name as string);
      parameters.push({
        name: raw.name as string,
        type: raw.type as LogicFunctionAiParameter['type'],
        required: raw.required as boolean,
        description: raw.description as string,
      });
    });
  }
  if (p.list.length !== before) return undefined;
  if (jsonBytes(parameters) > LOGIC_FUNCTION_LIMITS.jsonMaxBytes) {
    p.add('aiTool.parameters', 'TOO_LARGE', 'The parameters are too large.');
    return undefined;
  }
  return { enabled: value.enabled as boolean, parameters };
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
): { source: string; guided: LogicFunctionGuidedSpec | null } | undefined {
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
    return guided ? { source: '', guided } : undefined;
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
  return { source, guided: null };
}

function checkDescription(p: Problems, value: unknown): string | undefined {
  return p.text('description', value, LOGIC_FUNCTION_LIMITS.descriptionMaxChars) ? value : undefined;
}

/** Create: every field validated; omitted optional fields take the documented defaults. Throws on any problem. */
export function validateCreate(input: LogicFunctionCreateRequest): LogicFunctionDefinition {
  const p = new Problems();
  const name = checkName(p, input.name);
  // `=== undefined`, never `??`: an explicit null is a value the caller sent and is refused, not silently defaulted.
  const description = checkDescription(p, input.description === undefined ? '' : input.description);
  const timeoutSeconds = checkTimeout(p, input.timeoutSeconds === undefined ? LOGIC_FUNCTION_LIMITS.timeoutDefaultSeconds : input.timeoutSeconds);
  const mode = p.oneOf('mode', input.mode, LOGIC_FUNCTION_MODES) ? input.mode : undefined;
  const program = mode ? resolveProgram(p, mode, input, null) : undefined;
  const triggers = checkTriggers(p, input.triggers === undefined ? DEFAULT_LOGIC_FUNCTION_TRIGGERS : input.triggers);
  const aiTool = checkAiTool(p, input.aiTool === undefined ? DEFAULT_LOGIC_FUNCTION_AI_TOOL : input.aiTool);
  if (p.list.length) throw new LogicFunctionInvalidException(p.list);
  return { name: name!, description: description!, timeoutSeconds: timeoutSeconds!, mode: mode!, ...program!, triggers: triggers!, aiTool: aiTool! };
}

/**
 * Update: the stored definition with the request's fields applied, every resulting field re-validated. Throws on any
 * problem. `changed` lists the field NAMES that differ (for the audit row; never their values).
 */
export function validateUpdate(stored: LogicFunctionRecord, input: Omit<LogicFunctionUpdateRequest, 'expectedVersion'>): { next: LogicFunctionDefinition; changed: string[] } {
  const p = new Problems();
  const name = input.name !== undefined ? checkName(p, input.name) : stored.name;
  const description = input.description !== undefined ? checkDescription(p, input.description) : stored.description;
  const timeoutSeconds = input.timeoutSeconds !== undefined ? checkTimeout(p, input.timeoutSeconds) : stored.timeoutSeconds;
  const mode = input.mode !== undefined ? (p.oneOf('mode', input.mode, LOGIC_FUNCTION_MODES) ? input.mode : undefined) : stored.mode;
  const program = mode ? resolveProgram(p, mode, input, stored) : undefined;
  const triggers = input.triggers !== undefined ? checkTriggers(p, input.triggers) : stored.triggers;
  const aiTool = input.aiTool !== undefined ? checkAiTool(p, input.aiTool) : stored.aiTool;
  if (p.list.length) throw new LogicFunctionInvalidException(p.list);
  const next: LogicFunctionDefinition = {
    name: name!,
    description: description!,
    timeoutSeconds: timeoutSeconds!,
    mode: mode!,
    ...program!,
    triggers: triggers!,
    aiTool: aiTool!,
  };
  const changed = (Object.keys(next) as Array<keyof LogicFunctionDefinition>).filter((k) => !isDeepStrictEqual(next[k], stored[k])); // key-order independent (jsonb reorders keys)
  return { next, changed };
}

/** `?search=` of the list route: optional, ≤ 80 characters, no control characters; matched case-insensitively in code. */
export function normaliseSearch(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const p = new Problems();
  if (!p.text('search', value, LOGIC_FUNCTION_LIMITS.searchMaxChars)) throw new LogicFunctionInvalidException(p.list);
  const trimmed = (value as string).trim().toLowerCase();
  return trimmed.length ? trimmed : null;
}
