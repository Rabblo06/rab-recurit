import { randomUUID } from 'node:crypto';

import {
  AI_TURN_TRANSITIONS,
  AiAnyErrorCodeType,
  AiErrorCode,
  AiErrorCodeType,
  AiModelLevel,
  AiToolCallSummaryV2,
  AiTurnStatus,
  AiTurnStatusType,
  assertTransition,
} from '@rab/shared';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModelMessage } from 'ai';
import { EntityManager, QueryFailedError } from 'typeorm';

import { AiLevelResolutionFacts, isAiModelLevel } from '../../../engine/core-modules/ai/ai-levels';
import { localToday } from '../prompt/local-today';
import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { AiTurnJobDataV2 } from '../../../engine/worker-shared/ai-jobs.contract';
import { AiTurnJobData, aiTurnDeferredJobId, aiTurnPromotedJobId } from '../../../engine/worker-shared/ai-queue.constants';
import {
  AI_CANCEL_POLL_MS,
  AI_HEARTBEAT_MAX_CONSECUTIVE_ERRORS,
  AI_HISTORY_MAX_MESSAGES,
  AI_MAX_STORED_CONTENT_CHARS,
  AI_QUEUED_WAIT_EXTRA_MS,
  AI_STREAM_FLUSH_CHARS,
  AI_STREAM_FLUSH_MS,
  AI_TURN_DEFER_MAX_MS,
  AI_TURN_DEFER_MIN_MS,
  AI_TURN_HEARTBEAT_MS,
  AI_TURN_LEASE_MS,
  AI_TURN_LEASE_RENEW_MS,
} from '../constants/ai.constants';
import {
  AiCheckpointResult,
  AiClaimResult,
  AiHeartbeatTick,
  AiTurnCheckpoint,
  AiTurnFinalisation,
  AiTurnHeartbeat,
  AiTurnIds,
  AiTurnOutcomeV2,
  AiTurnPause,
  AiTurnStatePrimitives,
} from '../contracts/turn';
import { AiCatalogueModel, isRealProvider } from '../../../engine/core-modules/ai/models/catalog';
import { AiStepUsage, stepCostUsdMicros, turnCostBreakdown, worstCaseStepUsdMicros } from '../../../engine/core-modules/ai/models/cost';
import { AiAccessRevokedError } from '../exceptions/ai.exceptions';
import { AiBeforeStepInfo, AiStepRefusedError, ModelGatewayService } from '../gateway/model-gateway.service';
import { AiRecordRefAllowlist, filterRecordRefs } from '../prompt/record-refs';
import { buildSystemPrompt, wrapToolData } from '../prompt/system-prompt';
import { maskSensitiveText } from '../tools/ai-output-guard';
import { AiToolRunContextV2, AiToolRunEmitter, AiTurnToolBinding } from '../contracts/tools';
import { AiToolRegistry } from '../tools/ai-tool-registry.service';
import { AiSkillService } from './ai-skill.service';
import { AiAccessService, AiActor, PLATFORM_NOT_READY, REAL_PROVIDER_NOT_PERMITTED } from './ai-access.service';
import { AiConfigService } from './ai-config.service';
import { AiCostMeterService, AiMeterSeedLoaders } from './ai-cost-meter.service';
import { AiQuotaService, utcDay } from './ai-quota.service';
import { returningRows } from './ai-query-rows';
import { AiRedisSubscriberProvider } from './ai-redis-subscriber.provider';
import { AiStreamService, parseCancel } from './ai-stream.service';
import { AiTurnQueueService } from './ai-turn-queue.service';
import { AiUsageService } from './ai-usage.service';
import { AiUsageLedgerService } from './ai-usage-ledger.service';

/** What the Worker processor receives for one `ai-turn` job (Phase 2 adds `deferred`; Batch 3 S7 `waiting_for_input`). */
export type AiTurnOutcome = AiTurnOutcomeV2;
type AbortReason =
  | 'timeout'
  | 'cancel'
  | 'shutdown'
  | 'token_limit'
  | 'access_revoked'
  | 'budget'
  | 'user_budget'
  | 'context_full'
  | 'meter_unavailable'
  | 'content_refused'
  | 'not_ready'
  | 'heartbeat_failed';

interface ClaimedTurn {
  id: string;
  conversationId: string;
  /** null for a 5b continuation turn (it continues `continuesTurnId`; there is no new question). */
  requestMessageId: string | null;
  sessionId: string;
  reservedTokens: number;
  createdAt: Date;
  /** BUG-011: the UTC day (YYYY-MM-DD) the turn's reservation was taken against; every refund / adjustment goes there. */
  budgetDay: string;
  leaseToken: string;
  /** C1 / CD-1: the level named on submit (the queued row's `level`); undefined = the organisation's chat level. */
  requestedLevel?: AiModelLevel;
  /** 5b: the paused turn this continuation continues, and the decided proposal (both from the turn row, never job data). */
  continuesTurnId?: string;
  continuationRef?: string;
  /** Batch 3 S7: the answered input request this continuation continues (from the turn row, never job data). */
  continuationInputRef?: string;
}

interface TurnRow {
  id: string;
  status: AiTurnStatusType;
  session_id: string;
  reserved_tokens: number;
  request_message_id: string | null;
  level: string | null;
  continues_turn_id: string | null;
  continuation_ref: string | null;
  continuation_input_ref: string | null;
  lease_expires_at: Date | null;
  created_at: Date;
  /** BUG-011: `budget_day` as text, or the created_at day for a row from before BUG-011. */
  budget_day: string;
  waited_ms?: string | number | null;
}

/** What the Worker already holds about a running turn (finalise): BUG-011 adds the reservation's UTC day. */
interface KnownTurn {
  createdAt: Date;
  reservedTokens: number;
  budgetDay: string;
}

type ClaimOutcome =
  | { kind: 'claimed'; turn: ClaimedTurn; interruptedPredecessor: { id: string; content: string } | null }
  | { kind: 'skipped'; reason: 'not_found' | 'not_queued' | 'cancelled' }
  /** This turn's own Worker died (expired lease): ended AI_WORKER_INTERRUPTED, its last checkpoint kept. */
  | { kind: 'interrupted'; content: string; successorId: string | null }
  | { kind: 'deferred'; waitedMs: number }
  | { kind: 'wait_cap_exceeded'; reservedTokens: number; createdAt: Date; budgetDay: string };

/** Re-exported for existing importers; the pure function lives in prompt/local-today.ts (p8 merge, R5). */
export { localToday };

const MAX_TOOL_CALL_SUMMARIES = 32;

/**
 * The ids of an `ai-turn` job, or null for anything malformed (the job is then skipped, nothing read). A Phase 1 v1 job
 * still in Redis at deploy is accepted as `{ v: 2, kind: 'turn' }` (ai-jobs.contract.ts). Every field is a LOOKUP INPUT.
 */
export function turnJobIds(job: unknown): AiTurnIds | null {
  if (!job || typeof job !== 'object') return null;
  const j = job as Partial<AiTurnJobData> & Partial<Omit<AiTurnJobDataV2, 'v'>> & { v?: unknown };
  // 5b: a `resume` job runs the same step loop; its references are read from the turn row, never from the job.
  if (!(j.v === 1 || (j.v === 2 && (j.kind === 'turn' || String(j.kind) === 'resume')))) return null;
  const ids = [j.turnId, j.conversationId, j.organisationId, j.workspaceId, j.userId];
  // Present, bounded strings; whether they name a real row is decided by the RLS-bound lookup (a forged one matches none).
  if (!ids.every((v) => typeof v === 'string' && v.length > 0 && v.length <= 64)) return null;
  return { turnId: j.turnId!, conversationId: j.conversationId!, organisationId: j.organisationId!, workspaceId: j.workspaceId!, userId: j.userId! };
}

/** Back-off of a deferred claim: 1 s at first, growing with the wait, never above 5 s. */
export function deferDelayMs(waitedMs: number): number {
  return Math.min(AI_TURN_DEFER_MAX_MS, Math.max(AI_TURN_DEFER_MIN_MS, Math.round((Number.isFinite(waitedMs) ? waitedMs : 0) / 3)));
}

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { driverError?: { code?: string }; code?: string })?.driverError?.code ?? (error as { code?: string })?.code;
  return (error instanceof QueryFailedError || typeof code === 'string') && code === '23505';
}

/**
 * The bounded history as model messages. For a REAL provider every user-typed message is masked first (security 3.4 /
 * D18): anything shaped like an email address, a UK NI number, a sort code / account number or a phone number is
 * replaced. Stored text is unchanged. This cannot police free text completely (a name, an address written in words or
 * a deliberately disguised number still gets through); the system prompt, the synthetic-data-only rule and the tools'
 * output allowlists are the other layers.
 */
export function toModelHistory(rows: Array<{ role: 'user' | 'assistant'; content: string }>, opts: { maskUserInput: boolean }): ModelMessage[] {
  // 5b: a paused turn that only proposed (no text) has empty content; an empty assistant message is never sent.
  return rows
    .filter((r) => r.role === 'user' || r.content.length > 0)
    .map((r) => ({ role: r.role, content: opts.maskUserInput && r.role === 'user' ? maskSensitiveText(r.content) : r.content }) as ModelMessage);
}

/**
 * Tool summaries with their `offset` into the turn's content (AiToolCallSummaryV2, step ordering): the n-th summary of a
 * tool takes the content length at that tool's n-th `tool-call` stream part. Metadata only, bounded. An offset of 0 (a
 * call before any text — the common case) is OMITTED: an absent offset means 0, which also keeps Phase 1 rows and their
 * exact-shape readers unchanged.
 */
export function withOffsets(calls: readonly AiToolCallSummaryV2[], offsets: ReadonlyArray<{ name: string; offset: number }>): AiToolCallSummaryV2[] {
  const used = new Set<number>();
  return calls.slice(0, MAX_TOOL_CALL_SUMMARIES).map((c) => {
    if (typeof c.offset === 'number') return { ...c };
    const i = offsets.findIndex((o, idx) => !used.has(idx) && o.name === c.name);
    if (i < 0) return { ...c };
    used.add(i);
    return offsets[i]!.offset > 0 ? { ...c, offset: offsets[i]!.offset } : { ...c };
  });
}

/**
 * S2: what a turn stores (checkpoint and terminal write): the content with every record reference that no tool result of
 * this turn named removed (`filterRecordRefs`), and the tool summaries' offsets moved with the text (an offset that lands
 * on 0 is omitted, the Phase 2 convention). Pure.
 */
