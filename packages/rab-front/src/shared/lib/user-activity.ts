/**
 * CF-20 + owner I1 (OWNER-ANSWERS-AUDIT-2026-12-19): tells "a person is using this tab" apart from automatic traffic, so
 * a tab left open cannot keep a session alive. Automatic requests carry `X-Crewflow-Background: 1`; the server validates
 * them fully but does not extend the idle window for them.
 *
 * A request is marked when any of these holds:
 *  1. it is sent while an automatic trigger runs (`runAutomatic`): a poll tick, a tab-visible or back-online catch-up, a
 *     realtime-driven refresh, a timer-driven re-read. The window covers the trigger's task and its microtasks, and
 *     closes at the next task or at the next real input, whichever comes first;
 *  2. it is sent while a query fetch that started inside such a window is still running, with no real input since
 *     (`trackAutomaticFetch`): the fetch's later requests (the next page, a retry) belong to the same automatic refresh;
 *  3. the call site marks it itself (`backgroundHeaders(true)`: the visibility `/auth/me` re-check, a boot retry, the
 *     identity re-check behind a marked request's 401, the realtime and AI stream reconnects);
 *  4. the CF-20 safety net, unchanged: no real input for BACKGROUND_AFTER_MS.
 *
 * Whatever the input timing, an automatic request is marked (I1): a poll sent one second after a click is still marked.
 * The person's own navigation and actions stay unmarked: they follow real input, and real input closes every automatic
 * window at once.
 *
 * The marker can only shorten this tab's own session, never lengthen it, so it grants nothing if forged.
 */
export const BACKGROUND_REQUEST_HEADER = 'X-Crewflow-Background';
export const BACKGROUND_AFTER_MS = 60_000;

let lastActivityAt = Date.now();
let installed = false;

/** Rule 1: an automatic trigger is running in this task. */
let automaticTask = false;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
/** Rule 2: automatic fetches still running that started after the last real input. */
const automaticFetches = new Set<object>();

export function noteUserActivity(at = Date.now()): void {
  lastActivityAt = at;
  // Real input: whatever is sent next is the person's own, not an automatic follow-up.
  automaticTask = false;
  automaticFetches.clear();
}

/** Installs the input listeners once (idempotent). Passive and capture-phase, so no component can swallow them. */
export function installUserActivityTracking(target: Pick<Window, 'addEventListener'> | undefined = typeof window === 'undefined' ? undefined : window): void {
  if (installed || !target) return;
  installed = true;
  const opts = { capture: true, passive: true } as const;
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) target.addEventListener(type, () => noteUserActivity(), opts);
}

/** Rule 4 (CF-20): no real input for BACKGROUND_AFTER_MS. */
export function isBackgroundRequest(now = Date.now()): boolean {
  return now - lastActivityAt > BACKGROUND_AFTER_MS;
}

/**
 * Runs `fn` as an automatic trigger (rule 1): every request sent from it, synchronously or from its microtasks in this
 * task, is marked background. Wrap anything that sends, or causes, a request without the person asking for it.
 */
export function runAutomatic<T>(fn: () => T): T {
  automaticTask = true;
  closeTimer ??= setTimeout(() => {
    closeTimer = null;
    automaticTask = false;
  }, 0);
  return fn();
}

/** Rule 2: `key`'s fetch started inside an automatic window; the requests it sends until it settles are marked. */
export function trackAutomaticFetch(key: object): void {
  automaticFetches.add(key);
}

export function endAutomaticFetch(key: object): void {
  automaticFetches.delete(key);
}

/** True while an automatic window is open (rules 1 and 2). */
export function isAutomaticRequest(): boolean {
  return automaticTask || automaticFetches.size > 0;
}

/** The decision every request path uses: rules 1, 2 and 4 (rule 3 is a call site's own `true`). */
export function shouldMarkBackground(now = Date.now()): boolean {
  return isAutomaticRequest() || isBackgroundRequest(now);
}

/** The marker header for a request path that bypasses `api`'s interceptor (raw axios, fetch, the streams). */
export function backgroundHeaders(background = false): Record<string, string> {
  return background || shouldMarkBackground() ? { [BACKGROUND_REQUEST_HEADER]: '1' } : {};
}

/** True when `headers` (a request config's) already carry the marker: a replay or a follow-up keeps it. */
export function hasBackgroundMarker(headers: unknown): boolean {
  if (!headers || typeof headers !== 'object') return false;
  const h = headers as { get?: (name: string) => unknown; [name: string]: unknown };
  const value = typeof h.get === 'function' ? h.get(BACKGROUND_REQUEST_HEADER) : (h[BACKGROUND_REQUEST_HEADER] ?? h[BACKGROUND_REQUEST_HEADER.toLowerCase()]);
  return value === '1' || value === 1;
}

/** TEST-ONLY: closes every automatic window (module state is shared by the tests of one spec file). */
export function resetAutomaticWindowsForTests(): void {
  if (closeTimer) clearTimeout(closeTimer);
  closeTimer = null;
  automaticTask = false;
  automaticFetches.clear();
}
