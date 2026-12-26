import { Injectable } from '@nestjs/common';

import type { LogicFunctionGuidedSpec, LogicFunctionMode } from '../../contract/logic-function.contract';
import { sanitizeFailure } from '../../runner/redaction';
import { DEFAULT_LIMITS, JsonValue, Limits, ReadOutcome, RUNNER_ERROR_MESSAGES, RunnerErrorCode, RunnerFailure } from '../../runner/runner.contract';
import { LogicFunctionDriverService } from '../../logic-function-drivers/services/logic-function-driver.service';
import type { LogicFunctionDriver } from '../../logic-function-drivers/interfaces/logic-function-driver.interface';
import {
  LOGIC_FUNCTION_MAX_INPUT_BYTES,
  LOGIC_FUNCTION_MAX_INPUT_DEPTH,
  LOGIC_FUNCTION_MAX_OUTPUT_BYTES,
  LOGIC_FUNCTION_MAX_SOURCE_BYTES,
  LOGIC_FUNCTION_SERVER_MAX_WALL_MS,
  LOGIC_FUNCTION_TIMEOUT_MAX_SECONDS,
  LOGIC_FUNCTION_TIMEOUT_MIN_SECONDS,
} from '../constants/execution.constants';
import { LOGIC_FUNCTION_LOOKUP_BY_NAME } from '../../logic-function-permission/constants/lookup-catalogue';
import { LogicFunctionNotAvailableException } from '../exceptions/execution.exceptions';
import { LogicFunctionAuditService } from './logic-function-audit.service';
import { LogicFunctionInflightReads, LogicFunctionReadPortFactory, LogicFunctionRunActor } from './logic-function-read-port.service';
import { LogicFunctionPermissionService, LogicFunctionProviderState, LogicFunctionRunGate, LogicFunctionRunIds } from '../../logic-function-permission/services/logic-function-permission.service';
import { LogicFunctionExecutionThrottleService } from '../../logic-function-execution-throttle/services/logic-function-execution-throttle.service';

export type { LogicFunctionProviderState, LogicFunctionRunGate, LogicFunctionRunIds } from '../../logic-function-permission/services/logic-function-permission.service';

/** What is run: a draft's or a saved record's program, never trusted beyond its shape (re-parsed on every run). */
export interface LogicFunctionProgram {
  mode: LogicFunctionMode;
  source: string;
  guided: LogicFunctionGuidedSpec | null;
  timeoutSeconds: number;
}

export interface LogicFunctionRunMeta {
  action: 'tested' | 'executed';
  trigger: 'test' | 'ai_tool';
  functionId: string | null;
  version: number | null;
}

/** The answer of one run. A failure changes nothing and carries a fixed code + text (+ a source position). */
export type LogicFunctionRunView =
  | { ok: true; value: JsonValue; text: string; outputBytes: number; durationMs: number; provider: LogicFunctionProviderState }
  | { ok: false; error: RunnerFailure; durationMs: number; provider: LogicFunctionProviderState };

const GUIDED_INPUT_KEYS = new Set(['date', 'name']);

/**
 * ONE run of a logic function, for the Test tab (draft or saved) and for a saved AI tool. Layer 2 of every run:
 *   1. `gate`: the actor's AI gates RE-READ from PostgreSQL for this run (`AiAccessService.assertFunctionRunAllowed`:
 *      session, account, organisation, `ai.use`, workspace, CEO / current Initial Manager eligibility, the platform and
 *      organisation AI switches) → refusal is the uniform 404 LOGIC_FUNCTION_NOT_AVAILABLE. No cache, no JWT.
 *   2. `execute`: rate + concurrency lease (429 / 503 fail closed), a wall-time AbortSignal (the function's timeout,
 *      capped at LOGIC_FUNCTION_SERVER_MAX_WALL_MS), the source re-parsed by the runner, a ReadPort bound to this actor
 *      that re-checks each lookup's flag on every call, then the audit row. Results come only from the runner's
 *      evaluation of real reads; nothing is simulated and nothing but the audit row is written.
 * A UUID or a saved trigger grants nothing: callers load a saved function as the owner (404 otherwise) AFTER the gate.
 */
@Injectable()
export class LogicFunctionExecutorService {
  constructor(
    private readonly permission: LogicFunctionPermissionService,
    private readonly throttle: LogicFunctionExecutionThrottleService,
    private readonly readPorts: LogicFunctionReadPortFactory,
    private readonly audit: LogicFunctionAuditService,
    private readonly drivers: LogicFunctionDriverService,
  ) {}

  /** The permission check of this run (LogicFunctionPermissionService.assertCanRun): every caller runs it first. */
  gate(ids: LogicFunctionRunIds): Promise<LogicFunctionRunGate> {
    return this.permission.assertCanRun(ids);
  }