export function storedTurnContent(content: string, calls: readonly AiToolCallSummaryV2[], allowed: AiRecordRefAllowlist): { content: string; toolCalls: AiToolCallSummaryV2[] } {
  const filtered = filterRecordRefs(content, allowed);
  return {
    content: filtered.text,
    toolCalls: calls.map((c) => {
      if (typeof c.offset !== 'number') return c;
      const offset = filtered.offsetOf(c.offset);
      if (offset > 0) return offset === c.offset ? c : { ...c, offset };
      const rest: AiToolCallSummaryV2 = { ...c };
      delete rest.offset;
      return rest;
    }),
  };
}

/**
 * THE 2-second turn heartbeat (Phase 2 §2.2, resolution X-10 — ONE timer per turn): each tick runs the built-in steps
 * (access re-check → checkpoint → slot refresh) and then every `onTick` subscriber, in registration order. A tick never
 * overlaps the previous one (a slow tick skips the next interval rather than queueing it). A subscriber that throws stops
 * the remaining subscribers of that tick and is reported to `onSubscriberError`, which aborts the turn (fail closed).
 * Phase 3 (3w) registers its permission fingerprint re-check here; nothing may start a second interval for it.
 */
export class AiTurnHeartbeatTimer implements AiTurnHeartbeat {
  private readonly subscribers = new Set<(tick: AiHeartbeatTick) => Promise<void> | void>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private stopped = false;
  private ticks = 0;

  constructor(
    private readonly steps: (tick: AiHeartbeatTick) => Promise<void>,
    private readonly onSubscriberError: (error: unknown) => void,
    readonly intervalMs: number = AI_TURN_HEARTBEAT_MS,
  ) {}

  onTick(subscriber: (tick: AiHeartbeatTick) => Promise<void> | void): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.subscribers.clear();
  }

  /** One tick (public for tests). Returns false when it was skipped (stopped, or the previous tick is still running). */
  async tick(): Promise<boolean> {
    if (this.busy || this.stopped) return false;
    this.busy = true;
    try {
      const tick: AiHeartbeatTick = { tickNumber: ++this.ticks, at: new Date() };
      await this.steps(tick);
      for (const subscriber of [...this.subscribers]) {
        if (this.stopped) break;
        try {
          await subscriber(tick);
        } catch (error) {
          this.onSubscriberError(error);
          break;
        }
      }
      return true;
    } finally {
      this.busy = false;
    }
  }
}

/**
 * Running cost of one turn (estimated micro-USD), the open per-step reservations not yet settled, and (7b) every settled
 * step's usage for the terminal breakdown plus the context facts for the usage ledger (C1 CD-6).
 */
interface CostLedger {
  model: AiCatalogueModel | null;
  day: string;
  settledMicros: number;
  open: number[];
  stepUsages: AiStepUsage[];
  /** The worst case reserved for the most recent step (the clean-stop yardstick for the next one). */
  lastReservedMicros: number;
  lastStepInputTokens: number | null;
  contextLimitTokens: number | null;
}

const NO_USAGE = Object.freeze({ inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsdMicros: 0, steps: 0 });

/**
 * The rab-ai Worker step loop (docs/ai/PHASE1_PLAN.md §2, PHASE2_TWENTY_PLAN.md §2.1–§2.2). Runs ONLY in the Worker
 * process (`AiWorkerCoreModule`, P2-C11), on the restricted `crewflow_app` connection, through TenantContextService —
 * never an owner or bypass credential.
 *
 *  1. CLAIM the turn (queued → running, lease token) under RLS bound to the job's ids; a forged id matches nothing; a
 *     duplicate delivery of a running turn is skipped; a running turn whose lease expired (dead Worker) ends
 *     AI_WORKER_INTERRUPTED with its last checkpoint kept — the model is never called twice for one turn. A queued
 *     successor whose predecessor is still running DEFERS (row unchanged, a delayed `ai-turn.<id>.w<n>` job), and fails
 *     AI_SERVICE_UNAVAILABLE (refunded) once it has waited AI_TURN_TIMEOUT_SECONDS + 60 s.
 *  2. REBUILD authority from PostgreSQL (session, membership/workspace, account, organisation, maintenance, ai.use,
 *     eligibility, both switches); anything missing stops the turn before the model is called.
 *  3. Load the bounded history in its own short transaction (closed before the model runs — no transaction is ever held
 *     across a model call; each tool, checkpoint and lease renewal opens its own).
 *  4. Offer only the tools the actor may use; call the model gateway (step limit, output limit, timeout, abort).
 *  5. Stream coalesced text deltas and tool names to the turn's Redis stream. THE 2 s heartbeat re-checks access,
 *     checkpoints `content` + `tool_calls` under the lease compare-and-set and refreshes the conversation's org slot; the
 *     cancel flag (500 ms), the cancel channel hint (re-confirmed against the flag / the database), the lease (15 s),
 *     the per-turn token ceiling and the timeout are watched too.
 *  6. FINALISE exactly once (compare-and-set on status + lease token): bounded content, tool metadata, token counts,
 *     `ai_usage_daily`, audit — in one transaction; then reconcile the budget reservation, hand the conversation's slot
 *     to the queued successor (promotion job) or release it, and publish `done`.
 */
@Injectable()
export class AiTurnRunnerService implements Omit<AiTurnStatePrimitives, 'pause'> {
  private readonly logger = new Logger('AiTurnRunner');
  private readonly inflight = new Map<string, (reason: AbortReason) => void>();
  private readonly ledgers = new Map<string, CostLedger>();
  private readonly lastCheckpoint = new Map<string, string>();
  private readonly heartbeatObservers = new Set<(turnId: string, heartbeat: AiTurnHeartbeat) => void>();

  constructor(
    private readonly config: AiConfigService,
    private readonly access: AiAccessService,
    private readonly quota: AiQuotaService,
    private readonly streams: AiStreamService,
    private readonly usage: AiUsageService,
    private readonly costMeter: AiCostMeterService,
    private readonly gateway: ModelGatewayService,
    private readonly registry: AiToolRegistry,
    private readonly audit: AuditService,
    private readonly tenantContext: TenantContextService,
    // 7b: the per-turn usage ledger (one row per terminal turn, in the terminal transaction; the per-user cost seed).
    private readonly usageLedger: AiUsageLedgerService,
    // Phase 2. Always provided by AiWorkerCoreModule; optional only so a hand-built unit harness keeps compiling. Without
    // the queue a successor that must defer fails closed (AI_SERVICE_UNAVAILABLE); without the subscriber the cancel flag
    // and the database remain the (slower) cancel paths.
    @Optional() private readonly queue?: AiTurnQueueService,
    @Optional() private readonly subscriber?: AiRedisSubscriberProvider,
    // 4w: the skill reader (catalogue lines for the prompt). Always provided by AiCoreModule; without it no skill line is
    // listed (fewer capabilities, never more).
    @Optional() private readonly skills?: AiSkillService,
  ) {}

  /** Graceful Worker shutdown: every in-flight turn is aborted and finalised as AI_WORKER_INTERRUPTED (checkpoint kept). */
  abortAll(): number {
    for (const abort of this.inflight.values()) abort('shutdown');
    return this.inflight.size;
  }

  get inflightCount(): number {
    return this.inflight.size;
  }

  /**
   * Registers a callback told about every turn's heartbeat when the turn starts (e.g. a Phase 3 fingerprint re-check
   * registering on `onTick`, or a test's dummy subscriber). Returns its removal function.
   */
  observeHeartbeats(observer: (turnId: string, heartbeat: AiTurnHeartbeat) => void): () => void {
    this.heartbeatObservers.add(observer);
    return () => {
      this.heartbeatObservers.delete(observer);
    };
  }

  async run(job: AiTurnJobData | AiTurnJobDataV2): Promise<AiTurnOutcome> {
    const ids = turnJobIds(job);
    if (!ids) return 'skipped';
    const ctx = this.ctxOf(ids);
    let claimed: ClaimOutcome;
    try {
      claimed = await this.claimTurn(ctx, ids);
    } catch (error) {
      // A concurrent claim of this conversation won the one-running index: the row is unchanged, try again shortly.
      if (isUniqueViolation(error)) claimed = { kind: 'deferred', waitedMs: 0 };
      else throw error;
    }
    switch (claimed.kind) {
      case 'skipped':
        return 'skipped';
      case 'interrupted':
        // The reservation stays charged (the dead attempt may have consumed tokens); the slot passes to a queued successor
        // or is released, and the stream is closed with the kept checkpoint.
        await this.afterTerminal(ids, claimed.successorId);
        await this.streams.publishQuietly(ids.conversationId, ids.turnId, { type: 'done', turnId: ids.turnId, status: 'failed', errorCode: AiErrorCode.WORKER_INTERRUPTED, content: claimed.content });
        return 'failed';
      case 'deferred':
        return this.defer(ctx, ids, claimed.waitedMs);
      case 'wait_cap_exceeded':
        await this.quota.adjustBudget(ids.organisationId, claimed.budgetDay, -claimed.reservedTokens);
        await this.streams.publishQuietly(ids.conversationId, ids.turnId, { type: 'done', turnId: ids.turnId, status: 'failed', errorCode: AiErrorCode.SERVICE_UNAVAILABLE, content: '' });
        return 'failed';
      case 'claimed':
        if (claimed.interruptedPredecessor) {
          const p = claimed.interruptedPredecessor;
          await this.streams.publishQuietly(ids.conversationId, p.id, { type: 'done', turnId: p.id, status: 'failed', errorCode: AiErrorCode.WORKER_INTERRUPTED, content: p.content });
        }
        return this.execute(ctx, ids, claimed.turn);
    }
  }

  /** Contract primitive (P2 §7): the claim alone. `run` is the Worker entry point and uses the same transaction. */
  async claim(ids: AiTurnIds): Promise<AiClaimResult> {
    const outcome = await this.claimTurn(this.ctxOf(ids), ids).catch((error) => {
      if (isUniqueViolation(error)) return { kind: 'deferred' as const, waitedMs: 0 };
      throw error;
    });
    switch (outcome.kind) {
      case 'claimed':
        return { outcome: 'claimed', leaseToken: outcome.turn.leaseToken };
      case 'deferred':
        return { outcome: 'deferred', retryInMs: deferDelayMs(outcome.waitedMs) };
      case 'wait_cap_exceeded':
        return { outcome: 'skipped', reason: 'wait_cap_exceeded' };
      case 'interrupted':
        return { outcome: 'skipped', reason: 'not_queued' };
      case 'skipped':
        return { outcome: 'skipped', reason: outcome.reason };
    }
  }

