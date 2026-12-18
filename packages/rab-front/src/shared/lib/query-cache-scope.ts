import type { QueryClient } from '@tanstack/react-query';
import { getUserId, subscribeToSession } from './auth-session';

/**
 * Step 9 — the web query cache belongs to exactly one signed-in identity in one workspace.
 *
 * - Workspace: the workspace is the host (`<label>.<apex>`), and moving to another workspace is always a full page load
 *   on another origin. The `QueryClient` lives in memory only (nothing is persisted to storage), so every workspace
 *   starts with an empty cache and no cached row can cross from one workspace to another.
 * - Identity: inside one page load the signed-in user can change without a navigation (a background refresh that finds
 *   another account on the shared cookie, an expired session, a sign-out). Every such change empties the whole cache
 *   (queries and mutations) synchronously, before React renders again: in-flight reads are cancelled and dropped, so a
 *   response fetched for the previous user can never be shown to the next one, and a screen still mounted re-reads
 *   under the new identity. The explicit sign-out and sign-in paths already call `qc.clear()` themselves; this binding
 *   is the one place that also covers the paths that do not.
 * - The first identity of a page load (signed out → signed in) keeps the cache: what was read before it is public
 *   (the workspace host, the sign-in configuration) or was just seeded for this same user (`['me']`). Once any identity
 *   has been seen in this page load, every later change clears, including signed out → signed in again (a read sent
 *   while signed out could have gone out on another person's cookie).
 *
 * The cache is never an access control: the server still authorises every request. This only stops one person's
 * cached data being rendered for another person in the same tab.
 */
export interface QueryCacheSessionSource {
  getUserId: () => string | null;
  subscribe: (listener: () => void) => () => void;
}

const liveSession: QueryCacheSessionSource = { getUserId, subscribe: subscribeToSession };

/** Binds `qc` to the session: returns the unsubscribe function. */
export function bindQueryCacheToSession(qc: QueryClient, session: QueryCacheSessionSource = liveSession): () => void {
  let owner = session.getUserId();
  let hadIdentity = owner !== null;
  return session.subscribe(() => {
    const next = session.getUserId();
    if (next === owner) return;
    owner = next;
    if (hadIdentity) qc.clear();
    if (next !== null) hadIdentity = true;
  });
}