  /**
   * Runs `program` on `input` (`text`: the editor's JSON text, parsed with the runner's byte and depth limits BEFORE
   * JSON.parse; `value`: AI tool arguments the registry already parsed strictly). Throws only the limiter's 429 / 503;
   * every other failure is the `{ ok: false }` answer.
   */
  async execute(gate: LogicFunctionRunGate, program: LogicFunctionProgram, input: { text: string } | { value: unknown }, meta: LogicFunctionRunMeta, external?: AbortSignal): Promise<LogicFunctionRunView> {
    // The driver for this run: the disabled driver (platform AI off) refuses with the uniform 404 before any slot is taken.
    const driver = this.drivers.driver();
    if (driver.kind === 'disabled') throw new LogicFunctionNotAvailableException();
    const lease = await this.throttle.admit(gate.actor);
    const wallMs = effectiveWallMs(program.timeoutSeconds);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, wallMs);
    const onExternal = () => controller.abort();
    if (external?.aborted) controller.abort();
    else external?.addEventListener('abort', onExternal, { once: true });
    const started = Date.now();
    const inflight = new LogicFunctionInflightReads();
    let outcome: Outcome;
    try {
      outcome = await this.evaluate(driver, gate.actor, program, input, runLimits(wallMs), controller.signal, inflight);
    } catch {
      outcome = failure('INTERNAL');
    } finally {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternal);
      // A timed-out / cancelled run answers now, but its slot is freed only once every read it started has settled:
      // the port stops waiting at the signal, the statement keeps running (≤ the 5 s statement_timeout, and the lease
      // TTL still frees a slot whose process died). Nothing in flight (the usual case): released before answering.
      if (inflight.size) void inflight.settled().then(() => lease.release()).catch(() => undefined);
      else await lease.release();
    }
    // Stopped by our own wall-time limit: always TIMEOUT, whichever node the runner was at.
    if (!outcome.ok && timedOut && (outcome.error.code === 'ABORTED' || outcome.error.code === 'READ_FAILED' || outcome.error.code === 'TIMEOUT')) outcome = { ok: false, error: timeoutFailure(program.timeoutSeconds, wallMs) };
    // Redaction (Twenty's executor redacts errors too; ours are fixed codes): no stack, path, URL or record text leaves.
    if (!outcome.ok && outcome.error.code !== 'TIMEOUT') outcome = { ok: false, error: sanitizeFailure(outcome.error) };
    const durationMs = Date.now() - started;
    const audited = await this.audit.record(gate.actor, { ...meta, outcome: outcome.ok ? 'ok' : outcome.error.code, durationMs });
    // No unaudited data release: a successful result whose audit row failed is withheld.
    if (outcome.ok && !audited) outcome = failure('INTERNAL');
    return outcome.ok
      ? { ok: true, value: outcome.value, text: outcome.text, outputBytes: outcome.outputBytes, durationMs, provider: gate.provider }
      : { ok: false, error: outcome.error, durationMs, provider: gate.provider };
  }

  private async evaluate(driver: LogicFunctionDriver, actor: LogicFunctionRunActor, program: LogicFunctionProgram, input: { text: string } | { value: unknown }, limits: Limits, signal: AbortSignal, inflight: LogicFunctionInflightReads): Promise<Outcome> {
    let value: unknown;
    if ('text' in input) {
      const parsed = driver.parseInput(input.text, limits);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      value = parsed.value;
    } else {
      // The same byte bound the runner applies to editor text (compact JSON, UTF-8).
      if (jsonBytesOf(input.value) > limits.maxInputBytes) return failure('INPUT_TOO_LARGE');
      value = input.value;
    }
    if (program.mode === 'guided') return this.evaluateGuided(actor, program.guided, value, limits, signal, inflight);
    const parsed = driver.parse(program.source, limits);
    if (!parsed.ok) return { ok: false, error: parsed.errors[0] ?? safeFailure('SYNTAX_ERROR') };
    const port = this.readPorts.create(actor, parsed.program.readLookup, inflight);
    const result = await driver.evaluate(parsed.program, value, port, limits, signal);
    if (!result.ok) return { ok: false, error: result.error };
    if (result.outputBytes > limits.maxOutputBytes) return failure('OUTPUT_TOO_LARGE');
    return { ok: true, value: result.value, text: result.text, outputBytes: result.outputBytes };
  }

  /**
   * Guided mode: ONE permitted lookup with its saved date / name filter and limit; the Test input (or the AI tool's
   * arguments) may give `date` and `name` (strings) for this run only. The same ReadPort as code mode (flag re-check,
   * domain read, declared fields).
   */
  private async evaluateGuided(actor: LogicFunctionRunActor, guided: LogicFunctionGuidedSpec | null, value: unknown, limits: Limits, signal: AbortSignal, inflight: LogicFunctionInflightReads): Promise<Outcome> {
    if (!guided || typeof guided.lookup !== 'string') return failure('INVALID_READ');
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return failure('INVALID_INPUT');
    const given = value as Record<string, unknown>;
    if (Object.keys(given).some((k) => !GUIDED_INPUT_KEYS.has(k)) || Object.values(given).some((v) => v !== undefined && typeof v !== 'string')) return failure('INVALID_PARAMETER');
    const port = this.readPorts.create(actor, guided.lookup, inflight);
    if (!(await port.describe(guided.lookup, signal))) return failure(signal.aborted ? 'ABORTED' : 'READ_NOT_PERMITTED');
    const date = (given.date as string | undefined) ?? guided.dateFilter ?? 'today';
    const name = (given.name as string | undefined) ?? guided.nameFilter ?? undefined;
    // Only the arguments this lookup takes: a lookup without a limit (fill rate, venue summary, availability) gets none.
    const takesLimit = LOGIC_FUNCTION_LOOKUP_BY_NAME.get(guided.lookup)?.limit === true;
    const read: ReadOutcome = await port.read(guided.lookup, { date, ...(name ? { name } : {}), ...(takesLimit ? { limit: guided.limit } : {}) }, signal);
    if (!read.ok) {
      if (signal.aborted) return failure('ABORTED');
      return failure(read.reason === 'not_permitted' ? 'READ_NOT_PERMITTED' : read.reason === 'invalid_argument' ? 'READ_INVALID_ARGUMENT' : 'READ_FAILED');
    }
    const data = (read.data ?? null) as JsonValue;
    const outputBytes = jsonBytesOf(data);
    if (outputBytes > limits.maxOutputBytes) return failure('OUTPUT_TOO_LARGE');
    return { ok: true, value: data, text: JSON.stringify(data, null, 2), outputBytes };
  }
}