  /**
   * Contract primitive: writes `content` + `tool_calls` + `checkpointed_at` while THIS lease still holds (compare-and-set
   * on status + lease token, its own short transaction). `lease_lost` = 0 rows: the caller aborts and never writes again.
   */
  async checkpoint(ids: AiTurnIds, leaseToken: string, checkpoint: AiTurnCheckpoint): Promise<AiCheckpointResult> {
    const content = checkpoint.content.slice(0, AI_MAX_STORED_CONTENT_CHARS);
    const toolCalls = JSON.stringify(checkpoint.toolCalls.slice(0, MAX_TOOL_CALL_SUMMARIES));
    const signature = `${content.length}:${toolCalls}`;
    if (this.lastCheckpoint.get(ids.turnId) === signature) return 'unchanged';
    const rows = await this.tenantContext.runInTenantContext(this.ctxOf(ids), (m) =>
      returningRows<{ id: string }>(
        m,
        `UPDATE core.ai_message SET content = $3, tool_calls = $4::jsonb, checkpointed_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'running' AND lease_token = $2 RETURNING id`,
        [ids.turnId, leaseToken, content, toolCalls],
      ),
    );
    if (!rows || rows.length === 0) return 'lease_lost';
    if (this.inflight.has(ids.turnId)) this.lastCheckpoint.set(ids.turnId, signature);
    return 'written';
  }

  /**
   * Contract primitive: the terminal compare-and-set (status + lease token) with content, tool metadata, tokens, usage
   * and audit in ONE transaction; then the reservation is reconciled, the slot handed on or released, `done` published.
   * False when the CAS was lost (someone else finished it). `known` = what the Worker already holds about the turn (its
   * creation time, reservation and BUG-011 reservation day), needed when the conversation was deleted meanwhile.
   */
  async finalise(ids: AiTurnIds, leaseToken: string, result: AiTurnFinalisation, known?: KnownTurn): Promise<boolean> {
    return (await this.finaliseInternal(ids, leaseToken, result, known, null)) !== null;
  }

  /**
   * The terminal compare-and-set, or (Batch 3 S7, `pause` set) the PAUSE: running → waiting_for_input with the same
   * bookkeeping as a terminal write (content, tool metadata, tokens, usage counters, the ledger row, the reservation
   * settled, the slot handed on or released) — a waiting turn holds no lease, no slot and no reservation. If the user
   * already queued another question behind this turn, the request is superseded at once and the turn ends `completed`
   * (asking is pointless; the queued question runs next). Returns the outcome, or null when the CAS was lost.
   */
  private async finaliseInternal(
    ids: AiTurnIds,
    leaseToken: string,
    result: AiTurnFinalisation,
    known: KnownTurn | undefined,
    pause: AiTurnPause | null,
  ): Promise<AiTurnOutcome | null> {
    const writeStatus = pause ? AiTurnStatus.WAITING_FOR_INPUT : result.status;
    assertTransition(AI_TURN_TRANSITIONS, AiTurnStatus.RUNNING, writeStatus);
    const bounded = result.content.slice(0, AI_MAX_STORED_CONTENT_CHARS);
    const summaries = result.toolCalls.slice(0, MAX_TOOL_CALL_SUMMARIES);
    const ctx = this.ctxOf(ids);
    const outcome = await this.tenantContext.runInTenantContext(ctx, async (m) => {
      const [updated] = await returningRows<{ id: string; created_at?: Date; reserved_tokens?: number; budget_day?: string }>(
        m,
        `UPDATE core.ai_message SET status = $3, error_code = $4, content = $5, tool_calls = $6::jsonb, input_tokens = $7, output_tokens = $8,
                completed_at = CASE WHEN $3 = 'waiting_for_input' THEN NULL ELSE now() END, lease_token = NULL, lease_expires_at = NULL, updated_at = now(), reasoning_ms = $9
          WHERE id = $1 AND status = 'running' AND lease_token = $2 RETURNING id, created_at, reserved_tokens, to_char(COALESCE(budget_day, (created_at AT TIME ZONE 'UTC')::date), 'YYYY-MM-DD') AS budget_day`,
        [
          ids.turnId,
          leaseToken,
          writeStatus,
          result.errorCode,
          bounded,
          JSON.stringify(summaries),
          result.usage.inputTokens,
          result.usage.outputTokens,
          // CD-7 (p2 merge): reasoning DURATION only, clamped to the ai_message_reasoning_ms_check range (AiTurnLevelReasoning).
          typeof result.reasoningMs === 'number' && Number.isFinite(result.reasoningMs) ? Math.min(3_600_000, Math.max(0, Math.round(result.reasoningMs))) : null,
        ],
      );
      if (!updated) {
        const [exists] = await m.query(`SELECT 1 FROM core.ai_message WHERE id = $1`, [ids.turnId]);
        return exists ? { kind: 'lost' as const } : { kind: 'missing' as const };
      }
      const createdAt = known?.createdAt ?? new Date(updated.created_at as Date);
      await m.query(`UPDATE core.ai_conversation SET last_message_at = now(), updated_at = now() WHERE id = $1`, [ids.conversationId]);
      // 7b: the cache-aware breakdown of the settled steps, written ONCE here (this transaction is the compare-and-set).
      const ledger = this.ledgers.get(ids.turnId);
      const breakdown = ledger?.model ? turnCostBreakdown(ledger.model, ledger.stepUsages) : null;
      if (breakdown) {
        await m.query(`UPDATE core.ai_message SET cached_input_tokens = $2, cache_write_tokens = $3, cost_usd_micros = $4 WHERE id = $1`, [
          ids.turnId,
          breakdown.cachedInputTokens,
          breakdown.cacheWriteTokens,
          String(breakdown.costUsdMicros),
        ]);
      }
      const usage = breakdown
        ? { ...result.usage, cachedInputTokens: breakdown.cachedInputTokens, cacheWriteTokens: breakdown.cacheWriteTokens, costUsdMicros: breakdown.costUsdMicros }
        : result.usage;
      await this.recordTerminal(m, ctx, ids, createdAt, result.status, result.errorCode, { ...usage, calls: summaries, model: ledger?.model?.id ?? null, ...(pause ? { stage: 'waiting_for_input' } : {}) });
      // Read before the ledger row: a pause with a question already queued behind it is superseded at once (below).
      const successorId = await this.queuedSuccessor(m, ids);
      if (ledger?.model && breakdown) {
        // The turn user's own ledger row (RLS: user_id = current_uid()); ON CONFLICT (turn_id) DO NOTHING.
        await this.usageLedger.insertTerminal(m, {
          organisationId: ids.organisationId,
          userId: ids.userId,
          turnId: ids.turnId,
          usageDate: utcDay(createdAt),
          kind: 'chat',
          model: ledger.model.id,
          steps: breakdown.steps,
          inputTokens: breakdown.inputTokens,
          cachedInputTokens: breakdown.cachedInputTokens,
          cacheWriteTokens: breakdown.cacheWriteTokens,
          outputTokens: breakdown.outputTokens,
          costUsdMicros: breakdown.costUsdMicros,
          // Batch 3: a turn that really pauses is booked `waiting_for_input` (AiUsageWaitingOutcome1786721080000), never
          // `completed`; its cost is counted here, once. A pause superseded at once ends `completed` and is booked so.
          outcome: pause && !successorId ? 'waiting_for_input' : result.status,
          contextUsedTokens: ledger.lastStepInputTokens ?? 0,
          contextLimitTokens: ledger.contextLimitTokens ?? 0,
        });
      }
      // S7: a question with another question already queued behind it is superseded at once (the turn completes).
      let waiting = pause !== null;
      if (pause && successorId) {
        assertTransition(AI_TURN_TRANSITIONS, AiTurnStatus.WAITING_FOR_INPUT, AiTurnStatus.COMPLETED);
        await m.query(`UPDATE core.ai_input_request SET state = 'superseded' WHERE turn_id = $1 AND state = 'awaiting_input'`, [ids.turnId]);
        await m.query(`UPDATE core.ai_message SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = $1 AND status = 'waiting_for_input'`, [ids.turnId]);
        waiting = false;
      }
      return {
        kind: 'finalised' as const,
        createdAt,
        reservedTokens: known?.reservedTokens ?? Number(updated.reserved_tokens ?? 0),
        budgetDay: known?.budgetDay ?? updated.budget_day ?? null,
        successorId,
        waiting,
      };
    });
    if (outcome.kind === 'lost') return null; // another actor (lease expiry) already finalised and released it
    // Exactly once (tied to the terminal transition above, or the turn was deleted with its conversation).
    // BUG-011: the reservation's own day, never a day worked out again (and never "now": with the row gone and nothing known,
    // the adjustment is skipped rather than applied to a guessed day — fail closed).
    const budgetDay = outcome.kind === 'finalised' ? outcome.budgetDay : (known?.budgetDay ?? null);
    const reserved = outcome.kind === 'finalised' ? outcome.reservedTokens : (known?.reservedTokens ?? 0);
    if (budgetDay) await this.quota.adjustBudget(ids.organisationId, budgetDay, result.usage.inputTokens + result.usage.outputTokens - reserved);
    await this.afterTerminal(ids, outcome.kind === 'finalised' ? outcome.successorId : null);
    await this.streams.clearCancel(ids.conversationId, ids.turnId);
    if (pause && outcome.kind === 'finalised' && outcome.waiting) {
      // Not terminal: the stream ends with `waiting` (the card's id); the persisted content is read from the detail.
      await this.streams.publishQuietly(ids.conversationId, ids.turnId, { type: 'waiting', turnId: ids.turnId, partId: pause.partId });
      return 'waiting_for_input';
    }
    await this.streams.publishQuietly(ids.conversationId, ids.turnId, {
      type: 'done',
      turnId: ids.turnId,
      status: result.status,
      errorCode: result.errorCode,
      content: outcome.kind === 'missing' ? '' : bounded,
    });
    return result.status;
  }

  private ctxOf(ids: Pick<AiTurnIds, 'organisationId' | 'workspaceId' | 'userId'>): AuthContext {
    return { organisationId: ids.organisationId, workspaceId: ids.workspaceId, userId: ids.userId, role: '' };
  }

  /** The cap on a queued successor's wait for its predecessor (the turn timeout + 60 s). */
  private get queuedWaitCapMs(): number {
    return this.config.turnTimeoutMs + AI_QUEUED_WAIT_EXTRA_MS;
  }

