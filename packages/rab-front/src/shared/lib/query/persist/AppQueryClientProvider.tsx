import type { ReactNode } from 'react';
import { QueryClientProvider, useIsRestoring, type QueryClient } from '@tanstack/react-query';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { getLastMeSnapshot } from '../../../api';
import { getSessionStatus, getUserId, subscribeToSession } from '../../auth-session';
import { openIndexedDbStore, type KeyValueStore } from './indexeddb-store';
import { createPersistedQueryCache, readAppVersion, type PersistedQueryCache, type PersistSessionSource } from './persisted-query-cache';

/**
 * Owner prompt 2026-12-26 §1 wiring: the app's query cache, kept across a reload when IndexedDB works, memory only
 * when it does not (private browsing, blocked storage) — like Twenty's isIndexedDbAvailable check
 * (twenty-front ui/utilities/state/jotai/utils/isIndexedDbAvailable.ts:1-7).
 */
export function liveSessionSource(queryClient: QueryClient, clock: () => number = Date.now): PersistSessionSource {
  // When this tab first saw each /auth/me answer the api layer keeps (it carries no time of its own). The session event
  // that follows every such answer re-reads it, so an answer newer than the ['me'] query (an organisation switch whose
  // ['me'] refetch has not landed yet) wins.
  let seenSnapshot: unknown = null;
  let seenAt = 0;
  const latestSnapshot = () => {
    const snapshot = getLastMeSnapshot();
    if (snapshot !== seenSnapshot) {
      seenSnapshot = snapshot;
      seenAt = clock();
    }
    return snapshot;
  };
  return {
    getStatus: getSessionStatus,
    getUserId,
    getConfirmedOrganisationId: () => {
      const userId = getUserId();
      if (!userId) return null;
      const snapshot = latestSnapshot();
      const fromSnapshot = snapshot && snapshot.id === userId && typeof snapshot.organisationId === 'string' ? snapshot.organisationId : null;
      // A /auth/me answer read in this page load (a restored one has dataUpdateCount 0), unless the api layer's own
      // answer is newer.
      const query = queryClient.getQueryCache().find({ queryKey: ['me'], exact: true });
      const data = query?.state.data as { id?: unknown; organisationId?: unknown } | undefined;
      if (query && query.state.dataUpdateCount > 0 && data?.id === userId && typeof data.organisationId === 'string') {
        if (fromSnapshot && seenAt > query.state.dataUpdatedAt) return fromSnapshot;
        return data.organisationId;
      }
      return fromSnapshot;
    },
    subscribe: (listener) =>
      subscribeToSession(() => {
        latestSnapshot();
        listener();
        // The api layer stores its answer just after the session event: note it on the next turn too.
        queueMicrotask(() => void latestSnapshot());
      }),
  };
}

/** The persisted cache for `queryClient`, or null (memory only) when there is no usable IndexedDB. */
export function setUpPersistedQueryCache(queryClient: QueryClient, store: KeyValueStore | null = openIndexedDbStore()): PersistedQueryCache | null {
  if (!store) return null;
  return createPersistedQueryCache({ queryClient, store, appVersion: readAppVersion(), session: liveSessionSource(queryClient) });
}

/**
 * Renders the app once the restore has finished (at most RESTORE_TIMEOUT_MS; an IndexedDB read is usually a few ms),
 * like Twenty hydrates its store before the first render (twenty-front index.tsx:32). While restoring, react-query
 * holds every fetch, so a gate that waits on `isLoading` would see "not loading, no data", render its children, then
 * unmount them when the real fetch starts: the session bootstrap ran twice on every signed-out load (CI web-live, #527).
 */
function AfterRestore({ children }: { children: ReactNode }) {
  return useIsRestoring() ? null : <>{children}</>;
}

export function AppQueryClientProvider({ client, persisted, children }: { client: QueryClient; persisted: PersistedQueryCache | null; children: ReactNode }) {
  // Memory only (no IndexedDB): nothing to restore, render at once.
  if (!persisted) return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return (
    <PersistQueryClientProvider client={client} persistOptions={persisted.persistOptions} onSuccess={persisted.onRestored} onError={persisted.onRestored}>
      <AfterRestore>{children}</AfterRestore>
    </PersistQueryClientProvider>
  );
}
