import { hashKey, type DehydrateOptions, type Query, type QueryClient } from '@tanstack/react-query';
import type { PersistedClient, Persister } from '@tanstack/react-query-persist-client';
import type { SessionStatus } from '../../auth-session';
import type { KeyValueStore } from './indexeddb-store';
import { persistRuleFor } from './persist-allow-list';

/**
 * Owner prompt 2026-12-26 §1: the query cache kept across a page reload, like Twenty keeps its metadata store in
 * IndexedDB (twenty-front ui/utilities/state/jotai/utils/createIndexedDbBackedJotaiStorage.ts:118-125 read/write, :155
 * hydrate before first use, :174 clear; auth/hooks/useAuth.ts:146 clears it on sign-out). Re-implemented on
 * react-query's persister, not copied.
 *
 * - One saved record at a time, keyed `cache:<user>:<organisation>:<app version>`; a pointer names it. Writing a record
 *   for another user, organisation or version first deletes everything else in the store.
 * - Only allow-listed queries are written, and only the fields their rule keeps (persist-allow-list.ts). Mutations are
 *   never written. A record over MAX_RECORD_BYTES is not written and the store is emptied.
 * - A record older than MAX_AGE_MS, or from another app version, is deleted on load instead of restored. Restoring
 *   waits at most RESTORE_TIMEOUT_MS, then the app starts with an empty cache.
 * - Until the server confirms who is signed in, a restored cache is on probation: a different user or organisation, or
 *   a signed-out answer, empties the in-memory cache and the store before anything restored can render for them.
 *   Signing out (any path: the button, "sign out everywhere", a 401, a revoked session) empties the store.
 * - Everything restored is shown at once and asked for again in the background: it is marked stale on restore.
 *
 * The server stays the source of truth and re-checks every permission on every request; this only saves a few
 * screens of layout data from being fetched before the first paint.
 */
export const MAX_RECORD_BYTES = 2 * 1024 * 1024;
export const MAX_AGE_MS = 24 * 60 * 60_000;
export const WRITE_THROTTLE_MS = 1_000;
export const RESTORE_TIMEOUT_MS = 500;
export const POINTER_KEY = 'current';
/** A record saved further in the future than this (a wrong clock, or a planted record) is not restored. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

export interface PersistOwner {
  userId: string;
  organisationId: string;
}

export interface PersistSessionSource {
  getStatus: () => SessionStatus;
  getUserId: () => string | null;
  /** The organisation the server confirmed for the signed-in user in this page load, or null while not known. */
  getConfirmedOrganisationId: () => string | null;
  subscribe: (listener: () => void) => () => void;
}

interface SavedRecord {
  owner: PersistOwner;
  appVersion: string;
  savedAt: number;
  client: PersistedClient;
}

export function recordKey(owner: PersistOwner, appVersion: string): string {
  return `cache:${owner.userId}:${owner.organisationId}:${appVersion}`;
}

function sameOwner(a: PersistOwner | null, b: PersistOwner | null): boolean {
  return !!a && !!b && a.userId === b.userId && a.organisationId === b.organisationId;
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length * 3; // the most a UTF-16 unit can take in UTF-8
}

/**
 * Keeps only allow-listed, successful queries, each projected to its rule's fields; never any mutation. An answer the
 * server gave more than MAX_AGE_MS before `now` is dropped, so re-saving an entry never extends its life.
 *
 * The state is rebuilt from a fixed field list, never copied: a restored answer must never look fetched in this page
 * load. `isFetchedAfterMount` counts both `dataUpdateCount` and `errorUpdateCount`, so both start at 0 (an observer
 * mounted before the restore would otherwise see a saved error count as "fetched" and `freshAnswer()` would hand out a
 * restored permission). The hash is derived from the key here, never read from the record.
 */