  private async claimTurn(ctx: AuthContext, ids: AiTurnIds): Promise<ClaimOutcome> {
    const leaseToken = randomUUID();
    return this.tenantContext.runInTenantContext(ctx, async (m): Promise<ClaimOutcome> => {
      const [row] = await m.query<TurnRow[]>(
        `SELECT id, status, session_id, reserved_tokens, request_message_id, level, continues_turn_id, continuation_ref, continuation_input_ref, lease_expires_at, created_at,
                floor(extract(epoch FROM (now() - created_at)) * 1000)::bigint AS waited_ms, to_char(COALESCE(budget_day, (created_at AT TIME ZONE 'UTC')::date), 'YYYY-MM-DD') AS budget_day
           FROM core.ai_message WHERE id = $1 AND conversation_id = $2 AND role = 'assistant' FOR UPDATE`,
        [ids.turnId, ids.conversationId],
      );
      if (!row) return { kind: 'skipped', reason: 'not_found' };
      if (row.status === AiTurnStatus.RUNNING) {
        if (row.lease_expires_at && new Date(row.lease_expires_at).getTime() > Date.now()) return { kind: 'skipped', reason: 'not_queued' };
        // The Worker that held this turn died (lease expired): end it, never re-run the model. Its last checkpoint stays.
        const content = await this.interruptExpired(m, ctx, { ...ids }, new Date(row.created_at));
        if (content === null) return { kind: 'skipped', reason: 'not_queued' };
        return { kind: 'interrupted', content, successorId: await this.queuedSuccessor(m, ids) };
      }
      if (row.status !== AiTurnStatus.QUEUED) return { kind: 'skipped', reason: row.status === AiTurnStatus.CANCELLED ? 'cancelled' : 'not_queued' };

      // A queued successor runs only after its predecessor (one running turn per conversation, P2-C5).
      const [predecessor] = await m.query<Array<{ id: string; created_at: Date; expired: boolean }>>(
        `SELECT id, created_at, (lease_expires_at IS NULL OR lease_expires_at <= now()) AS expired
           FROM core.ai_message WHERE conversation_id = $2 AND role = 'assistant' AND status = 'running' AND id <> $1 LIMIT 1`,
        [ids.turnId, ids.conversationId],
      );
      let interruptedPredecessor: { id: string; content: string } | null = null;
      if (predecessor) {
        if (predecessor.expired === true) {
          // The predecessor's Worker died and nothing re-delivered it: end it now (checkpoint kept), then claim this turn.
          const content = await this.interruptExpired(m, ctx, { ...ids, turnId: predecessor.id }, new Date(predecessor.created_at));
          if (content !== null) interruptedPredecessor = { id: predecessor.id, content };
        } else {
          const waitedMs = Number(row.waited_ms ?? 0);
          if (waitedMs <= this.queuedWaitCapMs) return { kind: 'deferred', waitedMs };
          assertTransition(AI_TURN_TRANSITIONS, AiTurnStatus.QUEUED, AiTurnStatus.FAILED);
          const [failed] = await returningRows<{ id: string }>(
            m,
            `UPDATE core.ai_message SET status = 'failed', error_code = $2, completed_at = now(), updated_at = now() WHERE id = $1 AND status = 'queued' RETURNING id`,
            [ids.turnId, AiErrorCode.SERVICE_UNAVAILABLE],
          );
          if (!failed) return { kind: 'skipped', reason: 'not_queued' };
          await this.recordTerminal(m, ctx, ids, new Date(row.created_at), 'failed', AiErrorCode.SERVICE_UNAVAILABLE, { ...NO_USAGE, calls: [], model: null, stage: 'queued_wait' });
          return { kind: 'wait_cap_exceeded', reservedTokens: Number(row.reserved_tokens), createdAt: new Date(row.created_at), budgetDay: row.budget_day };
        }
      }

      assertTransition(AI_TURN_TRANSITIONS, AiTurnStatus.QUEUED, AiTurnStatus.RUNNING);
      await m.query(
        `UPDATE core.ai_message SET status = 'running', lease_token = $2, lease_expires_at = now() + ($3 || ' milliseconds')::interval,
                started_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'queued'`,
        [row.id, leaseToken, String(AI_TURN_LEASE_MS)],
      );
      return {
        kind: 'claimed',
        interruptedPredecessor,
        turn: {
          id: row.id,
          conversationId: ids.conversationId,
          requestMessageId: row.request_message_id,
          sessionId: row.session_id,
          reservedTokens: Number(row.reserved_tokens),
          createdAt: new Date(row.created_at),
          budgetDay: row.budget_day,
          leaseToken,
          ...(isAiModelLevel(row.level) ? { requestedLevel: row.level } : {}),
          ...(row.continues_turn_id && row.continuation_ref ? { continuesTurnId: row.continues_turn_id, continuationRef: row.continuation_ref } : {}),
          ...(row.continues_turn_id && row.continuation_input_ref ? { continuesTurnId: row.continues_turn_id, continuationInputRef: row.continuation_input_ref } : {}),
        },
      };
    });
  }

  /**
   * Phase D-Q2: the longest a turn can LEGITIMATELY stay `queued` is bounded by the code: a successor deferring behind a
   * running predecessor fails itself at `queuedWaitCapMs` (turn timeout + 60 s; each deferral re-checks within
   * AI_TURN_DEFER_MAX_MS), and a turn still waiting in the BullMQ backlog after the conversation's org slot TTL
   * (`slotTtlMs` = turn timeout + 5 min — "queue wait + turn + margin") already fails at its claim when the organisation
   * is at its cap. A stale threshold must exceed both, so a deferred claim that is legitimately delayed is never swept.
   */
  isSafeStaleQueuedThreshold(staleAfterMs: number): boolean {
    if (!Number.isInteger(staleAfterMs) || staleAfterMs <= 0) return false;
    return staleAfterMs > Math.max(this.queuedWaitCapMs + AI_TURN_DEFER_MAX_MS, this.config.slotTtlMs);
  }

  /**
   * Phase D-Q2 (AI_STALE_TURN_SWEEP, default off; called only by AiStaleTurnSweepService): ends ONE turn that has been
   * `queued` for longer than `staleAfterMs` — its BullMQ job was evidently lost. Owner rule: fail-and-user-retry only —
   * the turn is FINALISED `failed` / AI_WORKER_INTERRUPTED (the existing interrupted code; the UI shows "This answer was
   * interrupted by a service restart. Please ask again."), never re-run, requeued or replayed.
   *
   * One compare-and-set on status AND age, under the turn's own (organisation, workspace, user) RLS binding, with the
   * terminal usage counter + audit (`AI_TURN_FAILED`, stage `stale_queued`) in the same transaction: across replicas
   * exactly one caller finalises a turn; a turn claimed, cancelled or finished meanwhile is left alone. After commit,
   * exactly as the other queued → failed paths (`defer`, `wait_cap_exceeded`): the reservation is refunded (a queued turn
   * never called the model), the conversation's org slot is released only if nothing else in it is queued or running
   * (a running predecessor keeps it), and the turn's stream gets `done`. Returns true when THIS call finalised it.
   */
  async finaliseStaleQueued(ids: AiTurnIds, staleAfterMs: number): Promise<boolean> {
    if (!this.isSafeStaleQueuedThreshold(staleAfterMs)) throw new Error('stale-queued threshold does not exceed the legitimate queued wait');
    assertTransition(AI_TURN_TRANSITIONS, AiTurnStatus.QUEUED, AiTurnStatus.FAILED);
    const ctx = this.ctxOf(ids);
    const outcome = await this.tenantContext.runInTenantContext(ctx, async (m) => {
      const [row] = await returningRows<{ created_at: Date; reserved_tokens: number; content: string | null; budget_day: string }>(
        m,
        `UPDATE core.ai_message SET status = 'failed', error_code = $3, completed_at = now(), updated_at = now()
          WHERE id = $1 AND conversation_id = $2 AND role = 'assistant' AND status = 'queued'
            AND created_at < now() - ($4 || ' milliseconds')::interval
          RETURNING created_at, reserved_tokens, content, to_char(COALESCE(budget_day, (created_at AT TIME ZONE 'UTC')::date), 'YYYY-MM-DD') AS budget_day`,
        [ids.turnId, ids.conversationId, AiErrorCode.WORKER_INTERRUPTED, String(staleAfterMs)],
      );
      if (!row) return null;
      await this.recordTerminal(m, ctx, ids, new Date(row.created_at), 'failed', AiErrorCode.WORKER_INTERRUPTED, { ...NO_USAGE, calls: [], model: null, stage: 'stale_queued' });
      const [active] = await m.query(`SELECT 1 FROM core.ai_message WHERE conversation_id = $1 AND role = 'assistant' AND status IN ('queued', 'running') LIMIT 1`, [ids.conversationId]);
      return { budgetDay: row.budget_day, reserved: Number(row.reserved_tokens), content: row.content ?? '', idle: !active };
    });
    if (!outcome) return false;
    await this.quota.adjustBudget(ids.organisationId, outcome.budgetDay, -outcome.reserved);
    if (outcome.idle) await this.quota.releaseSlot(ids.organisationId, ids.conversationId);
    await this.streams.publishQuietly(ids.conversationId, ids.turnId, { type: 'done', turnId: ids.turnId, status: 'failed', errorCode: AiErrorCode.WORKER_INTERRUPTED, content: outcome.content });
    return true;
  }

  /** Ends a running turn whose lease expired as AI_WORKER_INTERRUPTED (content = its last checkpoint). Null = lost. */
  private async interruptExpired(m: EntityManager, ctx: AuthContext, ids: AiTurnIds, createdAt: Date): Promise<string | null> {
    assertTransition(AI_TURN_TRANSITIONS, AiTurnStatus.RUNNING, AiTurnStatus.FAILED);
    const [updated] = await returningRows<{ content: string }>(
      m,
      `UPDATE core.ai_message SET status = 'failed', error_code = $2, completed_at = now(), lease_token = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE id = $1 AND status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= now()) RETURNING content`,
      [ids.turnId, AiErrorCode.WORKER_INTERRUPTED],
    );
    if (!updated) return null;
    await this.recordTerminal(m, ctx, ids, createdAt, 'failed', AiErrorCode.WORKER_INTERRUPTED, { ...NO_USAGE, calls: [], model: null });
    return updated.content ?? '';
  }

