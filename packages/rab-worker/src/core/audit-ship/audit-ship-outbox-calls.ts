import type { AuditShipStream } from '@rab/server/engine/worker-shared/audit-ship';

/**
 * #432 transactional outbox (SQL-REVIEW §85.9): the calls the Worker makes into core.audit_ship_pending. Every one is a
 * rab_secure_owner SECURITY DEFINER function with NO grant (owner decision W2): the runtime login crewflow_owner reaches
 * it through its membership of rab_secure_owner. Parameters are always bound ($n), never interpolated.
 */
export const CLAIM_AUDIT_ROWS_SQL = `SELECT c.row_id::text AS row_id, c.organisation_id::text AS organisation_id, c.action, c.attempts
  FROM core.audit_ship_pending_claim_audit_rows($1, $2) c`;

export const CLAIM_LOGIN_FAILURES_SQL = `SELECT c.row_id::text AS row_id, c.created_at, c.attempts, c.email, c.provider
  FROM core.audit_ship_pending_claim_login_failures($1, $2) c`;

export const ACK_SQL = `SELECT core.audit_ship_pending_ack($1, $2::uuid[]) AS n`;

export const DEFER_SQL = `SELECT core.audit_ship_pending_defer($1, $2::uuid[], $3) AS n`;

export const STATUS_SQL = `SELECT s.stream, s.pending::text AS pending, s.deferred::text AS deferred, s.oldest_age_seconds::text AS oldest_age_seconds,
       s.max_attempts
  FROM core.audit_ship_pending_status() s`;

export const PURGE_SQL = `SELECT core.audit_ship_pending_purge_unshipped($1) AS n`;

export type AuditShipDeferReason = 'row_not_found' | 'build_failed' | 'source_missing';

export interface Queryable {
  query<R = unknown>(sql: string, params?: unknown[]): Promise<R>;
}

/** Deletes pending rows the destination accepted; returns how many were deleted (a row another session holds is skipped). */
export async function ackPending(q: Queryable, stream: AuditShipStream, rowIds: readonly string[]): Promise<number> {
  if (rowIds.length === 0) return 0;
  const rows = await q.query<Array<{ n: number | string }>>(ACK_SQL, [stream, [...rowIds]]);
  return Number(rows[0]?.n ?? 0);
}

/** Counts a failed attempt on rows that cannot be shipped (kept pending, alerted; never dropped while a sink is set). */
export async function deferPending(q: Queryable, stream: AuditShipStream, rowIds: readonly string[], reason: AuditShipDeferReason): Promise<number> {
  if (rowIds.length === 0) return 0;
  const rows = await q.query<Array<{ n: number | string }>>(DEFER_SQL, [stream, [...rowIds], reason]);
  return Number(rows[0]?.n ?? 0);
}

export interface AuditShipStatusRow {
  stream: AuditShipStream;
  pending: number;
  deferred: number;
  oldestAgeSeconds: number;
  maxAttempts: number;
}

export async function readPendingStatus(q: Queryable): Promise<AuditShipStatusRow[]> {
  const rows = await q.query<Array<{ stream: AuditShipStream; pending: string; deferred: string; oldest_age_seconds: string; max_attempts: number }>>(STATUS_SQL);
  return rows.map((r) => ({
    stream: r.stream,
    pending: Number(r.pending),
    deferred: Number(r.deferred),
    oldestAgeSeconds: Number(r.oldest_age_seconds),
    maxAttempts: Number(r.max_attempts),
  }));
}
