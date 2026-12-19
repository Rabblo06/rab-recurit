import {
  AUDIT_SHIP_ACK_MAX,
  AUDIT_SHIP_ALERT_OLDEST_SECONDS,
  AUDIT_SHIP_MIN_AGE_DEFAULT_SECONDS,
  AuditLogShippingRow,
  AuditShipStream,
  AuditSinkMode,
  buildAuditRowSecurityEvent,
  buildLoginFailedSecurityEvent,
  formatSecurityAuditEvent,
  SecurityAuditEvent,
  SecurityAuditSink,
  SHIPPED_AUDIT_ACTIONS,
} from '@rab/server/engine/worker-shared/audit-ship';
import type { BusinessScanPlanningSettings } from '@rab/server/engine/worker-shared/business-scan-planning.contract';

import {
  ackPending,
  AuditShipDeferReason,
  AuditShipStatusRow,
  CLAIM_AUDIT_ROWS_SQL,
  CLAIM_LOGIN_FAILURES_SQL,
  deferPending,
  PURGE_SQL,
  Queryable,
  readPendingStatus,
} from './audit-ship-outbox-calls';

export type { Queryable } from './audit-ship-outbox-calls';

/**
 * #432, the DURABLE half of the off-host security audit copy, as a TRANSACTIONAL OUTBOX (owner decisions W1 (A), W2, W3,
 * W8; SQL-REVIEW §85.9 with O1-O8). The live copy (API/Worker → BullMQ → the audit-event consumer → the sink) is best
 * effort: when Redis refuses writes or is down, that event's live copy is lost. The database itself keeps a "to ship" list:
 * an AFTER INSERT trigger on core.audit_log (every action except the frozen not-shipped list, O1 (a)) and on
 * core.login_history (pre-authentication failures) writes one row into core.audit_ship_pending IN THE SAME TRANSACTION,
 * so a pending row exists exactly when its audit row committed, whatever the transaction's length or its created_at. The
 * live consumer deletes ("acks") the pending row once the sink accepted the event (O2 (a)).
 *
 * This sweep ships whatever is still pending, at any age, straight from PostgreSQL to this process's sink — NO Redis on the
 * path. One batch = ONE transaction on the runtime pool (O7 (a)):
 *   1. claim up to `batchSize` pending rows of one stream (FOR UPDATE SKIP LOCKED: two sweeps never ship the same row at the
 *      same time; rows younger than the minimum age, 300 s by O6, are left to the live copy's ack — fewer duplicates, never
 *      part of the guarantee);
 *   2. audit_row: each row is read by id UNDER ITS ORGANISATION'S TENANT CONTEXT, READ ONLY (runScopedForOrg on another
 *      pooled connection, exactly like the live consumer; RLS unchanged); login_failed: the claim returns the fields;
 *   3. each event is built (redacted by build-security-audit-event.ts and the sink), marked `reshipped: true`, carrying the
 *      row's id (`auditLogId` / `loginHistoryId`, the same id the live copy carries, so the collector de-duplicates), and
 *      emitted;
 *   4. the rows the sink ACCEPTED (emit resolved `true`), and the rows of a not-shipped action (acked without an emit), are
 *      deleted (ack); a row whose audit row cannot be read (`row_not_found`), cannot be built (`build_failed`) or whose
 *      login_history source is gone (`source_missing`) is KEPT and its attempt counted (defer, O4 (a)): it sinks behind
 *      healthy rows and the status ALERT reports it; it is never dropped while a sink is configured (W3);
 *   5. commit. A sink failure (policy `refuse`) THROWS: the transaction rolls back and every claimed row stays pending (the
 *      next run ships it again: at-least-once). A sink that resolves "not accepted" (policy `log`) stops the stream for this
 *      run; what was accepted before it is acked.
 * Batches repeat, alternating the two streams, while rows are waiting and the slot's time budget lasts (O8: a budget, not a
 * fixed count; a backlog larger than the budget rolls into the next slot and the 2 h alert covers a real backlog).
 *
 * After each run: core.audit_ship_pending_status() (aggregates only); oldest pending row older than 2 h, or any deferred row,
 * while a sink is configured → ALERT (W3). With sink `none` (development and tests only; production refuses to start with
 * it) nothing is shipped and nothing is claimed: the run only calls core.audit_ship_pending_purge_unshipped, which clears
 * pending rows older than its hard 24 h floor (O5 (a)). core.audit_log is never updated or deleted by any of this.
 *
 * Fixed reason for a re-shipped login failure: core.login_history does not record WHY a password sign-in failed, so a
 * password row is re-shipped as `invalid_credentials` (an `ambiguous_accounts` failure included) and a provider row as
 * `provider_sign_in_refused` without the provider's refusal code. The live copy carries the exact reason.
 */