  /** The conversation's queued successor, if any (read inside the caller's tenant transaction). */
  private async queuedSuccessor(m: EntityManager, ids: AiTurnIds): Promise<string | null> {
    const [row] = await m.query<Array<{ id: string }>>(
      `SELECT id FROM core.ai_message WHERE conversation_id = $1 AND role = 'assistant' AND status = 'queued' AND id <> $2 LIMIT 1`,
      [ids.conversationId, ids.turnId],
    );
    return row?.id ?? null;
  }

  /**
   * After a terminal transition: a queued successor inherits the conversation's org slot and is promoted at once
   * (`ai-turn.<id>.next`, deduplicated — best effort: its own deferral covers a missed promotion); otherwise the slot is
   * released (best effort: it expires by itself).
   */
  private async afterTerminal(ids: AiTurnIds, successorId: string | null): Promise<void> {
    if (successorId) {
      await this.queue?.enqueueTurn({ ...ids, turnId: successorId }, { jobId: aiTurnPromotedJobId(successorId) }).catch(() => undefined);
      return;
    }
    await this.quota.releaseSlot(ids.organisationId, ids.conversationId);
  }

  /**
   * A queued successor whose predecessor still runs: the row is unchanged and a delayed job is re-added (deterministic id
   * per whole second waited, so concurrent deferrals deduplicate). The job ends `deferred` (no retry consumed). If the
   * deferral cannot be scheduled the turn fails AI_SERVICE_UNAVAILABLE (refunded) instead of being stranded.
   */
  private async defer(ctx: AuthContext, ids: AiTurnIds, waitedMs: number): Promise<AiTurnOutcome> {
    const delayMs = deferDelayMs(waitedMs);
    try {
      if (!this.queue) throw new Error('no queue');
      await this.queue.enqueueTurn(ids, { jobId: aiTurnDeferredJobId(ids.turnId, Math.floor(waitedMs / 1000)), delayMs });
      return 'deferred';
    } catch {
      const failed = await this.tenantContext
        .runInTenantContext(ctx, async (m) => {
          const [row] = await returningRows<{ created_at: Date; reserved_tokens: number; budget_day: string }>(
            m,
            `UPDATE core.ai_message SET status = 'failed', error_code = $2, completed_at = now(), updated_at = now() WHERE id = $1 AND status = 'queued' RETURNING created_at, reserved_tokens, to_char(COALESCE(budget_day, (created_at AT TIME ZONE 'UTC')::date), 'YYYY-MM-DD') AS budget_day`,
            [ids.turnId, AiErrorCode.SERVICE_UNAVAILABLE],
          );
          if (!row) return null;
          await this.recordTerminal(m, ctx, ids, new Date(row.created_at), 'failed', AiErrorCode.SERVICE_UNAVAILABLE, { ...NO_USAGE, calls: [], model: null, stage: 'defer' });
          return row;
        })
        .catch(() => null);
      if (!failed) return 'skipped';
      await this.quota.adjustBudget(ids.organisationId, failed.budget_day, -Number(failed.reserved_tokens));
      await this.streams.publishQuietly(ids.conversationId, ids.turnId, { type: 'done', turnId: ids.turnId, status: 'failed', errorCode: AiErrorCode.SERVICE_UNAVAILABLE, content: '' });
      return 'failed';
    }
  }

