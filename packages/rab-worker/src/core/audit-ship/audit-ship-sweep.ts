import { formatSecurityAuditEvent, SecurityAuditEvent, SecurityAuditSink } from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';
import { AuditLogShippingRow, buildAuditRowSecurityEvent, buildLoginFailedSecurityEvent } from '@rab/server/engine/core-modules/audit-events/build-security-audit-event';
import { SHIPPED_AUDIT_ACTIONS } from '@rab/server/engine/core-modules/audit-events/security-audit-event-catalogue';
import { AUDIT_SHIP_LOGIN_FAILURES_MAX, AuditShipSink, AuditShipStream } from '@rab/server/database/typeorm/core/audit-ship-cursor-sql';

/**
 * Owner decision 3a (2026-12-18): the DURABLE half of the off-host security audit copy. The live copy (API/Worker → BullMQ →
 * the audit-event consumer → the sink) is best effort: when Redis refuses writes (maxmemory + noeviction) or is down, the
 * publish fails and that event is never shipped. This sweep re-ships every committed row after a per-sink, per-stream cursor
 * (core.audit_ship_cursor, AuditShipCursor1786724400000) straight from PostgreSQL to the sink: NO Redis on the path, so a
 * Redis that refuses writes delays nothing here.
 *
 * One run, per stream, in ONE runtime transaction that holds the stream's cursor row (core.audit_ship_cursor_lock: FOR
 * UPDATE SKIP LOCKED — one sweeper at a time across replicas; zero rows = another replica is sweeping, skip):
 *   audit_row     every organisation (core.worker_list_organisations) is read under ITS tenant context, READ ONLY, exactly
 *                 like the live consumer: security-catalogue actions with (created_at, id) after the cursor and not after the
 *                 bound (the horizon, now() - lag). An organisation with more than PER_ORG_LIMIT rows lowers the bound to its
 *                 last row read, so the cursor never passes a row that was not emitted (rows above a lowered bound are not emitted
 *                 in this batch; the next batch reads them). The rows held in memory per batch are capped
 *                 (BATCH_ROW_CAP) the same way: past the cap the bound drops to the cap-th row.
 *   login_failed  core.audit_ship_login_failures (SECURITY DEFINER): pre-authentication failures after the cursor.
 * Every row is emitted (redacted by build-security-audit-event.ts and the sink), marked `reshipped: true`, carrying the
 * row's id (`auditLogId` / `loginHistoryId`) — the same id the live copy carries, so the collector de-duplicates. Then the
 * cursor advances (forward only, never past the horizon) and the transaction commits. A sink failure (policy `refuse`)
 * throws: the transaction rolls back, the cursor stays, the next run re-ships (at-least-once).
 *
 * Fixed reason for a re-shipped login failure: core.login_history does not record WHY a password sign-in failed, so a
 * password row is re-shipped as `invalid_credentials` (an `ambiguous_accounts` failure included) and a provider row as
 * `provider_sign_in_refused` without the provider's refusal code. The live copy carries the exact reason.
 */
/**
 * The sweep is the re-send SAFETY NET, not the live path, so it runs in the shared maintenance slots (owner plan item 9:
 * maintenance grouped at hh:00 / hh:30 UTC; only time-critical work keeps its own timers). Same convention as the
 * maintenance window of #431 (perf/idle-and-restart-backoff): slots on the epoch grid of the 1800 s default window, so a
 * Neon-style database is woken once per slot for all maintenance together, never by this sweep on its own.
 */
export const AUDIT_SHIP_SWEEP_INTERVAL_MS = 30 * 60_000;

/** Milliseconds from `nowMs` to the next slot on the epoch grid of `intervalMs` (a full interval when exactly on a slot). */
export function msUntilNextSlot(nowMs: number, intervalMs: number): number {
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) throw new Error('audit ship sweep: the interval must be positive whole milliseconds');
  const rest = nowMs % intervalMs;
  return rest === 0 ? intervalMs : intervalMs - rest;
}
/** Rows read per organisation per batch (one more is read to see whether the organisation has more). */
export const AUDIT_SHIP_PER_ORG_LIMIT = 500;
/** Pre-auth failures per batch (the definer clamps to the same maximum). */
export const AUDIT_SHIP_LOGIN_FAILURE_BATCH = AUDIT_SHIP_LOGIN_FAILURES_MAX;
/** Batches per stream per run: a long Redis outage is caught up over several runs instead of one long transaction. */
export const AUDIT_SHIP_MAX_BATCHES_PER_RUN = 10;
/** Rows held in memory per audit_row batch across all organisations (security review F1): past it the bound is lowered. */
export const AUDIT_SHIP_BATCH_ROW_CAP = 2_000;
/**
 * The cursor lock lives on one pooled connection while the organisation reads run on others; the runtime pool kills a
 * session idle in a transaction for 60 s (idle_in_transaction_session_timeout). The sweep touches the lock connection
 * whenever this long has passed since its last statement (security review F1).
 */
