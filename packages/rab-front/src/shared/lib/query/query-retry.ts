import { unavailableRetryAfterMs } from '../polling';

/**
 * The app's default `retry` for queries (App.tsx): one quick retry for a genuinely transient failure, none when asking
 * again at once cannot help or was asked not to.
 * - A 4xx is deterministic (a real 404 for an account with no workspace yet, a refusal, a 429 with its own wait): never
 *   retried; a retry is a duplicate request that only delays the answer the first response already gave.
 * - `fetchAllPages`' page cap (`ListTooLargeError`, shared/table-toolbar/pagination.ts) is permanent too; a retry
 *   re-walks 200 pages.
 * - A 503 with a readable `Retry-After` (Redis briefly down, a deploy draining): the server said when to come back, so
 *   there is no quick retry about 1 s later. The next attempt is the poll's, which waits at least that long
 *   (`polling.ts`). A 503 without the header keeps the single retry.
 */
export function appQueryRetry(failureCount: number, error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) return false;
  if ((error as Error | undefined)?.name === 'ListTooLargeError') return false;
  if (unavailableRetryAfterMs(error) != null) return false;
  return failureCount < 1;
}
