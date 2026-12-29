import { ConflictException } from '@nestjs/common';

/**
 * H154 option A0 (owner 2026-12-29 13:30, SQL-REVIEW §157): a shift cancel or QR rotation that arrives during a clock-in
 * rush waits on the shift row (`FOR UPDATE`) for a gap with no clock-in in flight, because new clock-ins (`FOR KEY SHARE`)
 * pass a waiting writer. If no gap comes before the runtime statement timeout, the manager gets this clean 409 instead
 * of a 500. Nothing is written: the failed statement aborted the transaction, and throwing rolls it back.
 */
export const SHIFT_BUSY_CODE = 'SHIFT_BUSY';
export const SHIFT_BUSY_MESSAGE = 'Staff are clocking in on this shift right now. Try again in a few seconds.';

/** PostgreSQL `query_canceled`: what the server's `statement_timeout` raises. */
const QUERY_CANCELED = '57014';
/** node-postgres's client-side `query_timeout` error. It carries no SQLSTATE; its timer can fire a moment before the server's. */
const CLIENT_QUERY_READ_TIMEOUT = 'Query read timeout';

/**
 * True for the two ways a statement that waited out the runtime timeout fails: the server's `statement_timeout` (57014) or
 * the client's `query_timeout`, which defaults to the same 30 s and so can win the race. TypeORM wraps both in
 * `QueryFailedError`, copying the driver's `code` and keeping the original as `driverError`.
 */
export function isStatementTimeout(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { code?: unknown; message?: unknown; driverError?: { code?: unknown; message?: unknown } };
  if (e.code === QUERY_CANCELED || e.driverError?.code === QUERY_CANCELED) return true;
  const noCode = e.code === undefined && (e.driverError === undefined || e.driverError.code === undefined);
  return noCode && (e.message === CLIENT_QUERY_READ_TIMEOUT || e.driverError?.message === CLIENT_QUERY_READ_TIMEOUT);
}

/** Runs the shift-row lock statement; a statement timeout becomes 409 SHIFT_BUSY, and any other error is rethrown unchanged. */
export async function lockOrShiftBusy<T>(lock: () => Promise<T>): Promise<T> {
  try {
    return await lock();
  } catch (error) {
    if (isStatementTimeout(error)) throw new ConflictException({ code: SHIFT_BUSY_CODE, message: SHIFT_BUSY_MESSAGE });
    throw error;
  }
}