export const AUDIT_SHIP_KEEPALIVE_MS = 15_000;
/** Consecutive failed runs of one stream before the sweeper's warning says ALERT (security review F1). */
export const AUDIT_SHIP_ALERT_AFTER_FAILED_RUNS = 3;
/** The largest uuid: a bound at the horizon includes every id at that instant. */
export const AUDIT_SHIP_MAX_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

// Timestamps leave PostgreSQL as to_char(<ts> AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'): UTC, microseconds, fixed
// width — they compare correctly as strings and round-trip through ::timestamptz without loss (a JS Date would drop the µs).

export const CURSOR_LOCK_SQL = `SELECT pg_catalog.to_char(l.shipped_through_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS through_at,
       l.shipped_through_id::text AS through_id,
       pg_catalog.to_char(l.horizon AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS horizon
  FROM core.audit_ship_cursor_lock($1, $2) l`;

export const CURSOR_ADVANCE_SQL = `SELECT core.audit_ship_cursor_advance($1, $2, $3::timestamptz, $4::uuid) AS moved`;

export const LOGIN_FAILURES_SQL = `SELECT f.id::text AS id, f.email, f.provider,
       pg_catalog.to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_key
  FROM core.audit_ship_login_failures($1, $2) f`;

/** Read under the organisation's tenant context (FORCE RLS), READ ONLY. The explicit organisation filter only helps the index. */
export const AUDIT_ROWS_SQL = `SELECT a.id::text AS id, a.organisation_id::text AS organisation_id, a.actor_user_id::text AS actor_user_id,
       a.target_user_id::text AS target_user_id, a.action, a.entity_type, a.entity_id::text AS entity_id, a.metadata, a.created_at,
       pg_catalog.to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_key
  FROM core.audit_log a
 WHERE a.organisation_id = $1::uuid
   AND a.action = ANY ($2::text[])
   AND (a.created_at, a.id) > ($3::timestamptz, $4::uuid)
   AND (a.created_at, a.id) <= ($5::timestamptz, $6::uuid)
 ORDER BY a.created_at, a.id
 LIMIT $7`;

export interface Queryable {
  query<R = unknown>(sql: string, params?: unknown[]): Promise<R>;
}

export interface ShipKey {
  at: string;
  id: string;
}

export type AuditRowForShip = AuditLogShippingRow & { created_key: string };

export interface AuditShipSweepDeps {
  sinkMode: AuditShipSink;
  sink: SecurityAuditSink;
  /** One transaction on the runtime pool; the cursor lock lives in it. Rolls back when `fn` throws. */
  withTransaction<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** core.worker_list_organisations, keyset-paged. */
  organisationIds(): AsyncIterable<string>;
  /** Runs `fn` READ ONLY under the organisation's tenant context (runScopedForOrg). */
  runForOrganisation<T>(organisationId: string, fn: (q: Queryable) => Promise<T>): Promise<T>;
  logger: { log(message: string): void; warn(message: string): void };
  perOrgLimit?: number;
  batchRowCap?: number;
  loginFailureBatch?: number;
  maxBatchesPerRun?: number;
  keepAliveMs?: number;
  now?: () => number;
}

export interface StreamRunResult {
  stream: AuditShipStream;
  /** False: another replica holds the cursor (or it is missing). */
  locked: boolean;
  emitted: number;
  advanced: boolean;
  /** True when the batch stopped at a lowered bound / a full page (more rows may be waiting). */
  more: boolean;
  /** Rows the event builder refused (malformed): skipped and counted, never retried forever (security review F4). */
  skipped: number;
}

const keyCompare = (a: ShipKey, b: ShipKey): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const SHIPPABLE_ACTIONS = Object.freeze(Object.keys(SHIPPED_AUDIT_ACTIONS));

interface CursorRow {
  through_at: string;
  through_id: string;
  horizon: string;
}

async function lockCursor(q: Queryable, sink: AuditShipSink, stream: AuditShipStream): Promise<CursorRow | null> {
  const rows = await q.query<CursorRow[]>(CURSOR_LOCK_SQL, [sink, stream]);
  return rows[0] ?? null;
}

