import { createHash } from 'node:crypto';

import { Logger } from '@nestjs/common';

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
 *     its transaction returns (the writer census, auth-context-cache-writers.spec.ts, fails if one is missing). Owner Q2
 *     (2 Jan 05:30): a delete that failed leaves the write SUCCESSFUL and raises an ALERT (`raiseAuthContextCacheDeleteAlert`:
 *     an error-level `ALERT` log line plus a `critical` `auth.context_cache.delete_failed` event to the external security
 *     audit sink, the posture-drift monitor's alert path). The change IS saved and already in effect: the user's status,
 *     roles and security versions are in the cache key, read from PostgreSQL in each request's own snapshot, so the old
 *     entry is unreachable at once; it is also gone within its 60 s TTL, this process serves no hit for 60 s (the breaker),
 *     and after a lost Redis connection no hit is served until the H153 reconnect clear ran (`sessionCacheGateOpen`). The
 *     result says which targets failed (the containment CLI exits non-zero on it). Nothing is hidden or retried silently.
 *   - `invalidateAuthContextCache(target, reason)`: never throws; called by `UserSessionCacheService.invalidate`, which every
 *     security-version bump and revoke already reaches after commit, so those paths delete their AUTH_CONTEXT entries too.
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

/** The external security audit event a failed delete raises (owner Q2: "the warning raises an alert"). */
export const AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE = 'auth.context_cache.delete_failed';

const logger = new Logger('AuthContextCacheInvalidation');

/** The target for a log line: its kind and a short hash of its id, never the id in clear. */
export function describeAuthContextCacheTarget(target: AuthContextCacheTarget): string {
  const id = target.kind === 'user' ? target.userId : target.kind === 'organisation' ? target.organisationId : target.sessionId;
  return `${target.kind}:${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}

function safeReason(reason: string): string {
  return /^[a-z0-9_:-]{1,64}$/i.test(reason) ? reason : 'a security change';
}

/**
 * Deletes `target`'s AUTH_CONTEXT entries now. Never throws. The delete is tracked like every session-cache delete
 * (pending-cache-deletes.ts), so the HTTP request that caused it waits for it (AwaitCacheDeletesInterceptor), a failure marks
 * that request (H153), and a CLI waits for it before its Redis client closes.
 */
export async function invalidateAuthContextCache(target: AuthContextCacheTarget, reason: string): Promise<{ ok: boolean }> {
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

let alertSink: SecurityAuditSink | null = null;
let alertSinkOverride: SecurityAuditSink | null = null;

/** Test seam only: the sink the alert is sent to (null = the process's configured sink again). */
export function setAuthContextCacheAlertSinkForTests(sink: SecurityAuditSink | null): void {
  alertSinkOverride = sink;
  alertSink = null;
}

/**
 * Owner Q2: the ALERT for a failed AUTH_CONTEXT delete. One error-level line (`ALERT auth-context cache delete failed`, the
 * repo's alert-line convention: boot-refusal-backoff.ts, the audit-ship `ALERT`, the posture monitor's `SECURITY ALERT`) and
 * one `critical` event to the external security audit sink (securityAuditSinkConfig: stdout shipped off-host in
 * production, fail closed on a bad configuration), the same path the posture-drift monitor alerts on. The event carries the
 * target kinds, hashed ids and the reason only. Never throws: a sink that is missing or refuses is said on the log line,
 * and the write it follows has already committed either way.
 */
export async function raiseAuthContextCacheDeleteAlert(
  failed: readonly AuthContextCacheTarget[],
  reason: string,
  processLabel = 'api',
): Promise<boolean> {
  const targets = failed.map(describeAuthContextCacheTarget);
  const why = safeReason(reason);
  logger.error(
    `ALERT auth-context cache delete failed after ${why} (${targets.join(', ')}): the change is saved and in effect; the old entry is unreachable by key, expires within 60 s, and this process serves no cached auth context for 60 s. Check Redis.`,
  );
  const event: SecurityAuditEvent = {
    type: AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE,
    severity: 'critical',
    process: /^[a-z0-9:_-]{1,32}$/i.test(processLabel) ? processLabel : 'api',
    organisationId: null,
    actorUserId: null,
    detail: { reason: why, targets, count: failed.length },
  };
  try {
    const sink = alertSinkOverride ?? (alertSink ??= createSecurityAuditSink(securityAuditSinkConfig(process.env)));
    const accepted = await sink.emit(event);
    if (accepted !== true) logger.error(`ALERT auth-context cache delete failed: NOT recorded in the external audit sink (sink ${sink.mode}).`);
    return accepted === true;
  } catch (error) {
    logger.error(`ALERT auth-context cache delete failed: NOT recorded in the external audit sink (${(error as Error)?.name ?? 'Error'}).`);
    return false;
  }
}

/**
 * Awaited by every user status / membership / role writer right AFTER its transaction committed. Deletes each target's
 * AUTH_CONTEXT entries. Owner Q2: a failed delete never fails the write (it is saved and in effect); it raises the alert
 * (`raiseAuthContextCacheDeleteAlert`) and comes back in `failed`. With the cache off, or no cache in this process, there is
 * nothing to delete and nothing is awaited. `processLabel` names the emitting process on the alert (default `api`).
 */
export async function clearAuthContextCacheAfterWrite(
  targets: readonly AuthContextCacheTarget[],
  reason: string,
  options: { processLabel?: string } = {},
): Promise<{ ok: boolean; failed: AuthContextCacheTarget[] }> {
  const results = await Promise.all(targets.map((target) => invalidateAuthContextCache(target, reason)));
  const failed = targets.filter((_, i) => !results[i]!.ok);
  if (failed.length === 0) return { ok: true, failed: [] };
  await raiseAuthContextCacheDeleteAlert(failed, reason, options.processLabel);
  return { ok: false, failed };
}
