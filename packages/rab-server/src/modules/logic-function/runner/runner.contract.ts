/**
 * Logic-function runner contract (lane be-runner, published for be-core and be-exec).
 *
 * The runner is a parser plus an allow-list tree-walking interpreter for the limited expression language the Crewflow
 * demo defines (`export const main = async (params: { ... }) => ...`): typed JSON inputs, `const` bindings, templates,
 * arithmetic and comparisons, and at most ONE `crewflow.read("<lookup>", arg)` call. It never runs JavaScript: source
 * text is tokenized and parsed by our own code, and only the node kinds listed in `ast.ts` exist. It has no I/O of its
 * own; the only way out is the `ReadPort` the caller passes, which exposes named, permitted, read-only lookups.
 *
 * Re-parse the stored source on every run; never persist or trust a client-supplied AST.
 *
 * Stability: a change to anything exported here is a contract change. Message every lane plus the lead with the diff.
 */
import type { Program } from './ast';

export type { Program, ParameterSpec, ParameterType } from './ast';

export const LOGIC_RUNNER_CONTRACT_VERSION = '1.0.0';

/**
 * The DI token the execution module injects the runner under (`execution/services/logic-function-runner.port.ts`
 * re-exports it). Bound once, in LogicFunctionRunnerModule, to LogicFunctionRunnerService; lives here so the runner
 * never imports from execution.
 */
export const LOGIC_FUNCTION_RUNNER = Symbol('LOGIC_FUNCTION_RUNNER');

// ---------------------------------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------------------------------

export interface Limits {
  /** UTF-8 bytes of the function source. */
  maxSourceBytes: number;
  /** UTF-8 bytes of the input, measured as compact JSON. */
  maxInputBytes: number;
  /** Nesting depth of any JSON value: the input, a lookup result, or a value the function builds. */
  maxJsonDepth: number;
  /** Expression nodes in the parsed function (the demo's limit: 220). */
  maxAstNodes: number;
  /** Height of the expression tree, and the parser's recursion depth. */
  maxAstDepth: number;
  /** Evaluation steps: one per expression evaluated plus one per value element copied or measured. */
  maxSteps: number;
  /** Wall-clock budget for one evaluation, in ms, enforced with an AbortSignal and a clock check in the step loop. */
  wallTimeMs: number;
  /** UTF-8 bytes of the final result, measured as compact JSON. */
  maxOutputBytes: number;
  /** UTF-8 bytes of any intermediate value (string, object or array) the function builds. */
  maxValueBytes: number;
  /** UTF-8 bytes of a lookup result after field projection. */
  maxReadResultBytes: number;
  /** Characters in one string argument passed to a lookup (the demo's limit: 140). */
  maxReadArgChars: number;
}

/** Defaults; the demo's values where it has one. */
export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxSourceBytes: 8_000,
  maxInputBytes: 8_000,
  maxJsonDepth: 16,
  maxAstNodes: 220,
  maxAstDepth: 64,
  maxSteps: 20_000,
  wallTimeMs: 10_000,
  maxOutputBytes: 32_000,
  maxValueBytes: 32_000,
  maxReadResultBytes: 32_000,
  maxReadArgChars: 140,
});

/**
 * Ceilings no caller can raise a limit past (fail closed against a misconfigured caller). `wallTimeMs` matches the
 * longest function timeout the spec allows (900 s); be-exec passes the function's own timeout through it.
 */
export const HARD_LIMITS: Readonly<Limits> = Object.freeze({
  maxSourceBytes: 16_000,
  maxInputBytes: 64_000,
  maxJsonDepth: 32,
  maxAstNodes: 1_000,
  maxAstDepth: 128,
  maxSteps: 200_000,
  wallTimeMs: 900_000,
  maxOutputBytes: 256_000,
  maxValueBytes: 256_000,
  maxReadResultBytes: 256_000,
  maxReadArgChars: 1_000,
});

// ---------------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------------

export const RUNNER_ERROR_CODES = [
  // parse
  'SOURCE_TOO_LARGE',
  'SYNTAX_ERROR',
  'INVALID_SIGNATURE',
  'UNSUPPORTED_SYNTAX',
  'UNKNOWN_VARIABLE',
  'DUPLICATE_NAME',
  'FORBIDDEN_PROPERTY',
  'TOO_COMPLEX',
  'TOO_DEEP',
  'INVALID_READ',
  // input
  'INVALID_JSON',
  'INVALID_INPUT',
  'INPUT_TOO_LARGE',
  'INPUT_TOO_DEEP',
  'INVALID_PARAMETER',
  // lookups
  'READ_NOT_PERMITTED',
  'READ_INVALID_ARGUMENT',
  'READ_FAILED',
  // evaluation
  'TYPE_ERROR',
  'NOT_FINITE',
  'MONEY_ERROR',
  'VALUE_TOO_LARGE',
  'STEP_LIMIT',
  'TIMEOUT',
  'ABORTED',
  'OUTPUT_TOO_LARGE',
  'NO_RESULT',
  'INTERNAL',
] as const;

export type RunnerErrorCode = (typeof RUNNER_ERROR_CODES)[number];

/**
 * Default user-facing message per code. A failure's `message` is usually more specific (it names the construct, field
 * or limit). Messages never contain stack traces, file paths, record data from a lookup, or another user's data.
 */