  private async execute(ctx: AuthContext, ids: AiTurnIds, turn: ClaimedTurn): Promise<AiTurnOutcome> {
    const controller = new AbortController();
    let abortReason: AbortReason | null = null;
    const abort = (reason: AbortReason) => {
      if (abortReason) return;
      abortReason = reason;
      controller.abort(new Error(`ai turn aborted: ${reason}`));
    };
    this.inflight.set(turn.id, abort);
    const timers: NodeJS.Timeout[] = [];
    const calls: AiToolCallSummaryV2[] = [];
    const toolOffsets: Array<{ name: string; offset: number }> = [];
    let content = '';
    // CD-7 / TW-D7: reasoning DURATION only (server clock). Every reasoning delta and provider signature is discarded
    // here — never buffered, streamed, checkpointed, persisted, logged or audited.
    const reasoningOpen = new Map<string, number>();
    let reasoningMs: number | null = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let modelError = false;
    // 5b: set when propose_action created a PENDING proposal: the turn ends `completed` there (a person decides next).
    let paused = false;
    // Batch 3 S7: set when ask_question / request_form created the turn's input request: the turn PAUSES `waiting_for_input`.
    let waitingFor: { requestId: string; inputKind: 'question' | 'form' } | null = null;
    let heartbeat: AiTurnHeartbeatTimer | null = null;
    let unsubscribeCancel: (() => void) | null = null;
    const ledger: CostLedger = { model: null, day: utcDay(turn.createdAt), settledMicros: 0, open: [], stepUsages: [], lastReservedMicros: 0, lastStepInputTokens: null, contextLimitTokens: null };
    this.ledgers.set(turn.id, ledger);
    const summaries = () => withOffsets(calls, toolOffsets);
    // S2: the (type, id) pairs a tool result of THIS turn showed the model; every other `[[record:…]]` token is removed
    // from the content before it is stored (checkpoints and the terminal write). Streamed deltas are not filtered.
    const recordRefs = new AiRecordRefAllowlist();
    const stored = () => storedTurnContent(content, summaries(), recordRefs);
    const finish = (status: 'completed' | 'failed' | 'cancelled', errorCode: AiErrorCodeType | null) => {
      const s = stored();
      return this.finishTurn(ids, turn, status, errorCode, s.content, s.toolCalls, inputTokens, outputTokens, ledger, reasoningMs);
    };
    const publish = (event: Parameters<AiStreamService['publishQuietly']>[2]) => this.streams.publishQuietly(turn.conversationId, turn.id, event);

    try {
      await publish({ type: 'status', turnId: turn.id, status: 'running' });
      let actor: AiActor;
      try {
        actor = await this.access.rebuildForWorker({ organisationId: ids.organisationId, workspaceId: ids.workspaceId, userId: ids.userId, sessionId: turn.sessionId, level: turn.requestedLevel });
      } catch (error) {
        const reason = error instanceof AiAccessRevokedError ? error.reason : 'unknown';
        await this.auditQuietly(ctx, AuditAction.AI_TURN_REFUSED, turn.id, { conversationId: turn.conversationId, reason, stage: 'worker_start' });
        // A misconfigured platform or a real provider this organisation may not use is "temporarily unavailable" (fixed
        // safe message), not "your access was revoked". Nothing was sent to any model.
        const code = reason === PLATFORM_NOT_READY || reason === REAL_PROVIDER_NOT_PERMITTED ? AiErrorCode.SERVICE_UNAVAILABLE : AiErrorCode.ACCESS_REVOKED;
        return await finish('failed', code);
      }
      if (!(await this.holdSlot(ids))) {
        // The slot expired while the job waited and the organisation is now at its cap (or Redis is unavailable): do not
        // run beyond the organisation's cap.
        return await finish('failed', AiErrorCode.SERVICE_UNAVAILABLE);
      }

      // The model was resolved at Worker start with the API's resolver (org pin → env default → nearest tier → any). It is
      // stamped on the turn now and never re-resolved: before every step the gateway and the access re-check refuse it if
      // it stopped being usable.
      const entry = actor.model;
      ledger.model = entry;
      await this.stampModel(ctx, turn, entry.id, actor.level);
      const { messages: history, rawUserTexts } = await this.loadHistory(ctx, turn, { maskUserInput: isRealProvider(entry) });
      // C1 / CD-4: the organisation's workspace instructions, placed after the fixed rules by buildSystemPrompt (re-sanitised
      // there) and part of the outgoing payload the EX-1 scan checks. They never change the tool set built below.
      const instructions = await this.loadInstructions(ctx, ids.organisationId);
      // 3w (Phase 3 wiring, docs: handoff p3-tools DOC-DRAFTS §1): the ONLY tool entry point is `registry.forTurn`. The model
      // is offered the fixed meta tools (execute_tool, learn_tools, update_plan); the permitted read tools reach it only as
      // the name-sorted catalogue in the system prompt. The registry streams `execute_tool` under the INNER tool name
      // through this emitter, stamps offsets and records every call itself.
      const emit: AiToolRunEmitter = {
        toolStarted: (name) => void publish({ type: 'tool', turnId: turn.id, name, phase: 'started', offset: content.length }),
        toolFinished: (name, outcome) => void publish({ type: 'tool', turnId: turn.id, name, phase: 'finished', outcome, offset: content.length }),
        offset: () => content.length,
        plan: (steps) => void publish({ type: 'plan', turnId: turn.id, steps }),
        // 5b: a PENDING proposal now exists; the loop stops after this step (gateway `shouldStop`) and the turn completes.
        proposal: ({ proposalId, summary }) => {
          paused = true;
          void publish({ type: 'proposal', turnId: turn.id, proposalId, summary });
        },
        // Batch 3 S7: an input request now exists (ids only on the stream); the loop stops after this step.
        inputRequest: ({ requestId, inputKind }: { requestId: string; inputKind: 'question' | 'form' }) => {
          waitingFor = { requestId, inputKind };
          void publish({ type: 'input_request', turnId: turn.id, requestId, inputKind });
        },
      } as AiToolRunEmitter;
      const run: AiToolRunContextV2 = {
        actor,
        turnId: turn.id,
        conversationId: turn.conversationId,
        // Three failed fingerprint reads = the platform cannot vouch for the user any more: AI_SERVICE_UNAVAILABLE.
        abortTurn: (reason) => abort(reason === 'service_unavailable' ? 'not_ready' : 'access_revoked'),
        calls,
        emit,
        budget: { toolCalls: 0, learnCalls: 0, skillChars: 0 },
        mode: 'interactive',
      };
      let binding: AiTurnToolBinding;
      try {
        // Flags read fresh from PostgreSQL; the baseline fingerprint is taken here (unreadable ⇒ the turn does not start).
        binding = await this.registry.forTurn(run, await this.registry.sessionChecker(actor));
      } catch {
        return await finish('failed', AiErrorCode.SERVICE_UNAVAILABLE);
      }
      const tools = binding.toolSet;
      const offered = new Set(Object.keys(tools));
      // 4w (G1): the tool set is built from permissions FIRST; only then is any skill read — the catalogue lines in their
      // own short READ ONLY transaction as the user (never across a model call), the tagged skills through load_skills.
      const skillLines = this.skills ? await this.skills.catalogueFor(actor).catch(() => []) : [];
      const taggedSkills = await this.loadTaggedSkills(ctx, turn, binding);
      if (taggedSkills) history.splice(Math.max(0, history.length - 1), 0, ...taggedSkills);
      // 5b: a continuation sees the paused turn's propose_action call and ONLY the server-written decision result.
      const decided = await this.continuationMessages(ctx, turn, recordRefs, { maskUserInput: isRealProvider(entry), rawUserTexts });
      if (decided) history.push(...decided);
      const callsAtToolCall = new Map<string, number>();
      const ceiling = turn.reservedTokens > 0 ? turn.reservedTokens : this.config.turnTokenReservation;

      timers.push(setTimeout(() => abort('timeout'), this.config.turnTimeoutMs));
      timers.push(setInterval(() => {
        void this.streams.isCancelRequested(turn.conversationId, turn.id).then((yes) => yes && abort('cancel'));
      }, AI_CANCEL_POLL_MS));
      timers.push(setInterval(() => {
        void this.renewLease(ctx, turn).then((state) => {
          if (state === 'cancel') abort('cancel');
          if (state === 'lost') abort('shutdown');
        }).catch(() => undefined);
      }, AI_TURN_LEASE_RENEW_MS));

      // THE 2 s heartbeat: access → checkpoint → slot → onTick subscribers (one timer, X-10).
      let consecutiveErrors = 0;
      const heartbeatError = () => {
        consecutiveErrors += 1;
        if (consecutiveErrors >= AI_HEARTBEAT_MAX_CONSECUTIVE_ERRORS) abort('heartbeat_failed');
      };
      heartbeat = new AiTurnHeartbeatTimer(
        async () => {
          try {
            await this.access.assertStillAllowed(actor);
          } catch (error) {
            // A long model call (no tool in between) is re-authorised too: session, account, organisation, ai.use, switches.
            if (error instanceof AiAccessRevokedError) abort('access_revoked');
            else heartbeatError();
            return;
          }
          let written: AiCheckpointResult | 'error';
          try {
            written = await this.checkpoint(ids, turn.leaseToken, stored());
          } catch {
            written = 'error';
          }
          // Unchanged content writes nothing; the lease is still verified every tick, so a lost lease stops the turn
          // within one heartbeat whether or not new text arrived.
          if (written === 'unchanged' && !(await this.leaseHeld(ctx, turn).catch(() => true))) written = 'lease_lost';
          if (written === 'lease_lost') {
            abort('shutdown'); // another actor owns the turn now: never write again
            return;
          }
          if (written === 'error') {
            heartbeatError();
            return;
          }
          consecutiveErrors = 0;
          await this.quota.refreshSlot(ids.organisationId, turn.conversationId).catch(() => undefined);
        },
        (error) => abort(error instanceof AiAccessRevokedError ? 'access_revoked' : 'heartbeat_failed'),
      );
      // 3w: the permission fingerprint re-check rides THE 2 s heartbeat (X-10) — never a second timer. A throw aborts the turn.
      heartbeat.onTick(() => binding.recheck());
      for (const observer of this.heartbeatObservers) {
        try {
          observer(turn.id, heartbeat);
        } catch {
          // An observer never breaks the turn.
        }
      }
      heartbeat.start();

      // The cancel channel (fast path). A hint names a turn id only; it is acted on only for THIS in-flight turn, and only
      // after the durable paths confirm it (the Redis flag or the database `cancel_requested_at`), so a forged or foreign
      // message changes nothing.
      if (this.subscriber) {
        unsubscribeCancel = await this.subscriber.subscribe(this.streams.cancel(turn.conversationId), (payload) => {
          const hint = parseCancel(payload);
          if (!hint || hint.t !== turn.id) return;
          void this.cancelConfirmed(ctx, turn).then((yes) => yes && abort('cancel')).catch(() => undefined);
        });
      }

      let buffer = '';
      let lastFlush = Date.now();
      const flush = async (force = false) => {
        if (!buffer || (!force && buffer.length < AI_STREAM_FLUSH_CHARS && Date.now() - lastFlush < AI_STREAM_FLUSH_MS)) return;
        const text = buffer;
        buffer = '';
        lastFlush = Date.now();
        await publish({ type: 'delta', turnId: turn.id, text });
      };
      // Text that arrives just before a long pause (e.g. a slow model) is still delivered promptly.
      timers.push(setInterval(() => void flush(true), AI_STREAM_FLUSH_MS));

      try {
        let refusalAudited = false;
        const onRefused = (error: AiStepRefusedError) => {
          if (error.reason === 'not_ready') {
            // The turn's model stopped being usable (key removed, disabled, approval revoked): no further call is made.
            abort('not_ready');
            return;
          }
          if (error.reason === 'context_full') {
            // 7b: nothing left to trim under the per-step context limit — refused BEFORE the request (AI_CONTEXT_FULL).
            abort('context_full');
            return;
          }
          abort('content_refused');
          if (refusalAudited) return;
          refusalAudited = true;
          void this.auditQuietly(ctx, AuditAction.AI_TURN_REFUSED, turn.id, {
            conversationId: turn.conversationId,
            reason: 'content_refused',
            // Fixed category / reason codes only (email, phone, ni_number, …, non_synthetic_user): never the matched text.
            categories: [...error.categories],
            stage: 'before_model_request',
          });
        };
        const result = this.gateway.stream({
          model: entry,
          system: buildSystemPrompt(localToday(actor.timezone), { instructions, tools: binding.catalogue, skills: skillLines }),
          messages: history,
          tools,
          abortSignal: controller.signal,
          realProviderPermitted: actor.realProviderPermitted,
          // C1 / CD-1: the level's effort (verified for this model, re-checked by the gateway) and per-step output cap.
          ...(actor.level ? { effort: actor.level.effort, maxOutputTokens: actor.level.maxOutputTokens } : {}),
          shouldStop: () => paused || waitingFor !== null,
          // Before EVERY model call: the kill switch / readiness / access re-check, then the cost reservation.
          beforeStep: (info) => this.beforeStep(ctx, actor, ledger, info, abort),
          // Owner-approved Part A exception (real providers only; the gateway refuses without it): request-time synthetic
          // re-verification, and the unmasked input for the payload scan. A refusal is audited with codes only.
          realRequestGuard: async () => {
            const check = await this.access.syntheticCheckForRealRequest(actor);
            if (check !== 'ok') {
              const refusal = new AiStepRefusedError('content_refused', [check]);
              onRefused(refusal);
              throw refusal;
            }
          },
          unmaskedUserTexts: rawUserTexts,
          onRefused: (error) => onRefused(error),
        });
        for await (const part of result.fullStream) {
          switch (part.type) {
            case 'text-delta': {
              const room = AI_MAX_STORED_CONTENT_CHARS - content.length;
              if (room <= 0) break;
              const piece = part.text.slice(0, room);
              content += piece;
              buffer += piece;
              await flush();
              break;
            }
            case 'reasoning-start':
              if (!reasoningOpen.has(part.id)) {
                reasoningOpen.set(part.id, Date.now());
                await publish({ type: 'reasoning', turnId: turn.id, phase: 'started' });
              }
              break;
            case 'reasoning-delta':
              // Discarded: the text (and any provider signature in its metadata) never leaves this loop.
              break;
            case 'reasoning-end': {
              const startedAt = reasoningOpen.get(part.id);
              if (startedAt === undefined) break;
              reasoningOpen.delete(part.id);
              const durationMs = Math.max(0, Date.now() - startedAt);
              reasoningMs = (reasoningMs ?? 0) + durationMs;
              await publish({ type: 'reasoning', turnId: turn.id, phase: 'finished', durationMs });
              break;
            }
            case 'tool-call': {
              await flush(true);
              // 3w: the offered meta tools record and stream themselves through the registry (execute_tool under the inner
              // name). Anything else the model named was never offered: recorded, audited and shown as `unavailable_tool`.
              if (offered.has(part.toolName)) {
                callsAtToolCall.set(part.toolCallId, calls.length);
                break;
              }
              await this.registry.recordUnknownToolCall(run, part.toolName);
              toolOffsets.push({ name: 'unavailable_tool', offset: content.length });
              await publish({ type: 'tool', turnId: turn.id, name: 'unavailable_tool', phase: 'started', offset: content.length });
              break;
            }
            case 'tool-result':
              // S2: ids the model was shown, by type (shiftId / venueId / staffProfileId), for the reference filter.
              if (offered.has(part.toolName)) recordRefs.collect((part as { output?: unknown }).output);
              break;
            case 'tool-error': {
              if (!offered.has(part.toolName)) {
                await publish({ type: 'tool', turnId: turn.id, name: 'unavailable_tool', phase: 'finished', outcome: 'denied', offset: content.length });
                break;
              }
              // An offered meta tool errored. If the registry recorded nothing since this call started (the SDK refused the
              // input before `execute`), record it here so every call leaves a summary; otherwise the registry already did.
              if (calls.length === callsAtToolCall.get(part.toolCallId)) {
                const shown = part.toolName === 'execute_tool' ? 'unavailable_tool' : part.toolName;
                calls.push({ name: shown, outcome: 'invalid_input', rows: null, ...(shown === 'unavailable_tool' ? {} : { kind: 'meta' as const }) });
                await publish({ type: 'tool', turnId: turn.id, name: shown, phase: 'finished', outcome: 'invalid_input', offset: content.length });
              }
              break;
            }
            case 'finish-step':
              inputTokens += part.usage.inputTokens ?? 0;
              outputTokens += part.usage.outputTokens ?? 0;
              await this.settleStep(ids.organisationId, ids.userId, ledger, part.usage);
              if (inputTokens + outputTokens > ceiling) abort('token_limit');
              // 7b clean stop (D7-7): another step will follow; if what is left today (org or this user) cannot cover a
              // step of the size just reserved, stop HERE, between steps, keeping the text so far — never mid-request.
              else if (part.finishReason === 'tool-calls' && !paused && !waitingFor) await this.cleanStop(ctx, actor, ledger, abort);
              break;
            case 'error':
              modelError = true;
              break;
            default:
              break;
          }
        }
        await flush(true);
      } catch {
        // Aborts and provider failures both end here; the reason decides the outcome below. Never log the error itself.
        if (!abortReason) modelError = true;
      }
      heartbeat.stop();

      const reason = abortReason as AbortReason | null;
      if (reason === 'cancel') return await finish('cancelled', null);
      if (reason) {
        const code: AiErrorCodeType =
          reason === 'timeout' ? AiErrorCode.MODEL_TIMEOUT
            : reason === 'token_limit' ? AiErrorCode.TURN_TOKEN_LIMIT
              : reason === 'access_revoked' ? AiErrorCode.ACCESS_REVOKED
                : reason === 'budget' ? AiErrorCode.BUDGET_EXHAUSTED
                  : reason === 'user_budget' ? AiErrorCode.USER_BUDGET_EXHAUSTED
                  : reason === 'context_full' ? AiErrorCode.CONTEXT_FULL
                  : reason === 'meter_unavailable' || reason === 'content_refused' || reason === 'not_ready' || reason === 'heartbeat_failed' ? AiErrorCode.SERVICE_UNAVAILABLE
                    : AiErrorCode.WORKER_INTERRUPTED;
        return await finish('failed', code);
      }
      // Batch 3 S7: the turn asked the user; it pauses (no lease, no slot, no reservation) until the answer or a new question.
      const asked = waitingFor as { requestId: string; inputKind: 'question' | 'form' } | null;
      if (asked && !modelError) {
        const st = stored();
        const outcome = await this.finaliseInternal(
          ids,
          turn.leaseToken,
          { status: 'completed', errorCode: null, content: st.content, toolCalls: st.toolCalls, usage: { ...NO_USAGE, inputTokens, outputTokens, costUsdMicros: ledger.settledMicros }, reasoningMs },
          { createdAt: turn.createdAt, reservedTokens: turn.reservedTokens, budgetDay: turn.budgetDay },
          { partId: asked.requestId, partKind: asked.inputKind },
        );
        return outcome ?? 'skipped';
      }
      if (paused && !modelError) return await finish('completed', null);
      if (modelError || !content) return await finish('failed', AiErrorCode.MODEL_ERROR);
      return await finish('completed', null);
    } catch (error) {
      this.logger.error(`turn ${turn.id} failed internally (${(error as Error)?.name ?? 'Error'})`);
      return await finish('failed', AiErrorCode.INTERNAL).catch(() => 'failed' as const);
    } finally {
      heartbeat?.stop();
      unsubscribeCancel?.();
      for (const t of timers) clearTimeout(t);
      this.inflight.delete(turn.id);
      this.ledgers.delete(turn.id);
      this.lastCheckpoint.delete(turn.id);
    }
  }

