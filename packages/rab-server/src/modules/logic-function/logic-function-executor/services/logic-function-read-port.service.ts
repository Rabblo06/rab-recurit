import { PermissionFlagType } from '@rab/shared';
import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';

import { localToday } from '../../../ai/prompt/local-today';
import { AiActor } from '../../../ai/services/ai-access.service';
import { addDays, dayDiff } from '../../../ai/tools/ai-date-range';
import { AiToolOutputRefused, guardToolOutput } from '../../../ai/tools/ai-output-guard';
import { AiToolRegistry } from '../../../ai/tools/ai-tool-registry.service';
import type { ReadArgs, ReadLookupSpec, ReadOutcome, ReadPort } from '../../runner/runner.contract';
import { LOGIC_FUNCTION_LOOKUP_MAX_DAYS, LOGIC_FUNCTION_LOOKUP_MAX_ROWS, LOGIC_FUNCTION_NAME_FILTER_MAX_CHARS } from '../constants/execution.constants';
import { LOGIC_FUNCTION_LOOKUP_BY_NAME, LogicFunctionLookupSpec } from '../../logic-function-permission/constants/lookup-catalogue';
import { LogicFunctionPermissionService } from '../../logic-function-permission/services/logic-function-permission.service';

/** The verified actor one run is bound to (ids from the session; timezone from the organisation row). */
export interface LogicFunctionRunActor {
  organisationId: string;
  workspaceId: string;
  userId: string;
  sessionId: string;
  timezone: string;
}

/**
 * The database reads one run has started and that have not settled yet. The port stops WAITING at the run's signal
 * (timeout / cancel), but a statement already sent keeps running until it finishes or hits the assistant read's 5 s
 * statement_timeout; the executor keeps the run's concurrency lease until `settled()` so an aborted run cannot free its
 * slot while its query still holds a connection.
 */
export class LogicFunctionInflightReads {
  private readonly pending = new Set<Promise<void>>();

  /** Registers `promise` (returned unchanged); it counts as in flight until it resolves OR rejects. */
  track<T>(promise: Promise<T>): Promise<T> {
    const done: Promise<void> = promise.then(
      () => undefined,
      () => undefined,
    );
    this.pending.add(done);
    void done.then(() => this.pending.delete(done));
    return promise;
  }

  get size(): number {
    return this.pending.size;
  }

  /** Resolves once every tracked read has settled (never rejects). */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const ARG_KEYS = new Set(['date', 'from', 'to', 'name', 'limit']);

/**
 * The be-exec `ReadPort` (runner/runner.contract.ts): the runner's ONLY way to reach Crewflow data. One port per run,
 * bound to ONE verified actor; it never takes an organisation, user or record id from the function or its input.
 *
 * Per lookup, on EVERY `describe` and EVERY `read` (nothing is cached between calls or runs):
 *   1. the name must be in the reviewed LOGIC_FUNCTION_LOOKUPS list AND (when the run names one) the program's one lookup;
 *   2. its backing AI read tool must exist (`AiToolRegistry.readLookup`);
 *   3. the tool's ONE permission flag is re-read from PostgreSQL in a fresh READ ONLY tenant transaction as the actor;
 *   4. `read` then runs the tool itself — the domain `assistant*` method, which re-checks the flag in ITS transaction
 *      (layer 2), applies the organisation-scoped query, the resource / member-access scope and RLS;
 *   5. the result is cut to the lookup's DECLARED fields (∩ the tool's own output allowlist) by the AI output guard
 *      (denylisted keys refuse the whole result; strings masked and capped; arrays ≤ 25 rows).
 * Unknown, not permitted and out-of-scope answer the SAME `not_permitted` (the runner never says which). A domain error's
 * text is never returned or logged (it could quote record data).
 */
@Injectable()
export class LogicFunctionReadPortFactory {
  private readonly logger = new Logger(LogicFunctionReadPortFactory.name);

  constructor(
    private readonly registry: AiToolRegistry,
    private readonly permission: LogicFunctionPermissionService,
  ) {}

  /**
   * A port for one run. `onlyLookup`: the program's statically named lookup (null: the program reads nothing).
   * `inflight`: where the run's database reads are tracked until they settle (the executor holds its lease until then).
   */
  create(actor: LogicFunctionRunActor, onlyLookup: string | null, inflight: LogicFunctionInflightReads = new LogicFunctionInflightReads()): ReadPort {
    return {
      describe: async (name, signal) => {
        const resolved = await this.resolve(actor, onlyLookup, name, signal, inflight);
        return resolved ? toReadSpec(resolved.spec) : null;
      },
      read: (name, args, signal) => this.read(actor, onlyLookup, name, args, signal, inflight),
    };
  }