export function sanitizeClient(client: PersistedClient, now: number): PersistedClient {
  const queries = [];
  for (const query of client.clientState.queries) {
    if (!Array.isArray(query.queryKey)) continue;
    const rule = persistRuleFor(query.queryKey);
    if (!rule || query.state?.status !== 'success') continue;
    const answeredAt = query.state.dataUpdatedAt;
    if (typeof answeredAt !== 'number' || !Number.isFinite(answeredAt) || now - answeredAt > MAX_AGE_MS) continue;
    const data = rule.project ? rule.project(query.state.data) : query.state.data;
    if (data === undefined) continue;
    queries.push({
      queryKey: query.queryKey,
      queryHash: hashKey(query.queryKey),
      state: {
        data,
        dataUpdatedAt: Math.min(answeredAt, now),
        // 0 marks a restored answer: anything read from the server in this page load counts up from 1.
        dataUpdateCount: 0,
        error: null,
        errorUpdateCount: 0,
        errorUpdatedAt: 0,
        fetchFailureCount: 0,
        fetchFailureReason: null,
        fetchMeta: null,
        isInvalidated: true,
        status: 'success' as const,
        fetchStatus: 'idle' as const,
      },
    });
  }
  return { ...client, clientState: { queries, mutations: [] } };
}

function isSavedRecord(value: unknown): value is SavedRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<SavedRecord>;
  return (
    typeof record.owner?.userId === 'string' &&
    typeof record.owner.organisationId === 'string' &&
    typeof record.appVersion === 'string' &&
    typeof record.savedAt === 'number' &&
    Array.isArray(record.client?.clientState?.queries)
  );
}

export interface PersistedQueryCacheOptions {
  queryClient: QueryClient;
  store: KeyValueStore;
  appVersion: string;
  session: PersistSessionSource;
  now?: () => number;
  throttleMs?: number;
  restoreTimeoutMs?: number;
  /** The "emptied" note (default: localStorage, see `localStorageEmptiedNote`). */
  emptiedNote?: EmptiedNote;
}

export interface PersistedQueryCache {
  persistOptions: {
    persister: Persister;
    maxAge: number;
    buster: string;
    dehydrateOptions: DehydrateOptions;
  };
  /** Pass as PersistQueryClientProvider's onSuccess: marks everything restored stale, so it is asked for again. */
  onRestored: () => void;
  /** Writes a pending save now (tests). */
  flush: () => Promise<void>;
  /** Empties the store and drops any pending save. */
  discard: () => Promise<void>;
  dispose: () => void;
}