/**
 * W8 / owner plan item 9: the sweep is the re-send safety net, so it runs in the shared maintenance slots of #431's
 * window: the business-scan fallback window when business-scan planning is on (WORKER_BUSINESS_SCAN_FALLBACK_SECONDS,
 * 900-3600 s, default 1800), 30 min otherwise; slots on the epoch grid (hh:00 / hh:30 UTC at the default), so a
 * scale-to-zero database is woken once per slot for all maintenance together, never by this sweep on its own.
 */
export const AUDIT_SHIP_DEFAULT_INTERVAL_MS = 30 * 60_000;

export function auditShipSweepIntervalMs(planning: BusinessScanPlanningSettings): number {
  return planning.enabled ? planning.fallbackSeconds * 1000 : AUDIT_SHIP_DEFAULT_INTERVAL_MS;
}

/** Milliseconds from `nowMs` to the next slot on the epoch grid of `intervalMs` (a full interval when exactly on a slot). */
export function msUntilNextSlot(nowMs: number, intervalMs: number): number {
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) throw new Error('audit ship sweep: the interval must be positive whole milliseconds');
  const rest = nowMs % intervalMs;
  return rest === 0 ? intervalMs : intervalMs - rest;
}

/** Rows claimed per batch (one transaction). The definers clamp to 500. */
export const AUDIT_SHIP_BATCH_SIZE = 200;
/** O8: wall-clock budget per slot for shipping; a larger backlog rolls into the next slot. */
export const AUDIT_SHIP_SLOT_BUDGET_MS = 5 * 60_000;
/** Purge batch with sink `none` (the definer clamps to 10,000). */
export const AUDIT_SHIP_PURGE_BATCH = 1_000;
/**
 * The claim transaction lives on one pooled connection while the organisation reads run on others and the sink is written;
 * the runtime pool kills a session idle in a transaction for 60 s (idle_in_transaction_session_timeout). The sweep touches
 * the claim connection whenever this long has passed since its last statement.
 */
export const AUDIT_SHIP_KEEPALIVE_MS = 15_000;
/** Consecutive failed runs of one stream before the sweeper's warning says ALERT. */
export const AUDIT_SHIP_ALERT_AFTER_FAILED_RUNS = 3;

/** Read under the organisation's tenant context (FORCE RLS), READ ONLY. The explicit organisation filter only helps the index. */
export const AUDIT_ROWS_BY_ID_SQL = `SELECT a.id::text AS id, a.organisation_id::text AS organisation_id, a.actor_user_id::text AS actor_user_id,
       a.target_user_id::text AS target_user_id, a.action, a.entity_type, a.entity_id::text AS entity_id, a.metadata, a.created_at
  FROM core.audit_log a
 WHERE a.organisation_id = $1::uuid
   AND a.id = ANY ($2::uuid[])`;