  /** Steps 1–3: the lookup spec and its backing tool when the actor may use it RIGHT NOW, else null. */
  private async resolve(actor: LogicFunctionRunActor, onlyLookup: string | null, name: string, signal: AbortSignal, inflight: LogicFunctionInflightReads) {
    if (signal.aborted || typeof name !== 'string' || (onlyLookup !== null && name !== onlyLookup) || onlyLookup === null) return null;
    const spec = LOGIC_FUNCTION_LOOKUP_BY_NAME.get(name);
    const tool = spec ? this.registry.readLookup(spec.name) : undefined;
    if (!spec || !tool?.permission) return null;
    // The flag behind this lookup, re-read now (LogicFunctionPermissionService: own READ ONLY transaction, error refuses).
    const held = await inflight.track(this.permission.isLookupPermitted(actor, tool.permission as PermissionFlagType));
    return held && !signal.aborted ? { spec, tool } : null;
  }

  private async read(actor: LogicFunctionRunActor, onlyLookup: string | null, name: string, args: ReadArgs, signal: AbortSignal, inflight: LogicFunctionInflightReads): Promise<ReadOutcome> {
    const resolved = await this.resolve(actor, onlyLookup, name, signal, inflight);
    if (!resolved) return { ok: false, reason: signal.aborted ? 'failed' : 'not_permitted' };
    const { spec, tool } = resolved;
    const built = buildToolInput(spec, args, actor.timezone, tool.limits.maxDays ?? LOGIC_FUNCTION_LOOKUP_MAX_DAYS);
    if (!built.ok) return { ok: false, reason: 'invalid_argument' };
    const parsed = tool.input.safeParse(built.input);
    if (!parsed.success) return { ok: false, reason: 'invalid_argument' };
    let raw: Record<string, unknown>;
    try {
      // Tracked BEFORE the wait can stop at the signal: the read may outlive this call (see LogicFunctionInflightReads).
      raw = await abortable(inflight.track(tool.run(runnerActor(actor), parsed.data)), signal);
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) return { ok: false, reason: 'not_permitted' };
      // Fixed text only: the domain error could carry record data.
      if (!signal.aborted) this.logger.warn(`logic-function lookup ${spec.name} failed: read_failed`);
      return { ok: false, reason: 'failed' };
    }
    try {
      return { ok: true, data: shapeResult(spec, tool.outputKeys, raw, built.nameFilter, built.rowLimit) };
    } catch (error) {
      this.logger.warn(`logic-function lookup ${spec.name} output refused: ${error instanceof AiToolOutputRefused ? 'denylisted_key' : 'invalid'}`);
      return { ok: false, reason: 'failed' };
    }
  }
}

/** The lookup as the runner sees it: `crewflow.read("<name>", "today")` binds `date`; an object may also give range, name and limit. */
export function toReadSpec(spec: LogicFunctionLookupSpec): ReadLookupSpec {
  return {
    name: spec.name,
    primaryParam: 'date',
    params: [
      { name: 'date', type: 'date', required: false },
      { name: 'from', type: 'date', required: false },
      { name: 'to', type: 'date', required: false },
      ...(spec.nameFields.length ? [{ name: 'name', type: 'string' as const, required: false, maxLength: LOGIC_FUNCTION_NAME_FILTER_MAX_CHARS }] : []),
      ...(spec.limit ? [{ name: 'limit', type: 'integer' as const, required: false }] : []),
    ],
    fields: spec.fields,
  };
}

/** `rowLimit`: the rows the function asked for, applied AFTER the name filter (the tool is asked for the maximum then). */
type BuiltInput = { ok: true; input: Record<string, unknown>; nameFilter: string | null; rowLimit: number | null } | { ok: false };

/**
 * Lookup arguments → the backing tool's strict input: a `date` (today / tomorrow / YYYY-MM-DD, organisation-local) OR a
 * `from`+`to` range (≤ the tool's and the lookup's day bound); no date at all means today. `name` (≤ 80 characters) is a
 * case-insensitive filter applied in memory to the result; `limit` 1..25 where the tool takes one. Anything else: refused.
 */
