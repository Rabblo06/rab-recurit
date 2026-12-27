import type { UseQueryResult } from '@tanstack/react-query';

/**
 * Owner prompt 2026-12-26 §4.4 (review F2): a decision that allows an action (enable a button, offer a role, show an
 * AI entry point) is made only on an answer the server gave after this screen opened, never on a cached one shown while
 * the server is asked again. Until then — and after a failed re-check — this is `undefined`, so the action stays off.
 *
 * Display that allows nothing (a navigation link whose page re-checks on open) may keep using the cached answer.
 */
export function freshAnswer<TData>(result: Pick<UseQueryResult<TData>, 'data' | 'isFetchedAfterMount' | 'isError'>): TData | undefined {
  return result.isFetchedAfterMount && !result.isError ? result.data : undefined;
}