export interface AuditShipSweepDeps {
  sinkMode: AuditSinkMode;
  sink: SecurityAuditSink;
  /** One transaction on the runtime pool; the claim's row locks live in it. Rolls back when `fn` throws. */
  withTransaction<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** Runs `fn` READ ONLY under the organisation's tenant context (runScopedForOrg). */
  runForOrganisation<T>(organisationId: string, fn: (q: Queryable) => Promise<T>): Promise<T>;
  logger: { log(message: string): void; warn(message: string): void };
  batchSize?: number;
  /** O6: claim only rows pending at least this long (the live copy acks first). Tests pass 0. */
  minAgeSeconds?: number;
  slotBudgetMs?: number;
  purgeBatch?: number;
  keepAliveMs?: number;
  now?: () => number;
}

export interface BatchResult {
  stream: AuditShipStream;
  claimed: number;
  /** Claimed rows not already handled earlier in this run. */
  fresh: number;
  emitted: number;
  acked: number;
  deferred: number;
  /** The sink resolved "not accepted" (policy `log`): the stream stops for this run. */
  notAccepted: boolean;
}

interface ClaimedAuditRow {
  row_id: string;
  organisation_id: string;
  action: string;
  attempts: number;
}

interface ClaimedLoginFailure {
  row_id: string;
  created_at: Date | string;
  attempts: number;
  email: string | null;
  provider: string | null;
}

const SHIPPABLE = new Set(Object.keys(SHIPPED_AUDIT_ACTIONS));

/** Keeps the claim connection out of `idle in transaction` long enough for the server to kill it. */
function keepAlive(q: Queryable, deps: AuditShipSweepDeps): () => Promise<void> {
  const now = deps.now ?? Date.now;
  const every = deps.keepAliveMs ?? AUDIT_SHIP_KEEPALIVE_MS;
  let last = now();
  return async () => {
    if (now() - last < every) return;
    await q.query('SELECT 1');
    last = now();
  };
}

/**
 * Builds one event and formats it once as the sink will (formatSecurityAuditEvent is deterministic). A row that cannot be
 * built or formatted is a poison row: deferred (`build_failed`), never thrown into the batch. What still throws from `emit`
 * after this is the sink's WRITE (transient): that rolls the batch back.
 */
