import { createHash } from 'node:crypto';

import { Logger, ServiceUnavailableException } from '@nestjs/common';

import {
  createSecurityAuditSink,
  securityAuditSinkConfig,
  type SecurityAuditEvent,
  type SecurityAuditSink,
} from '../../audit-sink/security-audit-sink';
import { trackPendingCacheDelete } from '../../session-snapshot-cache/pending-cache-deletes';

/**
 * L2 (owner 1 Jan 15:50): "every path that changes a user's status (suspend, reinstate, delete, erase), membership or role
 * deletes that user's AUTH_CONTEXT cache entry in the same flow, awaited, surfacing a failure like H153." Twenty does this
 * with `coreEntityCacheService.invalidate(...)` after each write in user.service.ts / user-workspace.service.ts /
 * workspace.service.ts (core-entity-cache.service.ts `invalidate`); this is the same idea, re-implemented.
 *
 * Two ways in, both after the commit (never before: a rollback must leave the cache as it was):
 *   - `clearAuthContextCacheAfterWrite(targets, reason)`: AWAITED by every status / membership / role writer right after
 *     its transaction returns (the writer census, auth-context-cache-writers.spec.ts, fails if one is missing). A delete
 *     that failed throws `AuthContextCacheNotClearedException` (503 AUTH_CONTEXT_CACHE_NOT_CLEARED): the change IS saved
 *     and already in effect (the user's status / roles / security versions are in the cache key, read from PostgreSQL in
 *     the request's own snapshot, so the old entry is unreachable); only an old copy is left, gone within 60 s. The owner's
 *     Q2 allowed success + a warning only if that warning raises an alert; the independent review of #643 found no alert
 *     rule or off-host shipper exists yet, so per the owner ("Otherwise use the 503") the 503 stays. Each failure is ALSO
 *     reported (`reportAuthContextCacheDeleteFailure`): an error-level log line and a `critical`
 *     `auth.context_cache.delete_failed` event to the security audit sink. These are signals, not an alert: an alert rule
 *     is a follow-up once the production log shipper is chosen.
 *   - `invalidateAuthContextCache(target, reason)`: never throws; called by `UserSessionCacheService.invalidate`, which every
 *     security-version bump and revoke already reaches after commit, so those paths delete their AUTH_CONTEXT entries too. A
 *     failure there is reported the same way, at most once per REPORT_INTERVAL_MS per process (the count of the ones held
 *     back rides on the next report).
 *
 * Process-wide, like user-session-cache-invalidation.ts: `AuthContextCacheService` registers itself (AuthModule: the API
 * and the CLI both load it), so services and CLI commands reach it without a new constructor dependency. With nothing
 * registered (a process without AuthModule, a unit test) there is nothing to delete from here and the call succeeds; an
 * entry another process wrote is still bounded by the version key, the 60 s TTL and that process's own deletes.
 */
export type AuthContextCacheTarget =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'user'; readonly userId: string }
  | { readonly kind: 'organisation'; readonly organisationId: string };

export interface AuthContextCacheInvalidator {
  isEnabled(): boolean;
  /** Never throws; `ok: false` when the delete failed (the invalidator trips the breaker and logs it). */
  invalidate(target: AuthContextCacheTarget, reason: string): Promise<{ ok: boolean; deleted: number }>;
}

let current: AuthContextCacheInvalidator | null = null;

export function registerAuthContextCacheInvalidator(invalidator: AuthContextCacheInvalidator): void {
  current = invalidator;
}

export function unregisterAuthContextCacheInvalidator(invalidator: AuthContextCacheInvalidator): void {
  if (current === invalidator) current = null;
}

/** Test seam only. */
export function currentAuthContextCacheInvalidatorForTests(): AuthContextCacheInvalidator | null {
  return current;
}

/** The security audit event type a failed delete is reported with (a signal; no alert rule matches it yet). */
export const AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE = 'auth.context_cache.delete_failed';

export const AUTH_CONTEXT_CACHE_NOT_CLEARED = 'AUTH_CONTEXT_CACHE_NOT_CLEARED';

/**
 * Security review of #643 (L): repeating the change is a no-op or a 409 and never re-runs the delete, so the text says what
 * is true.
 */
export const AUTH_CONTEXT_CACHE_NOT_CLEARED_MESSAGE =
  'The change is saved and already in effect. The server could not clear an old cached copy; it expires within 60 seconds. No action is needed.';

/** The after-commit chain's failure reports are limited to one per this interval per process (review of #643, Low 2). */
export const AUTH_CONTEXT_CACHE_FAILURE_REPORT_INTERVAL_MS = 60_000;

const logger = new Logger('AuthContextCacheInvalidation');