export function createPersistedQueryCache(options: PersistedQueryCacheOptions): PersistedQueryCache {
  const { queryClient, store, appVersion, session } = options;
  const now = options.now ?? Date.now;
  const throttleMs = options.throttleMs ?? WRITE_THROTTLE_MS;
  const restoreTimeoutMs = options.restoreTimeoutMs ?? RESTORE_TIMEOUT_MS;
  const emptiedNote = options.emptiedNote ?? localStorageEmptiedNote();

  /** Restored from the store and not yet confirmed by the server for this page load. */
  let probation: PersistOwner | null = null;
  const restoredHashes = new Set<string>();
  /** Bumps on every discard: a save scheduled before it is dropped. */
  let epoch = 0;
  /** A save carries the epoch of this tab and the emptied stamp shared by every tab of this origin. */
  type SaveJob = { client: PersistedClient; owner: PersistOwner; epoch: number; stamp: string | null };
  let pending: SaveJob | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let writing: Promise<void> = Promise.resolve();
  /** The person:organisation of the last confirmed session or write in this page load. */
  let lastOwner: PersistOwner | null = null;

  const confirmedOwner = (): PersistOwner | null => {
    if (session.getStatus() !== 'authenticated') return null;
    const userId = session.getUserId();
    const organisationId = session.getConfirmedOrganisationId();
    return userId && organisationId ? { userId, organisationId } : null;
  };

  const swallow = (promise: Promise<unknown>): Promise<void> => promise.then(() => undefined, () => undefined);

  const discard = (): Promise<void> => {
    epoch += 1;
    pending = null;
    if (timer) clearTimeout(timer);
    timer = null;
    probation = null;
    restoredHashes.clear();
    // A sign-out reloads the page straight after this, and the browser may drop an IndexedDB clear still under way when
    // the page unloads. The note is written synchronously first: until the clear has finished, the next load deletes
    // the record instead of restoring it.
    emptiedNote.set();
    // At once, and again once any write already under way has finished.
    const now = swallow(store.clear());
    const done = epoch;
    writing = Promise.all([writing, now])
      .then(() => swallow(store.clear()))
      .then(() => {
        if (done === epoch) emptiedNote.remove();
      });
    return writing;
  };

  /**
   * Data that is not this person's, or not this organisation's (or nobody is signed in): out of memory and out of the
   * store. Reset, not removed, so a screen still mounted drops it at once and asks again for whoever is signed in now.
   */
  const evict = (): void => {
    void discard();
    void queryClient.resetQueries();
    queryClient.getMutationCache().clear();
  };

  /** Emptied since the save was asked for, in this tab (epoch) or in another (the shared stamp). */
  const stale = (job: SaveJob): boolean => job.epoch !== epoch || emptiedNote.stamp() !== job.stamp;

  const write = async (job: SaveJob): Promise<void> => {
    // The person or the organisation changed since this save was asked for, or the store was emptied: drop it.
    if (stale(job) || !sameOwner(job.owner, confirmedOwner())) return;
    const key = recordKey(job.owner, appVersion);
    const savedAt = now();
    const record: SavedRecord = { owner: job.owner, appVersion, savedAt, client: sanitizeClient(job.client, savedAt) };
    const json = JSON.stringify(record);
    if (byteLength(json) > MAX_RECORD_BYTES) {
      await swallow(store.clear());
      return;
    }
    const current = await store.get(POINTER_KEY).catch(() => undefined);
    if (current !== key) await store.clear(); // another user, organisation or version: delete it first
    if (stale(job)) return;
    await store.set(key, json);
    // Emptied (signed out, another person, another tab signed out) while the record was being written: leave nothing,
    // not even the pointer.
    if (stale(job)) {
      await store.clear();
      return;
    }
    await store.set(POINTER_KEY, key);
    if (stale(job)) {
      await store.clear();
      return;
    }
    lastOwner = job.owner;
  };

  const flush = (): Promise<void> => {
    if (timer) clearTimeout(timer);
    timer = null;
    const job = pending;
    pending = null;
    if (!job) return writing;
    writing = writing.then(() => swallow(write(job)));
    return writing;
  };

  const persister: Persister = {
    persistClient: async (client) => {
      const owner = confirmedOwner();
      if (!owner || probation) return; // nothing is written for an unconfirmed person
      pending = { client, owner, epoch, stamp: emptiedNote.stamp() };
      timer ??= setTimeout(() => void flush(), throttleMs);
    },
    restoreClient: async () => {
      // Past the timeout the app has started empty: a read that finishes late changes nothing (no probation, no
      // restored marks, no deletes), the next load reads the record again.
      let abandoned = false;
      const read = (async (): Promise<PersistedClient | undefined> => {
        if (emptiedNote.present()) {
          // The last page asked for the store to be emptied and may not have finished: finish it, restore nothing.
          await discard();
          return undefined;
        }
        const key = await store.get(POINTER_KEY);
        if (abandoned || typeof key !== 'string') return undefined;
        const raw = await store.get(key);
        if (abandoned) return undefined;
        let record: unknown;
        try {
          record = typeof raw === 'string' ? JSON.parse(raw) : undefined;
        } catch {
          record = undefined;
        }
        if (abandoned) return undefined;
        if (!isSavedRecord(record) || record.appVersion !== appVersion || now() - record.savedAt > MAX_AGE_MS || record.savedAt > now() + MAX_CLOCK_SKEW_MS || key !== recordKey(record.owner, appVersion)) {
          await discard();
          return undefined;
        }
        // Already answered by the server before the store did: restore only for the same person and organisation.
        const status = session.getStatus();
        if (status === 'unauthenticated') {
          await discard();
          return undefined;
        }
        const confirmed = confirmedOwner();
        if (confirmed && !sameOwner(confirmed, record.owner)) {
          await discard();
          return undefined;
        }
        const userId = session.getUserId();
        if (status === 'authenticated' && userId && userId !== record.owner.userId) {
          await discard();
          return undefined;
        }
        const client = sanitizeClient(record.client, now()); // an allow-list that has since shrunk still applies
        probation = confirmed ? null : record.owner;
        for (const query of client.clientState.queries) restoredHashes.add(query.queryHash);
        return { ...client, timestamp: record.savedAt, buster: appVersion };
      })().catch(() => undefined);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => {
          abandoned = true;
          resolve(undefined);
        }, restoreTimeoutMs);
      });
      const result = await Promise.race([read, late]);
      clearTimeout(timeout);
      if (abandoned) return undefined;
      return result;
    },
    removeClient: () => discard(),
  };

  const onRestored = (): void => {
    if (restoredHashes.size === 0) return;
    const hashes = new Set(restoredHashes);
    void queryClient.invalidateQueries({ predicate: (query: Query) => hashes.has(query.queryHash), refetchType: 'none' });
  };

  const check = (): void => {
    const status = session.getStatus();
    if (status === 'unauthenticated') {
      // Signed out on any path. Restored data never confirmed for anyone leaves memory too (the explicit sign-out and
      // the identity binding clear the memory cache themselves once an identity was seen in this page load).
      if (probation) evict();
      else void discard();
      lastOwner = null;
      return;
    }
    if (status !== 'authenticated') return; // 'loading' / 'unavailable': keep what was restored, render nothing yet
    const userId = session.getUserId();
    if (probation && userId && userId !== probation.userId) {
      evict();
      return;
    }
    const owner = confirmedOwner();
    if (!owner) return;
    if (probation) {
      if (!sameOwner(owner, probation)) {
        evict();
        return;
      }
      probation = null;
    }
    if (lastOwner && !sameOwner(owner, lastOwner)) {
      // Organisation switch inside one page load: delete the previous person:organisation record now, and drop the
      // previous organisation's answers from memory so they are never written under the new key.
      lastOwner = owner;
      evict();
      return;
    }
    lastOwner = owner;
  };

  // The server's /auth/me answer lands just after the session event; check again once that turn has finished.
  const unsubscribeSession = session.subscribe(() => {
    check();
    queueMicrotask(check);
  });
  const unsubscribeQueries = queryClient.getQueryCache().subscribe((event) => {
    // Not inside the cache's own notification: a clear there would run in the middle of another update.
    if (event.type === 'updated' && event.query.queryKey[0] === 'me' && event.query.queryKey.length === 1) queueMicrotask(check);
  });

  return {
    persistOptions: {
      persister,
      maxAge: MAX_AGE_MS,
      buster: appVersion,
      dehydrateOptions: {
        shouldDehydrateQuery: (query) => query.state.status === 'success' && persistRuleFor(query.queryKey) !== undefined,
        shouldDehydrateMutation: () => false,
      },
    },
    onRestored,
    flush,
    discard,
    dispose: () => {
      unsubscribeSession();
      unsubscribeQueries();
      if (timer) clearTimeout(timer);
    },
  };
}