function buildOrFail(build: () => SecurityAuditEvent | null): SecurityAuditEvent | null | 'failed' {
  try {
    const event = build();
    if (event) formatSecurityAuditEvent(event);
    return event;
  } catch {
    return 'failed';
  }
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function settle(
  q: Queryable,
  stream: AuditShipStream,
  ack: readonly string[],
  defer: ReadonlyMap<AuditShipDeferReason, readonly string[]>,
): Promise<{ acked: number; deferred: number }> {
  let acked = 0;
  let deferred = 0;
  for (const ids of chunks(ack, AUDIT_SHIP_ACK_MAX)) acked += await ackPending(q, stream, ids);
  for (const [reason, all] of defer) for (const ids of chunks(all, AUDIT_SHIP_ACK_MAX)) deferred += await deferPending(q, stream, ids, reason);
  return { acked, deferred };
}

function addDefer(map: Map<AuditShipDeferReason, string[]>, reason: AuditShipDeferReason, id: string): void {
  const list = map.get(reason) ?? [];
  list.push(id);
  map.set(reason, list);
}

/** One audit_row batch in one transaction: claim, read per organisation, emit, ack / defer, commit. */
export async function shipAuditRowBatch(deps: AuditShipSweepDeps, seen: Set<string> = new Set()): Promise<BatchResult> {
  const batch = deps.batchSize ?? AUDIT_SHIP_BATCH_SIZE;
  const minAge = deps.minAgeSeconds ?? AUDIT_SHIP_MIN_AGE_DEFAULT_SECONDS;
  return deps.withTransaction(async (q) => {
    const claimed = await q.query<ClaimedAuditRow[]>(CLAIM_AUDIT_ROWS_SQL, [batch, minAge]);
    const result: BatchResult = { stream: 'audit_row', claimed: claimed.length, fresh: 0, emitted: 0, acked: 0, deferred: 0, notAccepted: false };
    // A row already handled in this run (deferred earlier) is left untouched: released at commit, retried next run.
    const rows = claimed.filter((r) => !seen.has(r.row_id));
    result.fresh = rows.length;
    if (rows.length === 0) return result;
    for (const r of rows) seen.add(r.row_id);
    const touch = keepAlive(q, deps);
    const ack: string[] = [];
    const defer = new Map<AuditShipDeferReason, string[]>();

    // O1 (a): an action outside the shipped catalogue is enqueued (fail closed) and acked here without an emit.
    const toShip = rows.filter((r) => {
      if (SHIPPABLE.has(r.action)) return true;
      ack.push(r.row_id);
      return false;
    });
    const byOrg = new Map<string, string[]>();
    for (const r of toShip) byOrg.set(r.organisation_id, [...(byOrg.get(r.organisation_id) ?? []), r.row_id]);
    const found = new Map<string, AuditLogShippingRow>();
    for (const [organisationId, ids] of byOrg) {
      await touch();
      const read = await deps.runForOrganisation(organisationId, (s) => s.query<AuditLogShippingRow[]>(AUDIT_ROWS_BY_ID_SQL, [organisationId, ids]));
      for (const row of read) if (row.organisation_id === organisationId) found.set(row.id, row);
    }

    for (const claim of toShip) {
      await touch();
      const row = found.get(claim.row_id);
      if (!row) {
        addDefer(defer, 'row_not_found', claim.row_id); // O4 (a): kept, counted, alerted
        continue;
      }
      const event = buildOrFail(() => buildAuditRowSecurityEvent(row, 'worker', { reshipped: true }));
      if (event === 'failed') {
        addDefer(defer, 'build_failed', claim.row_id);
        continue;
      }
      if (!event) {
        ack.push(claim.row_id); // not a shipped event after all: nothing to send
        continue;
      }
      const accepted = await deps.sink.emit(event); // throws under `refuse`: the batch rolls back, every row stays pending
      if (accepted !== true) {
        result.notAccepted = true;
        break;
      }
      result.emitted++;
      ack.push(claim.row_id);
    }
    await touch();
    Object.assign(result, await settle(q, 'audit_row', ack, defer));
    return result;
  });
}

/** One login_failed batch in one transaction: claim (with the login_history fields), emit, ack / defer, commit. */
export async function shipLoginFailureBatch(deps: AuditShipSweepDeps, seen: Set<string> = new Set()): Promise<BatchResult> {
  const batch = deps.batchSize ?? AUDIT_SHIP_BATCH_SIZE;
  const minAge = deps.minAgeSeconds ?? AUDIT_SHIP_MIN_AGE_DEFAULT_SECONDS;
  return deps.withTransaction(async (q) => {
    const claimed = await q.query<ClaimedLoginFailure[]>(CLAIM_LOGIN_FAILURES_SQL, [batch, minAge]);
    const result: BatchResult = { stream: 'login_failed', claimed: claimed.length, fresh: 0, emitted: 0, acked: 0, deferred: 0, notAccepted: false };
    const rows = claimed.filter((r) => !seen.has(r.row_id));
    result.fresh = rows.length;
    if (rows.length === 0) return result;
    for (const r of rows) seen.add(r.row_id);
    const touch = keepAlive(q, deps);
    const ack: string[] = [];
    const defer = new Map<AuditShipDeferReason, string[]>();
    for (const row of rows) {
      await touch();
      if (row.email === null) {
        addDefer(defer, 'source_missing', row.row_id); // O4 (a): the login_history row is gone (or no longer pre-auth)
        continue;
      }
      const email = row.email;
      const provider = row.provider ?? 'password';
      const event = buildOrFail(() =>
        buildLoginFailedSecurityEvent(
          {
            email,
            reason: provider === 'password' ? 'invalid_credentials' : 'provider_sign_in_refused',
            provider,
            occurredAt: new Date(row.created_at).getTime(),
            loginHistoryId: row.row_id,
          },
          'worker',
          { reshipped: true },
        ),
      );
      if (event === 'failed' || !event) {
        addDefer(defer, 'build_failed', row.row_id);
        continue;
      }
      const accepted = await deps.sink.emit(event); // throws under `refuse`: the batch rolls back
      if (accepted !== true) {
        result.notAccepted = true;
        break;
      }
      result.emitted++;
      ack.push(row.row_id);
    }
    await touch();
    Object.assign(result, await settle(q, 'login_failed', ack, defer));
    return result;
  });
}

export interface SweepRunResult {
  emitted: number;
  acked: number;
  deferred: number;
  batches: number;
  failed: AuditShipStream[];
  /** True when the slot's budget ran out while rows were still waiting (they roll into the next slot). */
  budgetExhausted: boolean;
}

/**
 * One run: batches alternate between the two streams while each has rows waiting and the time budget lasts. A stream that
 * fails (a sink or database error) stops for this run and is reported by name. Never throws.
 */
export async function runAuditShipSweep(deps: AuditShipSweepDeps): Promise<SweepRunResult> {
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.slotBudgetMs ?? AUDIT_SHIP_SLOT_BUDGET_MS);
  const batch = deps.batchSize ?? AUDIT_SHIP_BATCH_SIZE;
  const out: SweepRunResult = { emitted: 0, acked: 0, deferred: 0, batches: 0, failed: [], budgetExhausted: false };
  const streams: Array<{ stream: AuditShipStream; run: (seen: Set<string>) => Promise<BatchResult>; seen: Set<string>; open: boolean }> = [
    { stream: 'audit_row', run: (seen) => shipAuditRowBatch(deps, seen), seen: new Set(), open: true },
    { stream: 'login_failed', run: (seen) => shipLoginFailureBatch(deps, seen), seen: new Set(), open: true },
  ];
  while (streams.some((s) => s.open)) {
    for (const s of streams) {
      if (!s.open) continue;
      if (now() >= deadline) {
        out.budgetExhausted = true;
        s.open = false;
        continue;
      }
      try {
        const r = await s.run(s.seen);
        out.batches++;
        out.emitted += r.emitted;
        out.acked += r.acked;
        out.deferred += r.deferred;
        if (r.notAccepted) {
          out.failed.push(s.stream);
          deps.logger.warn(`audit ship sweep (${s.stream}): the sink did not accept an event; the rest stays pending for the next run`);
          s.open = false;
        } else if (r.claimed < batch || r.fresh === 0) {
          s.open = false; // drained, or only rows already handled in this run are left
        }
      } catch (error) {
        s.open = false;
        out.failed.push(s.stream);
        deps.logger.warn(`audit ship sweep (${s.stream}) failed (${(error as Error)?.name ?? 'Error'}); the claimed rows stay pending, the next run ships them`);
      }
    }
  }
  if (out.budgetExhausted) deps.logger.warn('audit ship sweep: the slot budget ran out with rows still pending; the next slot continues');
  if (out.emitted > 0) deps.logger.log(`audit ship sweep: shipped ${out.emitted} security event(s) from PostgreSQL (duplicates of live copies carry the same id)`);
  if (out.deferred > 0) deps.logger.warn(`audit ship sweep: ${out.deferred} pending row(s) could not be shipped and were kept (deferred)`);
  return out;
}