/** Keeps the lock connection out of `idle in transaction` long enough for the server to kill it. */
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
 * Builds one event and formats it once as the sink will (formatSecurityAuditEvent is deterministic: event-type shape,
 * redaction, JSON). A row that cannot be built or formatted is a poison row: counted and skipped, never thrown into the
 * batch, so one malformed row cannot hold the cursor forever (security review F4). What still throws from `emit` after this
 * is the sink's WRITE (transient): that rolls the batch back.
 */
function buildOrSkip(build: () => SecurityAuditEvent | null): SecurityAuditEvent | null | 'skip' {
  try {
    const event = build();
    if (event) formatSecurityAuditEvent(event);
    return event;
  } catch {
    return 'skip';
  }
}

async function advanceCursor(q: Queryable, sink: AuditShipSink, stream: AuditShipStream, to: ShipKey): Promise<boolean> {
  const rows = await q.query<Array<{ moved: boolean }>>(CURSOR_ADVANCE_SQL, [sink, stream, to.at, to.id]);
  return rows[0]?.moved === true;
}

/** One audit_row batch: read every organisation, emit what is at or below the (possibly lowered) bound, advance. */
export async function shipAuditRowBatch(deps: AuditShipSweepDeps): Promise<StreamRunResult> {
  const perOrg = deps.perOrgLimit ?? AUDIT_SHIP_PER_ORG_LIMIT;
  const rowCap = Math.max(perOrg, deps.batchRowCap ?? AUDIT_SHIP_BATCH_ROW_CAP);
  return deps.withTransaction(async (q) => {
    const cursor = await lockCursor(q, deps.sinkMode, 'audit_row');
    if (!cursor) return { stream: 'audit_row', locked: false, emitted: 0, advanced: false, more: false, skipped: 0 };
    const touch = keepAlive(q, deps);
    const after: ShipKey = { at: cursor.through_at, id: cursor.through_id };
    let bound: ShipKey = { at: cursor.horizon, id: AUDIT_SHIP_MAX_ID };
    if (keyCompare(after, bound) >= 0) return { stream: 'audit_row', locked: true, emitted: 0, advanced: false, more: false, skipped: 0 };
    const rowKey = (r: AuditRowForShip): ShipKey => ({ at: r.created_key, id: r.id });
    let lowered = false;
    let collected: AuditRowForShip[] = [];
    for await (const organisationId of deps.organisationIds()) {
      await touch();
      const rows = await deps.runForOrganisation(organisationId, (s) =>
        s.query<AuditRowForShip[]>(AUDIT_ROWS_SQL, [organisationId, SHIPPABLE_ACTIONS, after.at, after.id, bound.at, bound.id, perOrg + 1]),
      );
      if (rows.length > perOrg) {
        bound = rowKey(rows[perOrg - 1]!);
        lowered = true;
        collected.push(...rows.slice(0, perOrg));
      } else {
        collected.push(...rows);
      }
      collected = collected.filter((r) => keyCompare(rowKey(r), bound) <= 0);
      if (collected.length > rowCap) {
        // Memory cap across organisations: keep the rowCap lowest keys and lower the bound to the last of them.
        collected.sort((a, b) => keyCompare(rowKey(a), rowKey(b)));
        collected = collected.slice(0, rowCap);
        bound = rowKey(collected[rowCap - 1]!);
        lowered = true;
      }
    }
    const ship = collected.filter((r) => keyCompare(rowKey(r), bound) <= 0).sort((a, b) => keyCompare(rowKey(a), rowKey(b)));
    let emitted = 0;
    let skipped = 0;
    for (const row of ship) {
      await touch();
      const event = buildOrSkip(() => buildAuditRowSecurityEvent(row, 'worker', { reshipped: true }));
      if (event === 'skip') skipped++;
      if (!event || event === 'skip') continue;
      await deps.sink.emit(event); // throws under `refuse`: rolled back, the cursor stays
      emitted++;
    }
    if (skipped) deps.logger.warn(`audit ship sweep (audit_row): ${skipped} row(s) could not be built into an event and were skipped`);
    const advanced = await advanceCursor(q, deps.sinkMode, 'audit_row', bound);
    return { stream: 'audit_row', locked: true, emitted, advanced, more: lowered, skipped };
  });
}

