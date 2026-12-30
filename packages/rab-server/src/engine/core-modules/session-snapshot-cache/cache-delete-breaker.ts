/**
 * Recruit prompt §7 / SESSIONS-LIKE-TWENTY Y3 (owner H47): the per-process breaker for session-cache deletes.
 *
 * A session-cache delete that fails, times out, is skipped or can't be scheduled means an entry this process (or another)
 * wrote may still be in Redis after the change that should have removed it. From that moment this process serves NO
 * session-snapshot cache hit for `CACHE_DELETE_BREAKER_MS` (every request takes the full PostgreSQL path). Every entry
 * that existed before the failure has expired by then: entries live at most 60 s (USER_SESSION_CACHE_MAX_TTL_SECONDS).
 *
 * Process-wide on purpose (like user-session-cache-invalidation.ts): the failing delete may run in a plain after-commit
 * task with no Nest context. Never throws. The reason is a code label, never a key, an id or a Redis message.
 */
export const CACHE_DELETE_BREAKER_MS = 60_000;

let openUntil = 0;
let lastReason: string | null = null;

/** Opens (or extends) the breaker for CACHE_DELETE_BREAKER_MS from `now`. */
export function tripCacheDeleteBreaker(reason: string, now: number = Date.now()): void {
  openUntil = Math.max(openUntil, now + CACHE_DELETE_BREAKER_MS);
  lastReason = /^[a-z0-9_:-]{1,64}$/i.test(reason) ? reason : 'unlabelled';
}

/** True while session-snapshot cache hits must not be served by this process. */
export function cacheDeleteBreakerOpen(now: number = Date.now()): boolean {
  return now < openUntil;
}

/** Diagnostics only (no key, no id). */
export function cacheDeleteBreakerState(now: number = Date.now()): { open: boolean; remainingMs: number; reason: string | null } {
  return { open: cacheDeleteBreakerOpen(now), remainingMs: Math.max(0, openUntil - now), reason: lastReason };
}

/** Test seam only. */
export function resetCacheDeleteBreakerForTests(): void {
  openUntil = 0;
  lastReason = null;
}