/** The target for a log line: its kind and a short hash of its id, never the id in clear. */
export function describeAuthContextCacheTarget(target: AuthContextCacheTarget): string {
  const id = target.kind === 'user' ? target.userId : target.kind === 'organisation' ? target.organisationId : target.sessionId;
  return `${target.kind}:${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}

function safeReason(reason: string): string {
  return /^[a-z0-9_:-]{1,64}$/i.test(reason) ? reason : 'a security change';
}

export class AuthContextCacheNotClearedException extends ServiceUnavailableException {
  constructor() {
    super({ code: AUTH_CONTEXT_CACHE_NOT_CLEARED, message: AUTH_CONTEXT_CACHE_NOT_CLEARED_MESSAGE });
  }
}

let reportSink: SecurityAuditSink | null = null;
let reportSinkOverride: SecurityAuditSink | null = null;
let lastChainReportAt: number | null = null;
let chainReportsHeldBack = 0;

/** Test seam only: the sink failure reports go to (null = the process's configured sink again); also resets the limit. */
export function setAuthContextCacheReportSinkForTests(sink: SecurityAuditSink | null): void {
  reportSinkOverride = sink;
  reportSink = null;
  lastChainReportAt = null;
  chainReportsHeldBack = 0;
}

/**
 * One failure report: an error-level log line (target kinds and 12-hex hashes of the ids, never an id) and one `critical`
 * `auth.context_cache.delete_failed` event to the security audit sink (securityAuditSinkConfig; stdout in production). A
 * signal for whoever reads the logs, NOT an alert: no alert rule matches it until the production log shipper is chosen
 * (follow-up). Never throws; a sink that does not record the event is said on a second error line.
 */
export async function reportAuthContextCacheDeleteFailure(
  failed: readonly AuthContextCacheTarget[],
  reason: string,
  options: { processLabel?: string; heldBack?: number } = {},
): Promise<boolean> {
  const targets = failed.map(describeAuthContextCacheTarget);
  const why = safeReason(reason);
  const label = options.processLabel && /^[a-z0-9:_-]{1,32}$/i.test(options.processLabel) ? options.processLabel : 'api';
  const heldBack = options.heldBack ?? 0;
  logger.error(
    `auth-context cache delete failed after ${why} (${targets.join(', ')})${heldBack ? ` (+${heldBack} earlier failure(s) not reported separately)` : ''}: the change is saved and in effect; the old entry is unreachable by key, expires within 60 s, and this process serves no cached auth context for 60 s. Check Redis.`,
  );
  const event: SecurityAuditEvent = {
    type: AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE,
    severity: 'critical',
    process: label,
    organisationId: null,
    actorUserId: null,
    detail: { reason: why, targets, count: failed.length, ...(heldBack ? { heldBack } : {}) },
  };
  try {
    const sink = reportSinkOverride ?? (reportSink ??= createSecurityAuditSink(securityAuditSinkConfig(process.env)));
    const accepted = await sink.emit(event);
    if (accepted !== true) logger.error(`auth-context cache delete failure NOT recorded in the security audit sink (sink ${sink.mode}).`);
    return accepted === true;
  } catch (error) {
    logger.error(`auth-context cache delete failure NOT recorded in the security audit sink (${(error as Error)?.name ?? 'Error'}).`);
    return false;
  }
}

/** The delete itself: tracked like every session-cache delete; never throws; `ok: false` on any failure. */
async function runInvalidate(target: AuthContextCacheTarget, reason: string): Promise<{ ok: boolean }> {
  const invalidator = current;
  if (!invalidator || !invalidator.isEnabled()) return { ok: true };
  try {
    const result = await trackPendingCacheDelete(invalidator.invalidate(target, reason), (r) => !r.ok);
    return { ok: result.ok };
  } catch {
    // `invalidate` never throws; if it ever did, that is a failed delete, never a silent success.
    return { ok: false };
  }
}

/**
 * Deletes `target`'s AUTH_CONTEXT entries now. Never throws. The delete is tracked like every session-cache delete
 * (pending-cache-deletes.ts), so the HTTP request that caused it waits for it (AwaitCacheDeletesInterceptor), a failure marks
 * that request (H153), and a CLI waits for it before its Redis client closes. Review of #643 (Low 2): a failure is reported
 * like a writer's (error line + critical event), at most once per AUTH_CONTEXT_CACHE_FAILURE_REPORT_INTERVAL_MS.
 */
export async function invalidateAuthContextCache(target: AuthContextCacheTarget, reason: string): Promise<{ ok: boolean }> {
  const result = await runInvalidate(target, reason);
  if (!result.ok) {
    const now = Date.now();
    if (lastChainReportAt !== null && now - lastChainReportAt < AUTH_CONTEXT_CACHE_FAILURE_REPORT_INTERVAL_MS) {
      chainReportsHeldBack += 1;
    } else {
      lastChainReportAt = now;
      const heldBack = chainReportsHeldBack;
      chainReportsHeldBack = 0;
      await reportAuthContextCacheDeleteFailure([target], reason, { heldBack });
    }
  }
  return result;
}

/**
 * Awaited by every user status / membership / role writer right AFTER its transaction committed. Deletes each target's
 * AUTH_CONTEXT entries; if any delete failed, reports it (`reportAuthContextCacheDeleteFailure`, every time) and throws
 * `AuthContextCacheNotClearedException` (503). With the cache off, or no cache in this process, there is nothing to delete
 * and nothing is awaited. `processLabel` names the emitting process on the report (default `api`).
 */
export async function clearAuthContextCacheAfterWrite(
  targets: readonly AuthContextCacheTarget[],
  reason: string,
  options: { processLabel?: string } = {},
): Promise<void> {
  const results = await Promise.all(targets.map((target) => runInvalidate(target, reason)));
  const failed = targets.filter((_, i) => !results[i]!.ok);
  if (failed.length === 0) return;
  await reportAuthContextCacheDeleteFailure(failed, reason, { processLabel: options.processLabel });
  throw new AuthContextCacheNotClearedException();
}