  private async finishTurn(
    ids: AiTurnIds,
    turn: ClaimedTurn,
    status: 'completed' | 'failed' | 'cancelled',
    errorCode: AiErrorCodeType | null,
    content: string,
    calls: AiToolCallSummaryV2[],
    inputTokens: number,
    outputTokens: number,
    ledger: CostLedger,
    reasoningMs: number | null,
  ): Promise<AiTurnOutcome> {
    const finalised = await this.finalise(
      ids,
      turn.leaseToken,
      // `reasoningMs` travels in the finalisation for Agent 9's CD-7 column (AiTurnLevelReasoning); no column is added here.
      { status, errorCode, content, toolCalls: calls, usage: { ...NO_USAGE, inputTokens, outputTokens, costUsdMicros: ledger.settledMicros }, reasoningMs },
      { createdAt: turn.createdAt, reservedTokens: turn.reservedTokens, budgetDay: turn.budgetDay },
    );
    return finalised ? status : 'skipped';
  }

  /** The conversation's org slot for this turn: refreshed, or re-acquired within the cap if it was lost to a race. */
  private async holdSlot(ids: AiTurnIds): Promise<boolean> {
    if (await this.quota.refreshSlot(ids.organisationId, ids.conversationId).catch(() => false)) return true;
    try {
      await this.quota.acquireSlot(ids.organisationId, ids.conversationId);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether THIS Worker still holds the turn (status running + its lease token), read-only. */
  private async leaseHeld(ctx: AuthContext, turn: ClaimedTurn): Promise<boolean> {
    const rows = await this.tenantContext.runInTenantContext(ctx, (m) =>
      m.query<Array<{ held: number }>>(`SELECT 1 AS held FROM core.ai_message WHERE id = $1 AND status = 'running' AND lease_token = $2`, [turn.id, turn.leaseToken]),
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  /** A cancel hint is acted on only when a durable path agrees: the Redis flag, or `cancel_requested_at` under this lease. */
  private async cancelConfirmed(ctx: AuthContext, turn: ClaimedTurn): Promise<boolean> {
    if (await this.streams.isCancelRequested(turn.conversationId, turn.id)) return true;
    const [row] = await this.tenantContext.runInTenantContext(ctx, (m) =>
      m.query<Array<{ cancel: boolean }>>(
        `SELECT cancel_requested_at IS NOT NULL AS cancel FROM core.ai_message WHERE id = $1 AND status = 'running' AND lease_token = $2`,
        [turn.id, turn.leaseToken],
      ),
    );
    return row?.cancel === true;
  }

  /**
   * prepareStep hook (ModelGatewayService): runs before every model call. Throwing stops the turn BEFORE the call.
   *   1. Access + kill switch + readiness + the real-provider clearance, re-read from PostgreSQL.
   *   2. Owner decision 6 + 7b: reserve this step's worst-case estimated cost (input upper bound + the full output
   *      allowance, at catalogue prices) against BOTH the organisation's AI_DAILY_BUDGET_USD and the turn user's own
   *      AI_USER_DAILY_BUDGET_USD in one atomic, all-or-nothing Redis script (meter v2). Org over ⇒ AI_BUDGET_EXHAUSTED;
   *      user over ⇒ AI_USER_BUDGET_EXHAUSTED; Redis or either seed read unavailable ⇒ AI_SERVICE_UNAVAILABLE (fail
   *      closed). The seeds are read as the TURN USER (the user seed refuses any other context). A zero-price model
   *      (the test models) reserves 0.
   */
  private async beforeStep(ctx: AuthContext, actor: AiActor, ledger: CostLedger, info: AiBeforeStepInfo, abort: (reason: AbortReason) => void): Promise<void> {
    try {
      await this.access.assertStillAllowed(actor);
    } catch {
      abort('access_revoked');
      throw new AiStepRefusedError('access_revoked');
    }
    ledger.contextLimitTokens = info.contextLimitTokens;
    const amount = worstCaseStepUsdMicros(info.model, info.maxInputTokens, info.maxOutputTokens);
    if (amount <= 0) {
      ledger.open.push(0);
      ledger.lastReservedMicros = 0;
      return;
    }
    let decision: Awaited<ReturnType<AiCostMeterService['reserveSeeded']>>;
    try {
      decision = await this.costMeter.reserveSeeded(actor.organisationId, actor.userId, ledger.day, amount, this.meterSeeds(ctx, actor, ledger.day));
    } catch {
      abort('meter_unavailable');
      // AiQuotaUnavailableError (Redis or a seed read) and anything unexpected alike: never run the step unmetered.
      throw new AiStepRefusedError('meter_unavailable');
    }
    if (!decision.admitted) {
      const reason = decision.kind === 'user' ? 'user_budget' : 'budget';
      abort(reason);
      throw new AiStepRefusedError(reason);
    }
    ledger.open.push(amount);
    ledger.lastReservedMicros = amount;
  }

  /** 7b: the cost-meter seed loaders, read as the TURN USER (`ctx`); the user seed refuses any other context (fail closed). */
  private meterSeeds(ctx: AuthContext, actor: AiActor, day: string): AiMeterSeedLoaders {
    return {
      org: () => this.tenantContext.runInTenantContext(ctx, (m) => this.usage.dayCostMicros(m, actor.organisationId, day)),
      user: () => this.tenantContext.runInTenantContext(ctx, (m) => this.usageLedger.userDayCostMicros(m, actor.organisationId, actor.userId, day)),
    };
  }

  /**
   * 7b clean stop (D7-7), after a settled step that asked for tools: when the smaller of the organisation's and this user's
   * remaining allowance today is below the worst case just reserved for one step, the next step is not started — the
   * turn ends between steps with AI_BUDGET_EXHAUSTED / AI_USER_BUDGET_EXHAUSTED and keeps its text. The per-step
   * reservation stays the authority (it refuses anything this check lets through); a meter failure here ⇒ unavailable.
   */
  private async cleanStop(ctx: AuthContext, actor: AiActor, ledger: CostLedger, abort: (reason: AbortReason) => void): Promise<void> {
    if (ledger.lastReservedMicros <= 0) return;
    let reading: Awaited<ReturnType<AiCostMeterService['readSeeded']>>;
    try {
      reading = await this.costMeter.readSeeded(actor.organisationId, actor.userId, ledger.day, this.meterSeeds(ctx, actor, ledger.day));
    } catch {
      abort('meter_unavailable');
      return;
    }
    const orgLeft = reading.orgCeilingMicros - reading.orgMicros;
    const userLeft = reading.userCeilingMicros - reading.userMicros;
    if (Math.min(orgLeft, userLeft) >= ledger.lastReservedMicros) return;
    abort(userLeft < orgLeft ? 'user_budget' : 'budget');
  }

  /**
   * After a step: its actual estimated cost (cache-aware: no-cache, cache-read and cache-write input tokens at their own
   * catalogue prices, D13) joins the turn total and the reservation is settled (actual − reserved).
   */
  private async settleStep(organisationId: string, userId: string, ledger: CostLedger, usage: AiStepUsage): Promise<void> {
    const reserved = ledger.open.shift() ?? 0;
    const actual = ledger.model ? stepCostUsdMicros(ledger.model, usage) : 0;
    ledger.settledMicros += actual;
    ledger.stepUsages.push({ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, ...(usage.inputTokenDetails ? { inputTokenDetails: { ...usage.inputTokenDetails } } : {}) });
    ledger.lastStepInputTokens = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) ? Math.max(0, Math.trunc(usage.inputTokens)) : ledger.lastStepInputTokens;
    // 7b: the same delta on the organisation's AND the turn user's meter (a failure leaves the larger, reserved charge).
    if (actual !== reserved) await this.costMeter.settle(organisationId, userId, ledger.day, actual - reserved);
  }

  /** Stamps the turn's resolved catalogue id (`ai_message.model`) while this Worker holds the lease. */
  /** The model, level and effort the turn actually runs at (C1 / CD-1), stamped once at Worker start. */
  private async stampModel(ctx: AuthContext, turn: ClaimedTurn, modelId: string, level?: AiLevelResolutionFacts): Promise<void> {
    await this.tenantContext.runInTenantContext(ctx, (m) =>
      m.query(`UPDATE core.ai_message SET model = $3, level = $4, effort = $5, updated_at = now() WHERE id = $1 AND status = 'running' AND lease_token = $2`, [
        turn.id,
        turn.leaseToken,
        modelId,
        level?.level ?? null,
        level?.effort ?? null,
      ]),
    );
  }

  /**
   * 4w (Phase 4 §2.3 (3)): the skills the user TAGGED on this question are loaded with the SAME `load_skills` handler and
   * the SAME per-turn budget as a model call, and placed before the question as a synthetic `load_skills` call + result
   * (so the provider payload shows exactly what was loaded, wrapped under the skill notice). Names only are stored; an
   * untagged question adds nothing. Tags were checked at submit; a skill switched off since loads as `missing`.
   */
  private async loadTaggedSkills(ctx: AuthContext, turn: ClaimedTurn, binding: AiTurnToolBinding): Promise<ModelMessage[] | null> {
    const [row] = await this.tenantContext.runInTenantContext(ctx, (m) =>
      m.query<Array<{ skills: string[] | null }>>(`SELECT skills FROM core.ai_message WHERE id = $1 AND role = 'user'`, [turn.requestMessageId]),
    );
    const names = Array.isArray(row?.skills) ? row!.skills.filter((n) => typeof n === 'string') : [];
    const load = binding.toolSet.load_skills as unknown as { execute?: (input: unknown, options: unknown) => Promise<unknown> } | undefined;
    if (names.length === 0 || !load?.execute) return null;
    const toolCallId = `tagged_skills_${turn.id}`;
    const output = await load.execute({ names }, { toolCallId, messages: [] });
    return [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName: 'load_skills', input: { names } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName: 'load_skills', output: { type: 'json', value: output as never } }] },
    ];
  }