/** O5 (a): sink `none` only. Clears pending rows older than the definer's hard 24 h floor, in bounded batches. Never throws. */
export async function runAuditShipPurge(deps: AuditShipSweepDeps): Promise<{ purged: number; failed: boolean }> {
  if (deps.sinkMode !== 'none') {
    deps.logger.warn('audit ship purge refused: it runs only with CREWFLOW_AUDIT_SINK=none');
    return { purged: 0, failed: true };
  }
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.slotBudgetMs ?? AUDIT_SHIP_SLOT_BUDGET_MS);
  const limit = deps.purgeBatch ?? AUDIT_SHIP_PURGE_BATCH;
  let purged = 0;
  try {
    while (now() < deadline) {
      const n = await deps.withTransaction(async (q) => Number((await q.query<Array<{ n: number | string }>>(PURGE_SQL, [limit]))[0]?.n ?? 0));
      purged += n;
      if (n < limit) break;
    }
  } catch (error) {
    deps.logger.warn(`audit ship purge failed (${(error as Error)?.name ?? 'Error'}); the next slot retries`);
    return { purged, failed: true };
  }
  if (purged > 0) deps.logger.log(`audit ship purge: cleared ${purged} pending row(s) older than 24 h (CREWFLOW_AUDIT_SINK=none; core.audit_log is unchanged)`);
  return { purged, failed: false };
}