/** One login_failed batch: the definer returns the failures after the cursor; emit them; advance. */
export async function shipLoginFailureBatch(deps: AuditShipSweepDeps): Promise<StreamRunResult> {
  const batch = deps.loginFailureBatch ?? AUDIT_SHIP_LOGIN_FAILURE_BATCH;
  return deps.withTransaction(async (q) => {
    const cursor = await lockCursor(q, deps.sinkMode, 'login_failed');
    if (!cursor) return { stream: 'login_failed', locked: false, emitted: 0, advanced: false, more: false, skipped: 0 };
    const touch = keepAlive(q, deps);
    const after: ShipKey = { at: cursor.through_at, id: cursor.through_id };
    const horizon: ShipKey = { at: cursor.horizon, id: AUDIT_SHIP_MAX_ID };
    if (keyCompare(after, horizon) >= 0) return { stream: 'login_failed', locked: true, emitted: 0, advanced: false, more: false, skipped: 0 };
    const rows = await q.query<Array<{ id: string; email: string; provider: string | null; created_key: string }>>(LOGIN_FAILURES_SQL, [deps.sinkMode, batch]);
    let emitted = 0;
    let skipped = 0;
    for (const row of rows) {
      await touch();
      const provider = row.provider ?? 'password';
      const event = buildOrSkip(() => buildLoginFailedSecurityEvent(
        {
          email: row.email,
          reason: provider === 'password' ? 'invalid_credentials' : 'provider_sign_in_refused',
          provider,
          occurredAt: Date.parse(row.created_key),
          loginHistoryId: row.id,
        },
        'worker',
        { reshipped: true },
      ));
      if (event === 'skip' || !event) {
        skipped++;
        continue;
      }
      await deps.sink.emit(event); // throws under `refuse`: rolled back, the cursor stays
      emitted++;
    }
    if (skipped) deps.logger.warn(`audit ship sweep (login_failed): ${skipped} row(s) could not be built into an event and were skipped`);
    // A full page may have more after its last row; a short page exhausted everything up to the horizon.
    const full = rows.length >= batch;
    const to: ShipKey = full ? { at: rows[rows.length - 1]!.created_key, id: rows[rows.length - 1]!.id } : horizon;
    const advanced = await advanceCursor(q, deps.sinkMode, 'login_failed', to);
    return { stream: 'login_failed', locked: true, emitted, advanced, more: full, skipped };
  });
}

/** One run: each stream, batch after batch while more is waiting (bounded). Never throws: a failure is logged by name. */
export async function runAuditShipSweep(deps: AuditShipSweepDeps): Promise<{ emitted: number; failed: AuditShipStream[] }> {
  const maxBatches = deps.maxBatchesPerRun ?? AUDIT_SHIP_MAX_BATCHES_PER_RUN;
  let emitted = 0;
  const failed: AuditShipStream[] = [];
  for (const [stream, batch] of [
    ['audit_row', shipAuditRowBatch],
    ['login_failed', shipLoginFailureBatch],
  ] as const) {
    try {
      for (let i = 0; i < maxBatches; i++) {
        const result = await batch(deps);
        emitted += result.emitted;
        if (!result.locked || !result.more) break;
      }
    } catch (error) {
      failed.push(stream);
      deps.logger.warn(`audit ship sweep (${stream}) failed (${(error as Error)?.name ?? 'Error'}); the cursor stays, the next run re-ships`);
    }
  }
  if (emitted > 0) deps.logger.log(`audit ship sweep: re-shipped ${emitted} security event(s) from PostgreSQL (duplicates of live copies carry the same id)`);
  return { emitted, failed };
}

/** The Worker's timer: one run at a time, on each maintenance slot (hh:00 / hh:30 UTC at the default), stopped (and drained) on shutdown. */
export class AuditShipSweeper {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = false;
  private readonly failedRuns = new Map<AuditShipStream, number>();

  constructor(
    private readonly deps: AuditShipSweepDeps,
    private readonly intervalMs: number = AUDIT_SHIP_SWEEP_INTERVAL_MS,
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

  /** One run unless one is already running (or the sweeper is stopped). */
  tick(): Promise<unknown> {
    if (this.stopped || this.running) return this.running ?? Promise.resolve();
    this.running = runAuditShipSweep(this.deps)
      .then((result) => {
        for (const stream of ['audit_row', 'login_failed'] as const) {
          const n = result.failed.includes(stream) ? (this.failedRuns.get(stream) ?? 0) + 1 : 0;
          this.failedRuns.set(stream, n);
          if (n >= AUDIT_SHIP_ALERT_AFTER_FAILED_RUNS) {
            this.deps.logger.warn(`ALERT audit ship sweep (${stream}) has failed ${n} runs in a row: the durable off-host copy is not advancing`);
          }
        }
        return result;
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /** No new run; waits for the one in flight (its transaction commits or rolls back on its own). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }
}