  /**
   * 5b: for a continuation turn, the decided proposal as a `propose_action` call + a SERVER-WRITTEN tool result: the
   * proposal id, its status, the failure code (if any) and the created / changed record id. Never a note body, an argument
   * value or the summary text (rule 6.6). Read as the user (RLS: the proposal must be theirs, in this conversation, of the
   * paused turn, and decided); anything else contributes nothing (the turn then answers without it).
   */
  private async continuationMessages(
    ctx: AuthContext,
    turn: ClaimedTurn,
    recordRefs?: AiRecordRefAllowlist,
    user: { maskUserInput: boolean; rawUserTexts: string[] } = { maskUserInput: true, rawUserTexts: [] },
  ): Promise<ModelMessage[] | null> {
    if (turn.continuesTurnId && turn.continuationInputRef) return this.answerMessages(ctx, turn, user);
    if (!turn.continuesTurnId || !turn.continuationRef) return null;
    const [p] = await this.tenantContext.runInTenantContext(ctx, (m) =>
      m.query<Array<{ id: string; tool_call_id: string; status: string; error_code: string | null; result_entity_type: string | null; result_entity_id: string | null }>>(
        `SELECT id, tool_call_id, status, error_code, result_entity_type, result_entity_id FROM core.ai_action_proposal
          WHERE id = $1 AND conversation_id = $2 AND turn_id = $3 AND status IN ('EXECUTED', 'REJECTED', 'FAILED', 'EXPIRED')`,
        [turn.continuationRef, turn.conversationId, turn.continuesTurnId],
      ),
    );
    if (!p) return null;
    const result = { proposalId: p.id, status: p.status, resultCode: p.error_code, entityType: p.result_entity_type, entityId: p.result_entity_id };
    // S2: the record this server-written result names may be referenced by the continuation's answer.
    if (p.result_entity_id && (p.result_entity_type === 'shift' || p.result_entity_type === 'venue' || p.result_entity_type === 'staff_profile')) {
      recordRefs?.add(p.result_entity_type, p.result_entity_id);
    }
    return [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: p.tool_call_id, toolName: 'propose_action', input: { proposalId: p.id } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: p.tool_call_id, toolName: 'propose_action', output: { type: 'json', value: wrapToolData('propose_action', result) as never } }] },
    ];
  }

  /**
   * Batch 3 S7: for a continuation after the user ANSWERED a question / form, the paused ask_question / request_form call
   * and the answer as a tool result WRAPPED AS UNTRUSTED DATA (`wrapToolData`): an answer that reads like an instruction is
   * still only data. Treated as user input: masked for a real provider (like the history) and handed unmasked to the EX-1
   * payload scan. Read as the user (RLS owner; this conversation, the paused turn, state answered); anything else adds nothing.
   */
  private async answerMessages(ctx: AuthContext, turn: ClaimedTurn, user: { maskUserInput: boolean; rawUserTexts: string[] }): Promise<ModelMessage[] | null> {
    const [r] = await this.tenantContext.runInTenantContext(ctx, (m) =>
      m.query<Array<{ id: string; tool_call_id: string; kind: 'question' | 'form'; answer: unknown }>>(
        `SELECT id, tool_call_id, kind, answer FROM core.ai_input_request WHERE id = $1 AND conversation_id = $2 AND turn_id = $3 AND state = 'answered'`,
        [turn.continuationInputRef, turn.conversationId, turn.continuesTurnId],
      ),
    );
    if (!r) return null;
    const toolName = r.kind === 'question' ? 'ask_question' : 'request_form';
    const texts: string[] = [];
    const mask = (v: unknown): unknown => {
      if (typeof v !== 'string') return v;
      texts.push(v);
      return user.maskUserInput ? maskSensitiveText(v) : v;
    };
    const answer =
      r.answer && typeof r.answer === 'object' && !Array.isArray(r.answer)
        ? Object.fromEntries(Object.entries(r.answer as Record<string, unknown>).map(([k, v]) => [k, mask(v)]))
        : mask(r.answer);
    user.rawUserTexts.push(...texts);
    const result = { requestId: r.id, status: 'answered', answer };
    return [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: r.tool_call_id, toolName, input: { requestId: r.id } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: r.tool_call_id, toolName, output: { type: 'json', value: wrapToolData(toolName, result) as never } }] },
    ];
  }

  /** C1 / CD-4: the workspace instructions, read as the turn's user (RLS: the organisation AND `ai_actor_eligible()`). */
  private async loadInstructions(ctx: AuthContext, organisationId: string): Promise<string | null> {
    const [row] = await this.tenantContext.runInTenantContext(ctx, (m) =>
      m.query<Array<{ content: string }>>(`SELECT content FROM core.organisation_ai_instruction WHERE organisation_id = $1`, [organisationId]),
    );
    return row?.content ?? null;
  }

  /** Bounded history (oldest first): earlier user questions and COMPLETED answers of this conversation, plus the question. */
  private async loadHistory(ctx: AuthContext, turn: ClaimedTurn, opts: { maskUserInput: boolean }): Promise<{ messages: ModelMessage[]; rawUserTexts: string[] }> {
    const rows = await this.tenantContext.runInTenantContext(ctx, (m) =>
      m.query<Array<{ id: string; role: 'user' | 'assistant'; status: string; content: string }>>(
        `SELECT id, role, status, content FROM core.ai_message
          WHERE conversation_id = $1 AND (role = 'user' OR (role = 'assistant' AND status = 'completed'))
          ORDER BY seq DESC LIMIT $2`,
        [turn.conversationId, AI_HISTORY_MAX_MESSAGES + 1],
      ),
    );
    const ordered = rows.reverse();
    const question = ordered.findIndex((r) => r.id === turn.requestMessageId);
    const upTo = question >= 0 ? ordered.slice(0, question + 1) : ordered;
    const bounded = upTo.slice(-AI_HISTORY_MAX_MESSAGES);
    return { messages: toModelHistory(bounded, opts), rawUserTexts: bounded.filter((r) => r.role === 'user').map((r) => r.content) };
  }

  private async renewLease(ctx: AuthContext, turn: ClaimedTurn): Promise<'ok' | 'cancel' | 'lost'> {
    return this.tenantContext.runInTenantContext(ctx, async (m) => {
      // returningRows: a lost lease (0 rows) is now actually seen as lost (TypeORM returns [rows, count] for UPDATE).
      const [row] = await returningRows<{ cancel: boolean }>(
        m,
        `UPDATE core.ai_message SET lease_expires_at = now() + ($3 || ' milliseconds')::interval, updated_at = now()
          WHERE id = $1 AND status = 'running' AND lease_token = $2
          RETURNING cancel_requested_at IS NOT NULL AS cancel`,
        [turn.id, turn.leaseToken, String(AI_TURN_LEASE_MS)],
      );
      if (!row) return 'lost';
      return row.cancel ? 'cancel' : 'ok';
    });
  }

  /** Usage counters + audit for a terminal turn, inside the transition's transaction. Metadata only. */
  private async recordTerminal(
    m: EntityManager,
    ctx: AuthContext,
    ids: AiTurnIds,
    createdAt: Date,
    status: 'completed' | 'failed' | 'cancelled',
    errorCode: AiAnyErrorCodeType | null,
    usage: { inputTokens: number; outputTokens: number; costUsdMicros: number; cachedInputTokens?: number; cacheWriteTokens?: number; calls: readonly AiToolCallSummaryV2[]; model: string | null; stage?: string },
  ): Promise<void> {
    await this.usage.recordTurn(m, ids.organisationId, utcDay(createdAt), {
      // A turn refused before any model resolved (Worker start) is attributed to no model.
      model: usage.model ?? 'unknown',
      // Settled steps only. A step that never reported usage (aborted mid-call) stays charged at its worst case in the
      // Redis meter, which therefore only ever over-states what is persisted here.
      costUsdMicros: usage.costUsdMicros,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      outcome: status,
      toolCalls: usage.calls.filter((c) => c.outcome === 'ok').length,
      cachedInputTokens: usage.cachedInputTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    });
    const action = status === 'completed' ? AuditAction.AI_TURN_COMPLETED : status === 'cancelled' ? AuditAction.AI_TURN_CANCELLED : AuditAction.AI_TURN_FAILED;
    await this.audit.record(m, ctx, action, {
      entityType: 'ai_turn',
      entityId: ids.turnId,
      metadata: {
        conversationId: ids.conversationId,
        errorCode,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        tools: usage.calls.map((c) => `${c.name}:${c.outcome}`),
        model: usage.model,
        ...(usage.stage ? { stage: usage.stage } : {}),
      },
    });
  }

  private async auditQuietly(ctx: AuthContext, action: typeof AuditAction.AI_TURN_REFUSED, turnId: string, metadata: Record<string, unknown>): Promise<void> {
    await this.tenantContext.runInTenantContext(ctx, (m) => this.audit.record(m, ctx, action, { entityType: 'ai_turn', entityId: turnId, metadata })).catch(() => undefined);
  }
}
