import { createHash } from 'node:crypto';

import { Logger, ServiceUnavailableException } from '@nestjs/common';

import { trackPendingCacheDelete } from '../../session-snapshot-cache/pending-cache-deletes';

/**
 * L2 (owner 1 Jan 15:50): "every path that changes a user's status (suspend, reinstate, delete, erase), membership or role
 * deletes that user's AUTH_CONTEXT cache entry in the same flow, awaited, surfacing a failure like H153." Twenty does this
 * with `coreEntityCacheService.invalidate(...)` after each write in user.service.ts / user-workspace.service.ts /
 * workspace.service.ts (core-entity-cache.service.ts `invalidate`); this is the same idea, re-implemented.
 *
 * Two ways in, both after the commit (never before: a rollback must leave the cache as it was):
 *   - `assertAuthContextCacheInvalidated(targets, reason)`: AWAITED by every status / membership / role writer right after
 *     its transaction returns (the writer census, auth-context-cache-writers.spec.ts, fails if one is missing). A delete
 *     that failed throws `AuthContextCacheNotClearedException` (503 AUTH_CONTEXT_CACHE_NOT_CLEARED): the change IS saved
 *     and already in effect (the user's status / roles / membership version are in the cache key, read from PostgreSQL in
 *     the request's own snapshot, so the old entry is unreachable); only an old copy is left, gone within 60 s. Logged at
 *     warn with the target kind and a hashed id. Nothing is hidden or retried silently.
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

export const AUTH_CONTEXT_CACHE_NOT_CLEARED = 'AUTH_CONTEXT_CACHE_NOT_CLEARED';

/**
 * Security review of #643 (L): repeating the change is a no-op or a 409 and never re-runs the delete, so the text says what
 * is true. The 503 status itself stays until the owner decides it (question 2).
 */
export const AUTH_CONTEXT_CACHE_NOT_CLEARED_MESSAGE =
  'The change is saved and already in effect. The server could not clear an old cached copy; it expires within 60 seconds. No action is needed.';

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

/**
 * Awaited by every user status / membership / role writer right AFTER its transaction committed. Deletes each target's
 * AUTH_CONTEXT entries and throws `AuthContextCacheNotClearedException` (503) if any delete failed. With the cache off, or
 * no cache in this process, there is nothing to delete and nothing is awaited.
 */
export async function assertAuthContextCacheInvalidated(targets: readonly AuthContextCacheTarget[], reason: string): Promise<void> {
  const results = await Promise.all(targets.map((target) => invalidateAuthContextCache(target, reason)));
  const failed = targets.filter((_, i) => !results[i]!.ok);
  if (failed.length === 0) return;
  logger.warn(
    `auth context cache not cleared after ${safeReason(reason)} (${failed.map(describeAuthContextCacheTarget).join(', ')}); the change is in effect, the old copy is unreachable by key and expires within 60 s`,
  );
  throw new AuthContextCacheNotClearedException();
}