/** W3: the alerts a status read raises while a sink is configured (pure, for the unit test). */
export function auditShipStatusAlerts(status: readonly AuditShipStatusRow[], alertOldestSeconds = AUDIT_SHIP_ALERT_OLDEST_SECONDS): string[] {
  const out: string[] = [];
  for (const s of status) {
    if (s.pending > 0 && s.oldestAgeSeconds > alertOldestSeconds) {
      out.push(`ALERT audit ship (${s.stream}): the oldest pending security event is ${s.oldestAgeSeconds} s old (over ${alertOldestSeconds} s); ${s.pending} pending`);
    }
    if (s.deferred > 0) {
      out.push(`ALERT audit ship (${s.stream}): ${s.deferred} pending security event(s) cannot be shipped (deferred, up to ${s.maxAttempts} attempts); an operator must resolve them`);
    }
  }
  return out;
}

/** The Worker's timer: one run at a time, on each maintenance slot, stopped (and drained) on shutdown. */
export class AuditShipSweeper {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = false;
  private readonly failedRuns = new Map<AuditShipStream, number>();

  constructor(
    private readonly deps: AuditShipSweepDeps,
    private readonly intervalMs: number = AUDIT_SHIP_DEFAULT_INTERVAL_MS,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Arms a one-shot timer for the next slot on the epoch grid; each run re-arms for the slot after it. */
  start(): void {
    if (this.timer || this.stopped) return;
    const arm = () => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.tick();
        arm();
      }, msUntilNextSlot(this.clock(), this.intervalMs));
      this.timer.unref?.();
    };
    arm();
  }

  /** One run unless one is already running (or the sweeper is stopped). Sink `none`: the 24 h purge only (O5 (a)). */
  tick(): Promise<unknown> {
    if (this.stopped || this.running) return this.running ?? Promise.resolve();
    this.running = (this.deps.sinkMode === 'none' ? runAuditShipPurge(this.deps) : this.shipAndCheck()).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async shipAndCheck(): Promise<SweepRunResult> {
    const result = await runAuditShipSweep(this.deps);
    for (const stream of ['audit_row', 'login_failed'] as const) {
      const n = result.failed.includes(stream) ? (this.failedRuns.get(stream) ?? 0) + 1 : 0;
      this.failedRuns.set(stream, n);
      if (n >= AUDIT_SHIP_ALERT_AFTER_FAILED_RUNS) {
        this.deps.logger.warn(`ALERT audit ship sweep (${stream}) has failed ${n} runs in a row: the durable off-host copy is not draining`);
      }
    }
    try {
      const status = await this.deps.withTransaction((q) => readPendingStatus(q));
      for (const alert of auditShipStatusAlerts(status)) this.deps.logger.warn(alert);
    } catch (error) {
      this.deps.logger.warn(`ALERT audit ship: the pending status could not be read (${(error as Error)?.name ?? 'Error'})`);
    }
    return result;
  }

  /** No new run; waits for the one in flight (its transaction commits or rolls back on its own). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }
}