type Outcome = { ok: true; value: JsonValue; text: string; outputBytes: number } | { ok: false; error: RunnerFailure };

/** The run's limits: the runner defaults, tightened to this module's input / depth / output bounds, with the wall time. */
export function runLimits(wallMs: number): Limits {
  return Object.freeze({
    ...DEFAULT_LIMITS,
    maxSourceBytes: LOGIC_FUNCTION_MAX_SOURCE_BYTES,
    maxInputBytes: LOGIC_FUNCTION_MAX_INPUT_BYTES,
    maxJsonDepth: LOGIC_FUNCTION_MAX_INPUT_DEPTH,
    maxOutputBytes: LOGIC_FUNCTION_MAX_OUTPUT_BYTES,
    wallTimeMs: wallMs,
  });
}

/** The function's own timeout (an integer 1..900 s; anything else: the 1 s floor), capped by the server. */
export function effectiveWallMs(timeoutSeconds: number): number {
  const seconds = Number.isInteger(timeoutSeconds) ? Math.min(Math.max(timeoutSeconds, LOGIC_FUNCTION_TIMEOUT_MIN_SECONDS), LOGIC_FUNCTION_TIMEOUT_MAX_SECONDS) : LOGIC_FUNCTION_TIMEOUT_MIN_SECONDS;
  return Math.min(seconds * 1000, LOGIC_FUNCTION_SERVER_MAX_WALL_MS);
}

/**
 * TIMEOUT with the EFFECTIVE limit in its text: the function's own timeout, or the server cap when that is lower
 * (owner-pending: the cap narrows the 1..900 s spec, LOGIC_FUNCTION_SERVER_MAX_WALL_MS).
 */
export function timeoutFailure(timeoutSeconds: number, wallMs: number): RunnerFailure {
  const seconds = Math.round(wallMs / 1000);
  const capped = Number.isInteger(timeoutSeconds) && timeoutSeconds * 1000 > wallMs;
  const message = capped
    ? `Stopped after ${seconds} seconds: the server runs a function for at most ${seconds} seconds (this function's timeout is ${timeoutSeconds} seconds).`
    : `Stopped after ${seconds} seconds: this function's timeout.`;
  return { code: 'TIMEOUT', message };
}

function failure(code: RunnerErrorCode): { ok: false; error: RunnerFailure } {
  return { ok: false, error: safeFailure(code) };
}

function safeFailure(code: RunnerErrorCode): RunnerFailure {
  return { code, message: RUNNER_ERROR_MESSAGES[code] };
}

function jsonBytesOf(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