/** A synchronous "the store was emptied" note that survives a page unload (sign-out reloads the page at once). */
export interface EmptiedNote {
  /** Marks the store as being emptied, and gives it a new stamp (seen by every tab of this origin). */
  set(): void;
  present(): boolean;
  remove(): void;
  /** Changes on every `set()`, in any tab: a save asked for under an older stamp is dropped. */
  stamp(): string | null;
}

export const EMPTIED_NOTE_KEY = 'crewflow-query-cache-emptied';
export const EMPTIED_STAMP_KEY = 'crewflow-query-cache-emptied-at';

export function localStorageEmptiedNote(): EmptiedNote {
  const storage = (): Storage | null => {
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  };
  return {
    set: () => {
      try {
        storage()?.setItem(EMPTIED_NOTE_KEY, '1');
        storage()?.setItem(EMPTIED_STAMP_KEY, `${Date.now()}-${Math.random().toString(36).slice(2)}`);
      } catch {
        // Storage blocked: the next load's server check still empties the store.
      }
    },
    present: () => {
      try {
        return storage()?.getItem(EMPTIED_NOTE_KEY) === '1';
      } catch {
        return false;
      }
    },
    remove: () => {
      try {
        storage()?.removeItem(EMPTIED_NOTE_KEY);
      } catch {
        // as above
      }
    },
    stamp: () => {
      try {
        return storage()?.getItem(EMPTIED_STAMP_KEY) ?? null;
      } catch {
        return null;
      }
    },
  };
}

/**
 * The app version: the built entry script's file name carries Vite's content hash, so every release is a new version
 * and its first load deletes the previous release's record. 'dev' when not running a build.
 */
export function readAppVersion(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): string {
  const src = doc?.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute('src');
  const name = src?.split('/').pop();
  return name ? name : 'dev';
}
