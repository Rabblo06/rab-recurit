import {
  QueryClient,
  type DefaultError,
  type DefaultedQueryObserverOptions,
  type EnsureQueryDataOptions,
  type FetchInfiniteQueryOptions,
  type FetchQueryOptions,
  type QueryClientConfig,
  type QueryKey,
  type QueryObserverOptions,
} from '@tanstack/react-query';

import { applyCachePolicy, isNeverCacheFirst } from './cache-policy';

/**
 * The app's QueryClient with the §4 cache policy (`cache-policy.ts`) applied to every query it builds or observes.
 *
 * TanStack resolves the options of every query, observer, fetch and prefetch through `defaultQueryOptions`, so applying
 * the policy there is the one place that covers them all: a never-cache-first query (session and permission checks,
 * money, attendance) gets `staleTime: 0` and `refetchOnMount: 'always'` even when its call site passes a longer
 * `staleTime`. Global `staleTime` / `refetchOnWindowFocus` defaults are deliberately not set: an unset value is how the
 * policy knows the call site chose nothing, and fills in the class default.
 */
export class CachePolicyQueryClient extends QueryClient {
  override defaultQueryOptions<
    TQueryFnData = unknown,
    TError = DefaultError,
    TData = TQueryFnData,
    TQueryData = TQueryFnData,
    TQueryKey extends QueryKey = QueryKey,
    TPageParam = never,
  >(
    options:
      | QueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey, TPageParam>
      | DefaultedQueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey>,
  ): DefaultedQueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey> {
    return applyCachePolicy(super.defaultQueryOptions(options));
  }

  /**
   * A prefetch (nav hover) of a never-cache-first query is skipped: the screen asks the server again when it opens, and
   * money and attendance answers are dropped as soon as nothing shows them, so the prefetched answer would only ever be
   * a second request.
   */
  override prefetchQuery<TQueryFnData = unknown, TError = DefaultError, TData = TQueryFnData, TQueryKey extends QueryKey = QueryKey>(
    options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  ): Promise<void> {
    if (isNeverCacheFirst(options.queryKey)) return Promise.resolve();
    return super.prefetchQuery(options);
  }

  /** The same for an infinite list's prefetch. */
  override prefetchInfiniteQuery<TQueryFnData, TError = DefaultError, TData = TQueryFnData, TQueryKey extends QueryKey = QueryKey, TPageParam = unknown>(
    options: FetchInfiniteQueryOptions<TQueryFnData, TError, TData, TQueryKey, TPageParam>,
  ): Promise<void> {
    if (isNeverCacheFirst(options.queryKey)) return Promise.resolve();
    return super.prefetchInfiniteQuery(options);
  }

  /**
   * `ensureQueryData` returns a cached answer without asking whether it is stale. For a never-cache-first query it asks
   * the server instead (`fetchQuery`, which the policy's `staleTime: 0` always sends).
   */
  override ensureQueryData<TQueryFnData, TError = DefaultError, TData = TQueryFnData, TQueryKey extends QueryKey = QueryKey>(
    options: EnsureQueryDataOptions<TQueryFnData, TError, TData, TQueryKey>,
  ): Promise<TData> {
    if (isNeverCacheFirst(options.queryKey)) return this.fetchQuery(options);
    return super.ensureQueryData(options);
  }
}

/** The app's defaults on top of the policy (retry and the mutation cache stay the caller's). */
export function createAppQueryClient(config: QueryClientConfig = {}): CachePolicyQueryClient {
  const queries = { ...config.defaultOptions?.queries };
  // The policy decides these per data class; a global value would hide what the call site chose.
  delete queries.staleTime;
  delete queries.refetchOnWindowFocus;
  delete queries.refetchOnMount;
  delete queries.gcTime;
  return new CachePolicyQueryClient({ ...config, defaultOptions: { ...config.defaultOptions, queries } });
}