export function buildToolInput(spec: LogicFunctionLookupSpec, args: ReadArgs, timezone: string, toolMaxDays: number): BuiltInput {
  if (!args || typeof args !== 'object' || Object.keys(args).some((k) => !ARG_KEYS.has(k))) return { ok: false };
  const day = (v: unknown): string | null => {
    if (v === 'today') return localToday(timezone);
    if (v === 'tomorrow') return addDays(localToday(timezone), 1);
    if (typeof v !== 'string' || !ISO_DAY.test(v)) return null;
    const ms = Date.parse(`${v}T00:00:00Z`);
    // A real calendar day only (no 2026-02-31 rolling over into March).
    return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === v ? v : null;
  };
  let from: string | null;
  let to: string | null;
  if (args.date !== undefined) {
    if (args.from !== undefined || args.to !== undefined) return { ok: false };
    from = to = day(args.date);
  } else if (args.from !== undefined || args.to !== undefined) {
    from = day(args.from);
    to = day(args.to);
  } else {
    from = to = localToday(timezone);
  }
  if (!from || !to) return { ok: false };
  const span = dayDiff(from, to) + 1;
  if (span < 1 || span > Math.min(toolMaxDays, LOGIC_FUNCTION_LOOKUP_MAX_DAYS)) return { ok: false };
  let nameFilter: string | null = null;
  if (args.name !== undefined) {
    if (!spec.nameFields.length || typeof args.name !== 'string' || args.name.length > LOGIC_FUNCTION_NAME_FILTER_MAX_CHARS) return { ok: false };
    nameFilter = args.name.trim().toLowerCase() || null;
  }
  const input: Record<string, unknown> = { from, to };
  let rowLimit: number | null = null;
  if (args.limit !== undefined) {
    if (!spec.limit || typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > LOGIC_FUNCTION_LOOKUP_MAX_ROWS) return { ok: false };
    rowLimit = args.limit;
  }
  // With a name filter the tool is asked for its maximum and the function's limit is applied after filtering, so a match
  // past the first N rows is not lost (the filter still sees at most LOGIC_FUNCTION_LOOKUP_MAX_ROWS rows of the window).
  if (spec.limit) input.limit = nameFilter ? LOGIC_FUNCTION_LOOKUP_MAX_ROWS : (rowLimit ?? LOGIC_FUNCTION_LOOKUP_MAX_ROWS);
  return { ok: true, input, nameFilter, rowLimit };
}

/**
 * The name filter (in memory, declared text fields only), then the AI output guard with the lookup's DECLARED fields ∩
 * the tool's allowlist: nothing undeclared ever reaches the function, a denylisted key refuses the result.
 */
export function shapeResult(spec: LogicFunctionLookupSpec, toolKeys: readonly string[], raw: Record<string, unknown>, nameFilter: string | null, rowLimit: number | null = null): unknown {
  let value: Record<string, unknown> = raw;
  if (nameFilter && spec.rows && Array.isArray(raw[spec.rows])) {
    const rows = (raw[spec.rows] as unknown[]).filter((row) =>
      spec.nameFields.some((f) => {
        const text = row && typeof row === 'object' ? (row as Record<string, unknown>)[f] : undefined;
        return typeof text === 'string' && text.toLowerCase().includes(nameFilter);
      }),
    );
    const kept = rowLimit ? rows.slice(0, rowLimit) : rows;
    value = { ...raw, [spec.rows]: kept, ...(typeof raw.listed === 'number' ? { listed: kept.length } : {}) };
  }
  const tool = new Set(toolKeys);
  const allowed = new Set(spec.fields.filter((f) => tool.has(f)));
  return guardToolOutput(value, { allowedKeys: allowed, maxRows: LOGIC_FUNCTION_LOOKUP_MAX_ROWS });
}

/** The read tools use only the ids (tenant context) and the timezone of their actor; no model, no cached flags. */
function runnerActor(actor: LogicFunctionRunActor): AiActor {
  return { ...actor, permissions: new Set(), model: undefined as unknown as AiActor['model'], realProviderPermitted: false };
}

/**
 * Stops WAITING at the signal; it does not cancel the read (the statement itself is bounded by the assistant read's 5 s
 * statement_timeout). The read stays tracked in the run's LogicFunctionInflightReads until it settles.
 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}
