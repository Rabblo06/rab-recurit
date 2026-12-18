import type { SecurityAuditSink } from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';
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
 *                 last row read, so the cursor never passes a row that was not emitted (rows above a lowered bound that were
 *                 already emitted are emitted again next run: duplicates, never a loss).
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
export const AUDIT_SHIP_SWEEP_INTERVAL_MS = 5 * 60_000;
/** Rows read per organisation per batch (one more is read to see whether the organisation has more). */
export const AUDIT_SHIP_PER_ORG_LIMIT = 500;
/** Pre-auth failures per batch (the definer clamps to the same maximum). */
export const AUDIT_SHIP_LOGIN_FAILURE_BATCH = AUDIT_SHIP_LOGIN_FAILURES_MAX;
/** Batches per stream per run: a long Redis outage is caught up over several runs instead of one long transaction. */
export const AUDIT_SHIP_MAX_BATCHES_PER_RUN = 10;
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
  loginFailureBatch?: number;
  maxBatchesPerRun?: number;
}

export interface StreamRunResult {
  stream: AuditShipStream;
  /** False: another replica holds the cursor (or it is missing). */
  locked: boolean;
  emitted: number;
  advanced: boolean;
  /** True when the batch stopped at a lowered bound / a full page (more rows may be waiting). */
  more: boolean;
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

async function advanceCursor(q: Queryable, sink: AuditShipSink, stream: AuditShipStream, to: ShipKey): Promise<boolean> {
  const rows = await q.query<Array<{ moved: boolean }>>(CURSOR_ADVANCE_SQL, [sink, stream, to.at, to.id]);
  return rows[0]?.moved === true;
}

/** One audit_row batch: read every organisation, emit what is at or below the (possibly lowered) bound, advance. */
export async function shipAuditRowBatch(deps: AuditShipSweepDeps): Promise<StreamRunResult> {
  const perOrg = deps.perOrgLimit ?? AUDIT_SHIP_PER_ORG_LIMIT;
  return deps.withTransaction(async (q) => {
    const cursor = await lockCursor(q, deps.sinkMode, 'audit_row');
    if (!cursor) return { stream: 'audit_row', locked: false, emitted: 0, advanced: false, more: false };
    const after: ShipKey = { at: cursor.through_at, id: cursor.through_id };
    let bound: ShipKey = { at: cursor.horizon, id: AUDIT_SHIP_MAX_ID };
    if (keyCompare(after, bound) >= 0) return { stream: 'audit_row', locked: true, emitted: 0, advanced: false, more: false };
    let lowered = false;
    const collected: AuditRowForShip[] = [];
    for await (const organisationId of deps.organisationIds()) {
      const rows = await deps.runForOrganisation(organisationId, (s) =>
        s.query<AuditRowForShip[]>(AUDIT_ROWS_SQL, [organisationId, SHIPPABLE_ACTIONS, after.at, after.id, bound.at, bound.id, perOrg + 1]),
      );
      if (rows.length > perOrg) {
        const last = rows[perOrg - 1]!;
        bound = { at: last.created_key, id: last.id };
        lowered = true;
        collected.push(...rows.slice(0, perOrg));
      } else {
        collected.push(...rows);
      }
    }
    const ship = collected.filter((r) => keyCompare({ at: r.created_key, id: r.id }, bound) <= 0).sort((a, b) => keyCompare({ at: a.created_key, id: a.id }, { at: b.created_key, id: b.id }));
    let emitted = 0;
    for (const row of ship) {
      const event = buildAuditRowSecurityEvent(row, 'worker', { reshipped: true });
      if (!event) continue;
      await deps.sink.emit(event); // throws under `refuse`: rolled back, the cursor stays
      emitted++;
    }
    const advanced = await advanceCursor(q, deps.sinkMode, 'audit_row', bound);
    return { stream: 'audit_row', locked: true, emitted, advanced, more: lowered };
  });
}

/** One login_failed batch: the definer returns the failures after the cursor; emit them; advance. */
export async function shipLoginFailureBatch(deps: AuditShipSweepDeps): Promise<StreamRunResult> {
  const batch = deps.loginFailureBatch ?? AUDIT_SHIP_LOGIN_FAILURE_BATCH;
  return deps.withTransaction(async (q) => {
    const cursor = await lockCursor(q, deps.sinkMode, 'login_failed');
    if (!cursor) return { stream: 'login_failed', locked: false, emitted: 0, advanced: false, more: false };
    const after: ShipKey = { at: cursor.through_at, id: cursor.through_id };
    const horizon: ShipKey = { at: cursor.horizon, id: AUDIT_SHIP_MAX_ID };
    if (keyCompare(after, horizon) >= 0) return { stream: 'login_failed', locked: true, emitted: 0, advanced: false, more: false };
    const rows = await q.query<Array<{ id: string; email: string; provider: string | null; created_key: string }>>(LOGIN_FAILURES_SQL, [deps.sinkMode, batch]);
    let emitted = 0;
    for (const row of rows) {
      const provider = row.provider ?? 'password';
      const event = buildLoginFailedSecurityEvent(
        {
          email: row.email,
          reason: provider === 'password' ? 'invalid_credentials' : 'provider_sign_in_refused',
          provider,
          occurredAt: Date.parse(row.created_key),
          loginHistoryId: row.id,
        },
        'worker',
        { reshipped: true },
      );
      await deps.sink.emit(event); // throws under `refuse`: rolled back, the cursor stays
      emitted++;
    }
    // A full page may have more after its last row; a short page exhausted everything up to the horizon.
    const full = rows.length >= batch;
    const to: ShipKey = full ? { at: rows[rows.length - 1]!.created_key, id: rows[rows.length - 1]!.id } : horizon;
    const advanced = await advanceCursor(q, deps.sinkMode, 'login_failed', to);
    return { stream: 'login_failed', locked: true, emitted, advanced, more: full };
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

/** The Worker's timer: one run at a time, every AUDIT_SHIP_SWEEP_INTERVAL_MS, stopped (and drained) on shutdown. */
export class AuditShipSweeper {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = false;

  constructor(
    private readonly deps: AuditShipSweepDeps,
    private readonly intervalMs: number = AUDIT_SHIP_SWEEP_INTERVAL_MS,
  ) {}

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  /** One run unless one is already running (or the sweeper is stopped). */
  tick(): Promise<unknown> {
    if (this.stopped || this.running) return this.running ?? Promise.resolve();
    this.running = runAuditShipSweep(this.deps).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** No new run; waits for the one in flight (its transaction commits or rolls back on its own). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }
}
