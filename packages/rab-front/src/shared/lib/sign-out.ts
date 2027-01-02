import type { QueryClient } from '@tanstack/react-query';

import { api, broadcastLogout, withAuthLock } from '../api';
import { markUnauthenticated } from './auth-session';
import { rememberUnconfirmedSignOut } from './sign-out-notice';

/**
 * Owner WB2 (OWNER-ANSWERS-AUDIT-2026-12-19): sign-out does a full page reload and clears sessionStorage, as Twenty does.
 * Nothing of the signed-out person survives in this tab: no JavaScript state (the query cache, component state, module
 * stores) and no per-tab storage (welcome flags, the re-authentication note, the chunk-reload marker). The server side
 * is unchanged: `POST /auth/logout` revokes the session and the refresh family and clears the cookies, and its answer
 * carries `Clear-Site-Data: "cache", "storage"` (WB3, owner H113 b), which the browser applies before the reload: it also
 * empties localStorage and IndexedDB for this origin, so the saved query cache goes even if this page never clears it.
 */

/** The full-page navigation, behind an object so specs can observe it (jsdom cannot navigate). */
export const pageNavigation = {
  assign: (url: string): void => window.location.assign(url),
  replace: (url: string): void => window.location.replace(url),
};

export function clearTabSessionStorage(): void {
  try {
    window.sessionStorage.clear();
  } catch {
    // Storage unavailable (a locked-down browser context): nothing was kept there either.
  }
}

export interface SignOutOptions {
  /** Cleared before the reload, so nothing of the old identity renders while the next page loads. */
  queryClient?: QueryClient;
  /** Replace the current history entry (an automatic sign-out the person should not come back to with Back). */
  replace?: boolean;
  /** Keep a "the server could not confirm it" warning for the next page when the revoke call failed. */
  warnIfUnconfirmed?: boolean;
  /** Where the full page load goes (default `/login`). */
  to?: string;
  /** The navigation itself (default `pageNavigation`); the workspace-host gate passes its own location. */
  navigate?: (url: string) => void;
}

/** Signs this browser out: server revoke (best-effort), cross-tab notice, local state cleared, full page load. */
export async function signOut(opts: SignOutOptions = {}): Promise<{ revoked: boolean }> {
  let revoked = true;
  try {
    // Serialized with login/refresh across every tab sharing this browser profile (api.ts withAuthLock).
    await withAuthLock(() => api.post('/auth/logout'));
  } catch {
    // Best-effort: the local session is cleared either way, and the person is told (warnIfUnconfirmed).
    revoked = false;
  }
  markUnauthenticated();
  broadcastLogout();
  opts.queryClient?.clear();
  clearTabSessionStorage();
  if (!revoked && opts.warnIfUnconfirmed) rememberUnconfirmedSignOut();
  const navigate = opts.navigate ?? (opts.replace ? pageNavigation.replace : pageNavigation.assign);
  navigate(opts.to ?? '/login');
  return { revoked };
}
