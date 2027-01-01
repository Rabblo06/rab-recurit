import { ServiceUnavailableException } from '@nestjs/common';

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
 *     that failed throws `AuthContextCacheNotClearedException` (503 AUTH_CONTEXT_CACHE_NOT_CLEARED): the change IS saved,
 *     the caller is told the old access may linger and to repeat the change. Nothing is hidden or retried silently.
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

/** Owner question 2 (built as recommended; changeable before merge): the same shape as the H153 sign-out message. */
export const AUTH_CONTEXT_CACHE_NOT_CLEARED_MESSAGE =
  'The change is saved, but the server could not clear the old access from its cache. Repeat the change to make sure it applies at once.';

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
  if (results.some((result) => !result.ok)) throw new AuthContextCacheNotClearedException();
}
