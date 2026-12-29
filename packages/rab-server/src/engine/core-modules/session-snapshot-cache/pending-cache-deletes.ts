import { getRequestContext, type RequestContextValue } from '../../observability/request-context';
import { tripCacheDeleteBreaker } from './cache-delete-breaker';

/**
 * Recruit prompt §7 / SESSIONS-LIKE-TWENTY Y3 (owner H47): "the revoking request waits for its delete".
 *
 * Every session-cache delete that runs after a commit registers its promise here. It is tracked twice:
 *   - against the HTTP request it runs in (the AsyncLocalStorage request context, so the after-commit task started inside
 *     the request's own commit is found by `AwaitCacheDeletesInterceptor` before the response is written);
 *   - process-wide, so a CLI command or a shutting-down process can wait for every delete still in flight before its Redis
 *     client closes (`awaitAllPendingCacheDeletes`, called by AuthCacheRedisClientProvider.onModuleDestroy).
 *
 * Waiting is bounded. A delete still pending at the end of its budget is not cancelled (it may still land), but it trips the
 * breaker: this process then serves no session-snapshot hits until every entry from before the delete has expired.
 * Never throws; a rejected delete promise is swallowed here (the cache service logs its own failures).
 */
export const REQUEST_DELETE_BUDGET_MS = 500;
export const SHUTDOWN_DELETE_BUDGET_MS = 2_000;

const byRequest = new WeakMap<RequestContextValue, Set<Promise<unknown>>>();
const inFlight = new Set<Promise<unknown>>();

/**
 * Owner H153: requests in which a session-cache delete FAILED (a rejected delete, one whose result `isFailure` reports, or
 * one that could not be scheduled). Sign-out reads it (`requestCacheDeletesOutcome`) so the failure is shown, not hidden.
 */
const failedByRequest = new WeakSet<RequestContextValue>();

/**
 * Review-552-H153 L-2: how many session-cache deletes the request started or tried to start (tracked, or marked failed).
 * A sign-out that revoked a session must show at least one: none means the delete never reached this request's tracking
 * (a lost async context, a path that defers elsewhere), and "no evidence" is never read as success.
 */
const attemptsByRequest = new WeakMap<RequestContextValue, number>();

function countAttempt(context: RequestContextValue): void {
  attemptsByRequest.set(context, (attemptsByRequest.get(context) ?? 0) + 1);
}

/** Marks the CURRENT request as having a session-cache delete that failed. No request context: nothing to mark. */
export function markRequestCacheDeleteFailed(): void {
  const context = getRequestContext();
  if (!context) return;
  failedByRequest.add(context);
  countAttempt(context);
}

/**
 * Registers a delete that has already started. Returns the same promise. `isFailure` (optional) tells a delete that
 * resolved but did not complete (UserSessionCacheService.invalidate answers `{ ok: false }`) from one that did.
 */
export function trackPendingCacheDelete<T>(promise: Promise<T>, isFailure?: (value: T) => boolean): Promise<T> {
  const context = getRequestContext();
  const settled = promise.then(
    (value) => {
      if (context && isFailure?.(value)) failedByRequest.add(context);
    },
    () => {
      if (context) failedByRequest.add(context);
    },
  );
  inFlight.add(settled);
  void settled.then(() => inFlight.delete(settled));
  if (context) {
    countAttempt(context);
    let set = byRequest.get(context);
    if (!set) {
      set = new Set();
      byRequest.set(context, set);
    }
    const own = set;
    own.add(settled);
    void settled.then(() => own.delete(settled));
  }
  return promise;
}

async function waitFor(promises: readonly Promise<unknown>[], budgetMs: number): Promise<boolean> {
  if (promises.length === 0) return true;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), budgetMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([Promise.all(promises).then(() => true as const), timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Waits (≤ `budgetMs`) for every delete registered in the CURRENT request context, including ones registered while
 * waiting. False (and the breaker tripped) when the budget ran out. With no request context: nothing to wait for.
 */
export async function awaitRequestCacheDeletes(budgetMs: number = REQUEST_DELETE_BUDGET_MS): Promise<boolean> {
  const context = getRequestContext();
  const set = context ? byRequest.get(context) : undefined;
  if (!set || set.size === 0) return true;
  const deadline = Date.now() + budgetMs;
  while (set.size > 0) {
    const left = deadline - Date.now();
    if (left <= 0 || !(await waitFor([...set], left))) {
      tripCacheDeleteBreaker('delete_wait_timeout');
      return false;
    }
  }
  return true;
}

/**
 * Owner H153 ("sign-out revokes the session in the database first, then deletes the cache key; if that delete fails, the
 * error is shown, not hidden"): waits like `awaitRequestCacheDeletes`, then says how the CURRENT request's deletes ended.
 * 'timeout' = still pending at the end of the budget (the breaker is tripped); 'failed' = at least one failed, or fewer than
 * `expectAtLeast` deletes were started in this request (review L-2: missing evidence is never success).
 */
export async function requestCacheDeletesOutcome(
  budgetMs: number = REQUEST_DELETE_BUDGET_MS,
  options: { expectAtLeast?: number } = {},
): Promise<'ok' | 'failed' | 'timeout'> {
  if (!(await awaitRequestCacheDeletes(budgetMs))) return 'timeout';
  const context = getRequestContext();
  const expected = options.expectAtLeast ?? 0;
  // L-2: a caller that knows it revoked something expects evidence; none (or no request context to hold it) fails closed.
  if (expected > 0 && (!context || (attemptsByRequest.get(context) ?? 0) < expected)) return 'failed';
  return context && failedByRequest.has(context) ? 'failed' : 'ok';
}

/** Waits (≤ `budgetMs`) for every delete in flight in this process. False (and the breaker tripped) on timeout. */
export async function awaitAllPendingCacheDeletes(budgetMs: number = SHUTDOWN_DELETE_BUDGET_MS): Promise<boolean> {
  if (inFlight.size === 0) return true;
  const done = await waitFor([...inFlight], budgetMs);
  if (!done) tripCacheDeleteBreaker('delete_wait_timeout_shutdown');
  return done;
}

/** Diagnostics / tests. */
export function pendingCacheDeleteCount(): number {
  return inFlight.size;
}
