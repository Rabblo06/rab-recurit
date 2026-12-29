import { focusManager, onlineManager, timeoutManager, type QueryClient } from '@tanstack/react-query';

import { endAutomaticFetch, isAutomaticRequest, runAutomatic, trackAutomaticFetch } from './user-activity';

/**
 * Owner I1 for the query layer: every fetch TanStack Query starts on its own is an automatic request
 * (`user-activity.ts`, rules 1 and 2), whatever the input timing:
 *  - an interval tick (`refetchInterval`, the shared polling policy in `polling.ts` and the raw intervals): TanStack's
 *    only `setInterval` is the refetch interval, so the timer provider runs every tick inside `runAutomatic`;
 *  - the catch-up when the tab becomes visible again (`refetchOnWindowFocus`) and when the browser is back online
 *    (`refetchOnReconnect`): the focus and online listeners run inside `runAutomatic`;
 *  - every later request of such a fetch (the next page of an infinite list, a retry after a failure): the query cache
 *    keeps the fetch in the automatic set until it settles, unless real input happens first.
 * A fetch started by the person (a screen opening, a filter, the refresh after their own action, a Retry button) is
 * started outside any automatic window and stays unmarked.
 *
 * Realtime-driven and timer-driven invalidations outside TanStack wrap their own call in `runAutomatic`
 * (RealtimeProvider, UpNext, AiApprovalCard).
 */
let globalsInstalled = false;

function installGlobals(): void {
  if (globalsInstalled) return;
  globalsInstalled = true;
  timeoutManager.setTimeoutProvider({
    setTimeout: (callback, delay) => setTimeout(callback, delay),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    setInterval: (callback, delay) => setInterval(() => runAutomatic(callback), delay),
    clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
  });
  // Same events as TanStack's own defaults (query-core focusManager / onlineManager), run as automatic triggers.
  focusManager.setEventListener((onFocus) => {
    if (typeof window === 'undefined' || !window.addEventListener) return undefined;
    const listener = () => runAutomatic(() => onFocus());
    window.addEventListener('visibilitychange', listener, false);
    return () => window.removeEventListener('visibilitychange', listener);
  });
  onlineManager.setEventListener((setOnline) => {
    if (typeof window === 'undefined' || !window.addEventListener) return undefined;
    const online = () => runAutomatic(() => setOnline(true));
    const offline = () => setOnline(false);
    window.addEventListener('online', online, false);
    window.addEventListener('offline', offline, false);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
    };
  });
}

/**
 * Installs the I1 marking for `client` (call once, before it is provided). The timer provider and the focus/online
 * listeners are process-wide and installed once; the fetch tracking is per client. Returns the unsubscribe function.
 */
export function installAutomaticQueryMarking(client: QueryClient): () => void {
  installGlobals();
  return client.getQueryCache().subscribe((event) => {
    if (event.type === 'removed') {
      endAutomaticFetch(event.query);
      return;
    }
    if (event.type !== 'updated') return;
    const action = event.action.type;
    // `fetch` is dispatched synchronously when the fetch starts, so it is still inside the trigger's window.
    if (action === 'fetch') {
      if (isAutomaticRequest()) trackAutomaticFetch(event.query);
      else endAutomaticFetch(event.query);
    } else if (action === 'success' || action === 'error') {
      endAutomaticFetch(event.query);
    }
  });
}