export const RUNNER_ERROR_MESSAGES: Readonly<Record<RunnerErrorCode, string>> = Object.freeze({
  SOURCE_TOO_LARGE: 'Keep the function under 8,000 bytes.',
  SYNTAX_ERROR: 'Check the syntax on this line.',
  INVALID_SIGNATURE: 'Export one main function with a single input object.',
  UNSUPPORTED_SYNTAX: 'This editor supports JSON values, calculations, templates and one Crewflow lookup.',
  UNKNOWN_VARIABLE: 'Unknown variable.',
  DUPLICATE_NAME: 'Each variable needs its own name.',
  FORBIDDEN_PROPERTY: 'This field name is not allowed.',
  TOO_COMPLEX: 'Use a shorter expression with a return value.',
  TOO_DEEP: 'Nest fewer expressions inside each other.',
  INVALID_READ: 'Use one crewflow.read call with an available action name.',
  INVALID_JSON: 'Enter valid JSON. You can start with a sample input.',
  INVALID_INPUT: 'Use a JSON object for the input.',
  INPUT_TOO_LARGE: 'Enter a JSON object of up to 8,000 bytes.',
  INPUT_TOO_DEEP: 'Nest the input fewer levels deep.',
  INVALID_PARAMETER: 'Provide each input field with the declared type.',
  READ_NOT_PERMITTED: 'Choose a read action available to your role.',
  READ_INVALID_ARGUMENT: 'Check the value passed to crewflow.read.',
  READ_FAILED: 'The lookup could not be completed. Try again.',
  TYPE_ERROR: 'Choose a text or number field for this expression.',
  NOT_FINITE: 'The result must be a finite number.',
  MONEY_ERROR: 'Combine money only with money, or multiply it by a whole number.',
  VALUE_TOO_LARGE: 'A value is too large. Use fewer or shorter fields.',
  STEP_LIMIT: 'The function did too much work. Simplify it.',
  TIMEOUT: 'This function timed out.',
  ABORTED: 'The run was cancelled.',
  OUTPUT_TOO_LARGE: 'The result is too large. Return fewer fields.',
  NO_RESULT: 'The function returned no value. Check your input field names.',
  INTERNAL: 'The function could not run. Try again.',
});

/** One parse or run failure, safe to return to the function's owner as escaped text. */
export interface RunnerFailure {
  code: RunnerErrorCode;
  message: string;
  /** 1-based source position, when the failure belongs to a construct in the source. */
  line?: number;
  column?: number;
}

// ---------------------------------------------------------------------------------------------------------------------
// Read port: the runner's ONLY way to reach Crewflow data
// ---------------------------------------------------------------------------------------------------------------------

/** `date` accepts `today`, `tomorrow` or a real `YYYY-MM-DD` date. `integer` is a safe integer. */
export type ReadParamType = 'string' | 'number' | 'integer' | 'boolean' | 'date';

export interface ReadParamSpec {
  name: string;
  type: ReadParamType;
  required: boolean;
  /** Overrides `Limits.maxReadArgChars` downwards for this parameter. */
  maxLength?: number;
}

/** What one named, read-only lookup accepts and may return. */
export interface ReadLookupSpec {
  name: string;
  params: readonly ReadParamSpec[];
  /** The parameter a non-object argument binds to (`crewflow.read("search_staff", "Alex")`). Default: params[0]. */
  primaryParam?: string;
  /**
   * Allow-list of every key that may come back, at any depth (the same model as the AI tool output policy). Any other
   * key in a lookup result is dropped by the runner before the function sees it.
   */
  fields: readonly string[];
  /** Keys whose values are integer pence (`number` safe integer or `bigint`). They become money values. */
  penceFields?: readonly string[];
}

/** Arguments passed to a lookup: declared parameters only, validated against their types. */
export type ReadArgs = Readonly<Record<string, string | number | boolean>>;

export type ReadOutcome =
  | { ok: true; data: unknown }
  /** `not_permitted` covers unknown, forbidden and out-of-scope alike: the runner never says which. */
  | { ok: false; reason: 'not_permitted' | 'invalid_argument' | 'failed' };

/**
 * Implemented by be-exec per run, bound to the verified actor and organisation. Both methods recheck the actor's
 * CURRENT permissions; the runner trusts neither a saved trigger nor a function UUID. Both must honour `signal`.
 * A thrown error is reported as READ_FAILED and its message is never shown.
 */
export interface ReadPort {
  /** The lookup's spec if this actor may use it right now, else null (reported as READ_NOT_PERMITTED). */
  describe(name: string, signal: AbortSignal): Promise<ReadLookupSpec | null>;
  read(name: string, args: ReadArgs, signal: AbortSignal): Promise<ReadOutcome>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Results and entry points
// ---------------------------------------------------------------------------------------------------------------------

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type ParseResult = { ok: true; program: Program } | { ok: false; errors: RunnerFailure[] };

export type InputParseResult = { ok: true; value: unknown } | { ok: false; error: RunnerFailure };

export interface RunStats {
  steps: number;
  durationMs: number;
  readCalls: number;
}

export type RunResult =
  | {
      ok: true;
      /** Plain JSON. Money values are integer pence numbers. */
      value: JsonValue;
      /** What the Test tab shows: a returned string as-is, anything else as 2-space JSON. */
      text: string;
      outputBytes: number;
      stats: RunStats;
    }
  | { ok: false; error: RunnerFailure; stats: RunStats };

/** `parse(source)`: never throws. */
export type ParseFn = (source: string, limits?: Partial<Limits>) => ParseResult;

/** `parseInput(text)`: JSON text → value, with byte and depth limits checked BEFORE JSON.parse. Never throws. */
export type ParseInputFn = (text: string, limits?: Partial<Limits>) => InputParseResult;

/**
 * `evaluate(program, input, readPort, limits, signal)`: validates the input against the declared parameters, then
 * evaluates. Never throws and never rejects. `signal` is the caller's cancellation (e.g. the function's timeout); the
 * runner also enforces `Limits.wallTimeMs` itself.
 */
export type EvaluateFn = (program: Program, input: unknown, readPort: ReadPort, limits?: Partial<Limits>, signal?: AbortSignal) => Promise<RunResult>;
