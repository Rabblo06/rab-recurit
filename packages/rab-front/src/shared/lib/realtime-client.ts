import { getIdentitySnapshot, getSessionId } from './auth-session';
import { BACKGROUND_REQUEST_HEADER } from './user-activity';
import { api, bootstrapSession, clearSessionAndRedirect, getLastIdentityFailure } from '../api';

/**
 * Stage 4 — the React Manager Web real-time client. Mirrors Stage 3's own test-harness SSE parser
 * (`realtime-gateway.integration.spec.ts`) byte-for-byte on the wire format, since both sides parse
 * the exact same `text/event-stream` frames the gateway controller writes.
 *
 * `fetch` + a manual `ReadableStream` reader, deliberately NOT the browser's native `EventSource`:
 * `EventSource` cannot send a custom header, and this app's existing cross-tab/session-identity
 * fencing (`X-Crewflow-Expected-Session-Id`, see `api.ts`'s own request interceptor and
 * `jwt-auth.guard.ts`'s server-side check) is a HEADER — `fetch` can attach it directly, reusing
 * the EXACT SAME server-side protection every other authenticated request already gets, with zero
 * new backend code. `EventSource` would have needed a workaround; `fetch` doesn't.
 *
 * `credentials: 'include'` sends the `crewflow_session` HttpOnly cookie automatically, same as
 * every other request `api.ts` makes — no token is ever read or attached by this file for the web
 * path (this package has no Bearer-JWT concept at all; that's mobile's own, separate credential).
 *
 * Phase C1b connection lifecycle (`c1-API-CONTRACT.md` §4):
 *  - 204 → `disabled`: real-time is off on the server; stop until a new session/identity (the provider restarts us).
 *  - 401/403 → `unauthorized`: stop; the app's ordinary re-auth path (the API interceptor on the next request, or a
 *    new login, which changes the identity generation) is what brings a stream back — never a retry loop. The refusal
 *    also triggers ONE background `/auth/me` re-check (`recheckSessionOnce`); only that answer may sign the person out.
 *  - 429 → `limited`: the per-user stream cap is reached (other tabs hold the slots); wait `Retry-After` (seconds or
 *    HTTP date, 30 s when absent, plus 0–20 % jitter), then try again. Polling keeps this tab current meanwhile.
 *  - anything else (network error, 5xx, a stream that ends) → `reconnecting` with bounded, jittered exponential backoff
 *    (1 s → 30 s). The backoff resets only after a connection has held for `STABLE_CONNECTION_MS`, never merely because
 *    bytes arrived — the server writes a `: connected` comment at once, so "received a frame" proves nothing.
 *  - R3 client follow-up (REFERENCES.md topic 2, (a)2): when the SERVER ended things — a clean end of stream, a
 *    `: reconnect` comment (the shutdown drain's planned close), or any 5xx — the FIRST retry is full jitter over
 *    `random(0, FIRST_RETRY_SPREAD_MS)` instead of 0.5–1 s, so a fleet dropped together does not come back together.
 *    Later retries keep the backoff above. A request that fails before the stream connects (offline, DNS) or a watchdog
 *    abort keeps the 0.5–1 s first retry (one client losing its own link is not a fleet event). A `: reconnect` is
 *    planned, not a failure: it never grows the backoff.
 *  - 503 + `Retry-After` (the R1 link-down and R3 shutting-down answers): waited the same way as a 429 (+0–20 %), and
 *    never shorter than the backoff already reached. A 503 without a readable Retry-After is an ordinary 5xx. Every
 *    Retry-After (429 or 503) is clamped to [1 s, 5 min].
 *  - R2 item 6 (owner, accepted 2026-12-25 15:05): a connection RESET mid-stream (the read fails after the stream had
 *    connected: an instance crash, an ingress reload, the drain's `closeAllConnections()` fallback) is a fleet event too,
 *    so its first retry gets the same 0–10 s full jitter. The watchdog's own abort of a silent stream is not a reset.
 *  - R2 (refresh before the token's `exp`, then make-before-break) does not apply here: this stream is authenticated by
 *    the `crewflow_session` cookie, never a Bearer token, and the server never closes a cookie stream at an access-token
 *    `exp` (it closes it when the session ends — idle/absolute expiry, revocation — on a security-vector change, a Redis
 *    link loss, a heartbeat failure or the shutdown drain). A session that ended answers the reconnect with 401 →
 *    `unauthorized`, which stops; after a security-vector change the reconnect is re-authorised under the new vector.
 *  - watchdog: the server writes a `: keepalive` comment at least every `KEEPALIVE_MS`; no bytes at all for
 *    `WATCHDOG_MS` (2 × keepalive) means a dead stream a proxy forgot to close → abort and reconnect.
 *  - hidden tab: hidden for `HIDDEN_RELEASE_MS` → the stream is released (`paused`, freeing a server slot and a socket);
 *    visible again → reconnect at once (the provider reconciles, since events raised meanwhile were never delivered).
 *  - every connect is sent as background traffic (`X-Crewflow-Background: 1`): opening or re-opening a stream is never
 *    user activity, so it can never slide the session idle window (CF-20).
 *
 * One stream per tab: the provider mounts once in `App.tsx` and owns exactly one handle. Several tabs each hold their
 * own stream (the server caps them per user, `REALTIME_MAX_CONNECTIONS_PER_USER`; a tab over the cap is `limited` and
 * keeps polling), and a hidden tab gives its slot back after a minute.
 */

export interface RealtimeEnvelope {
  version: number;
  eventId: string;
  type: string;
  organisationId: string;
  workspaceId: string | null;
  targetUserId: string | null;
  entityId: string;
  occurredAt: string;
}

export type RealtimeConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'offline'
  /** Released while the tab is hidden; reconnects when it is visible again. */
  | 'paused'
  /** 429: the per-user stream cap is reached; retrying after Retry-After. */
  | 'limited'
  /** 204: real-time is switched off on the server. */
  | 'disabled'
  /** 401/403: the session no longer authorises a stream; waits for re-authentication. */
  | 'unauthorized';

export interface RealtimeClientHandle {
  stop: () => void;
}

/** The slice of `document` the client needs (injectable for tests; `null` disables hidden-tab release). */
export interface VisibilitySource {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 1_000;
/** A connection must hold this long before the backoff resets — a server that keeps accepting and immediately closing grows the backoff instead. */
export const STABLE_CONNECTION_MS = 30_000;
/** The server's keepalive cadence (contract: at least every 25 s). */
export const KEEPALIVE_MS = 25_000;
/** No bytes for this long ⇒ the stream is dead even though nothing closed it. */
export const WATCHDOG_MS = 2 * KEEPALIVE_MS;
/** A tab hidden this long releases its stream. */
export const HIDDEN_RELEASE_MS = 60_000;
export const DEFAULT_RETRY_AFTER_MS = 30_000;
/** Extra wait added on top of a 429 / 503 Retry-After (0–20 %), so tabs refused together do not all return together. */
export const RETRY_AFTER_JITTER = 0.2;
/** R3: the first retry after a server-side end (clean end of stream, `: reconnect`, any 5xx) is uniform over [0, this). */
export const FIRST_RETRY_SPREAD_MS = 10_000;
/** The SSE comment the server writes as the last bytes of a stream it ends on purpose during shutdown (R3). */
export const PLANNED_CLOSE_COMMENT = 'reconnect';
/**
 * A `: reconnect` resets the backoff only on a stream that was open at least this long. A server or proxy that wrote it
 * on every stream at once could otherwise keep a client reconnecting every 0–10 s forever with no backoff growth; such a
 * close is treated as an ordinary server-side end instead.
 */
export const PLANNED_CLOSE_MIN_CONNECTED_MS = KEEPALIVE_MS;
const DEDUP_WINDOW_SIZE = 200;

/** A Retry-After is never waited for less than this (`0` or a past date would otherwise retry at once). */
export const MIN_RETRY_AFTER_MS = 1_000;
/** …nor longer than this (a maintenance page's day-long Retry-After must not park live updates for a day; polling runs meanwhile). */
export const MAX_RETRY_AFTER_MS = 5 * 60_000;

/**
 * Retry-After as milliseconds (delta-seconds or an HTTP date), clamped to [1 s, 5 min], or `null` when absent or
 * unreadable.
 */
export function readRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  const text = (value ?? '').trim();
  let ms: number | null = null;
  if (/^\d+$/.test(text)) ms = Number(text) * 1000;
  else if (text) {
    const at = Date.parse(text);
    if (!Number.isNaN(at)) ms = at - now;
  }
  return ms === null ? null : Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, ms));
}

/** Retry-After as milliseconds: delta-seconds or an HTTP date, clamped to [1 s, 5 min]; 30 s when absent or unreadable. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number {
  return readRetryAfter(value, now) ?? DEFAULT_RETRY_AFTER_MS;
}

/**
 * Why a stream went away, which decides the first retry's window:
 *  - `network`: the request threw before the stream connected (offline, DNS), or the watchdog aborted a silent stream —
 *    0.5–1 s first retry;
 *  - `reset`: a read failed after the stream had connected (R2 item 6) — full jitter over 0–10 s first;
 *  - `server`: the server ended it (a clean end of stream, any 5xx) — full jitter over 0–10 s first;
 *  - `planned`: the server's `: reconnect` comment came first on a stream open ≥ one keepalive (25 s) — not a failure (backoff resets),
 *    then full jitter.
 * A non-5xx 4xx other than 401/403/429 is also handled as `network` (unchanged behaviour: 0.5–1 s, then the backoff).
 */
type DropCause = 'network' | 'reset' | 'server' | 'planned';

/** True when an SSE frame carries the server's planned-close comment line (`: reconnect`). Comments are never events. */
function isPlannedCloseFrame(raw: string): boolean {
  return raw.split('\n').some((line) => line.startsWith(':') && line.slice(1).trim() === PLANNED_CLOSE_COMMENT);
}

// ---------------------------------------------------------------------------------------- status store
// The ONE live status of this tab's stream, readable outside React (e.g. by a poll interval deciding whether to slow
// down while events are flowing). `useRealtimeStatus()` reads the same value through the provider.
let currentStatus: RealtimeConnectionStatus = 'offline';
const statusListeners = new Set<() => void>();

export function getRealtimeStatus(): RealtimeConnectionStatus {
  return currentStatus;
}

/** True only while a stream is open and delivering — the signal a covered poll may slow down on. */
export function isRealtimeLive(): boolean {
  return currentStatus === 'connected';
}

/** Subscribe to status changes; returns the unsubscribe function. */
export function subscribeToRealtimeStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

function publishRealtimeStatus(status: RealtimeConnectionStatus): void {
  if (status === currentStatus) return;
  currentStatus = status;
  for (const listener of [...statusListeners]) listener();
}

type Timer = ReturnType<typeof setTimeout> | null;

export function startRealtimeClient(opts: {
  onEvent: (envelope: RealtimeEnvelope) => void;
  onStatusChange: (status: RealtimeConnectionStatus) => void;
  /** Defaults to `document`; pass `null` to opt out of hidden-tab release. */
  visibility?: VisibilitySource | null;
  random?: () => number;
}): RealtimeClientHandle {
  const random = opts.random ?? Math.random;
  const visibility = opts.visibility === undefined ? (typeof document === 'undefined' ? null : document) : opts.visibility;
  let stopped = false;
  let paused = false;
  let attempt = 0;
  let controller: AbortController | null = null;
  let retryTimer: Timer = null;
  let hiddenTimer: Timer = null;
  let watchdogTimer: Timer = null;
  /** Streams the watchdog aborted itself: their read failure is this client's own silent link, not a reset (R2 item 6). */
  const watchdogAborted = new WeakSet<AbortController>();
  let stableTimer: Timer = null;
  const seenEventIds: string[] = [];
  const seenEventIdSet = new Set<string>();

  function setStatus(status: RealtimeConnectionStatus): void {
    publishRealtimeStatus(status);
    opts.onStatusChange(status);
  }

  /**
   * §1 follow-up: the stream was refused. That alone never signs anyone out — the stream may be refused for a reason
   * that is not the session (a proxy, a 403 on the stream route). It asks `/auth/me` once, through the same path the
   * tab-visible re-check uses (`bootstrapSession({ background: true })`), and only that answer decides: a rejected
   * session runs the ordinary `clearSessionAndRedirect()` (which empties the saved query cache like any other 401);
   * an unreachable API or a confirmed session changes nothing. One re-check per refusal: the client has stopped and
   * does not retry, and a refusal while a re-check is still running does not start a second one. If the identity
   * changed meanwhile (sign-out, another account), the answer is about someone else's session and is ignored.
   */
  let sessionRecheck: Promise<void> | null = null;
  function recheckSessionOnce(): void {
    if (sessionRecheck) return;
    const generation = getIdentitySnapshot().generation;
    sessionRecheck = bootstrapSession({ background: true })
      .then((ok) => {
        if (ok || getLastIdentityFailure() !== 'rejected') return;
        if (getIdentitySnapshot().generation !== generation) return;
        clearSessionAndRedirect();
      })
      .catch(() => undefined)
      .finally(() => {
        sessionRecheck = null;
      });
  }

  function clear(timer: Timer): null {
    if (timer) clearTimeout(timer);
    return null;
  }

  function scheduleRetry(delayMs: number, status: RealtimeConnectionStatus): void {
    if (stopped || paused) return;
    setStatus(status);
    retryTimer = clear(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delayMs);
  }

  /** Bounded exponential backoff with 50–100 % jitter for the current `attempt` (1 s → 30 s). */
  function backoffDelay(): number {
    const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempt - 1));
    return backoff * (0.5 + random() * 0.5);
  }

  function scheduleReconnect(cause: DropCause): void {
    // A planned close (the server's shutdown drain) is not a failure: it never grows the backoff.
    if (cause === 'planned') attempt = 0;
    attempt += 1;
    // Bounded exponential backoff with jitter — never a tight retry loop hammering a struggling
    // API, and never every tab reconnecting in lockstep on the same schedule. When the server
    // ended things, every client lost its stream at about the same moment, so the FIRST retry is
    // spread over the whole 0–10 s window (full jitter) instead of 0.5–1 s.
    const delay = attempt === 1 && cause !== 'network' ? random() * FIRST_RETRY_SPREAD_MS : backoffDelay();
    scheduleRetry(delay, 'reconnecting');
  }

  function armWatchdog(own: AbortController): void {
    watchdogTimer = clear(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      watchdogAborted.add(own); // a silent stream is this client's own link, not a fleet reset (R2 item 6)
      own.abort(); // the pending read rejects → handled as a drop → backoff reconnect
    }, WATCHDOG_MS);
  }

  /** Closes the current stream (if any) and every timer tied to it; never schedules anything. */
  function release(): void {
    retryTimer = clear(retryTimer);
    watchdogTimer = clear(watchdogTimer);
    stableTimer = clear(stableTimer);
    const current = controller;
    controller = null;
    current?.abort();
  }

  function afterDrop(own: AbortController, cause: DropCause): void {
    if (controller !== own) return; // released/stopped/superseded on purpose — not a drop
    controller = null;
    watchdogTimer = clear(watchdogTimer);
    stableTimer = clear(stableTimer);
    if (!stopped && !paused) scheduleReconnect(cause);
  }

  async function connect(): Promise<void> {
    if (stopped || paused) return;
    // Captured ONCE, at the start of THIS connection attempt — never re-read mid-stream except to
    // compare against. A tab that logs out, logs in as someone else, or has its ambient identity
    // changed by another tab (the exact scenario `auth-session.ts`'s own `generation` counter
    // exists for) must never let an in-flight stream keep delivering/acting on events captured
    // under the OLD identity — mirrors `shouldAcceptResponse`'s fencing idea, applied to a
    // long-lived stream instead of one request/response pair.
    const connectGeneration = getIdentitySnapshot().generation;
    if (getIdentitySnapshot().userId === null) {
      setStatus('offline');
      return; // not authenticated — the provider restarts this once auth status changes
    }

    const own = new AbortController();
    controller = own;
    setStatus(attempt === 0 ? 'connecting' : 'reconnecting');
    // Set once the server's `: reconnect` comment arrives; a reset right after it is still the planned close.
    let plannedClose = false;
    let connectedAt = 0;
    // True once the stream connected: a read failing after this is a mid-stream reset (R2 item 6).
    let streamOpen = false;
    try {
      const sid = getSessionId();
      const response = await fetch(`${api.defaults.baseURL}/realtime/stream`, {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: 'text/event-stream',
          // Opening a stream is never user activity: it must not slide the session idle window (CF-20).
          [BACKGROUND_REQUEST_HEADER]: '1',
          ...(sid ? { 'X-Crewflow-Expected-Session-Id': sid } : {}),
        },
        signal: own.signal,
      });
      if (controller !== own) return; // released or stopped while the request was in flight
      // 204: the server has real-time updates switched off — there is no stream to reconnect to.
      if (response.status === 204) {
        controller = null;
        setStatus('disabled');
        return;
      }
      if (response.status === 401 || response.status === 403) {
        controller = null;
        setStatus('unauthorized');
        recheckSessionOnce();
        return;
      }
      if (response.status === 429) {
        controller = null;
        const wait = parseRetryAfter(response.headers?.get?.('Retry-After'));
        scheduleRetry(wait + wait * RETRY_AFTER_JITTER * random(), 'limited');
        return;
      }
      // R1/R3: a 503 carrying Retry-After (the link-down and shutting-down answers) is waited like a 429, +0–20 %
      // jitter, and never shorter than the backoff already reached, so a long outage still backs off to 30 s.
      if (response.status === 503) {
        const wait = readRetryAfter(response.headers?.get?.('Retry-After'));
        if (wait !== null) {
          controller = null;
          attempt += 1;
          const floor = attempt > 1 ? backoffDelay() : 0;
          scheduleRetry(Math.max(wait + wait * RETRY_AFTER_JITTER * random(), floor), 'reconnecting');
          return;
        }
      }
      if (!response.ok || !response.body) {
        afterDrop(own, response.status >= 500 || response.ok ? 'server' : 'network');
        return;
      }
      setStatus('connected');
      connectedAt = Date.now();
      streamOpen = true;
      armWatchdog(own);
      // Only a connection that genuinely HELD resets the backoff (see the file comment).
      stableTimer = clear(stableTimer);
      stableTimer = setTimeout(() => {
        stableTimer = null;
        attempt = 0;
      }, STABLE_CONNECTION_MS);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (controller !== own) return;
        armWatchdog(own); // any byte — an event or a keepalive comment — proves the stream is alive
        if (getIdentitySnapshot().generation !== connectGeneration) {
          own.abort();
          return; // identity moved on while this read was in flight — discard, never deliver stale-identity data
        }
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        // eslint-disable-next-line no-cond-assign
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLine = raw.split('\n').find((line) => line.startsWith('data:'));
          if (!dataLine) {
            // A `: keepalive` / `: connected` comment, or an empty frame. `: reconnect` marks the server's planned close.
            if (isPlannedCloseFrame(raw) && Date.now() - connectedAt >= PLANNED_CLOSE_MIN_CONNECTED_MS) plannedClose = true;
            continue;
          }
          let envelope: RealtimeEnvelope;
          try {
            envelope = JSON.parse(dataLine.slice(5).trim());
          } catch {
            continue; // malformed frame — drop, never crash the stream over it
          }
          if (seenEventIdSet.has(envelope.eventId)) continue; // at-least-once duplicate, already handled
          seenEventIdSet.add(envelope.eventId);
          seenEventIds.push(envelope.eventId);
          if (seenEventIds.length > DEDUP_WINDOW_SIZE) seenEventIdSet.delete(seenEventIds.shift()!);
          if (getIdentitySnapshot().generation !== connectGeneration) {
            own.abort();
            return;
          }
          opts.onEvent(envelope);
        }
      }
      // The server closed the stream cleanly: planned when its `: reconnect` came first (on a stream that had held), otherwise
      // a server-side end. Either way the first retry is spread over 0–10 s.
      afterDrop(own, plannedClose ? 'planned' : 'server');
    } catch {
      // R2 item 6: a read that fails after the stream connected is a reset (fleet event, 0–10 s first retry); a request
      // that never connected, or the watchdog's own abort, stays `network` (0.5–1 s).
      afterDrop(own, plannedClose ? 'planned' : streamOpen && !watchdogAborted.has(own) ? 'reset' : 'network');
    }
  }

  function onVisibilityChange(): void {
    if (stopped || !visibility) return;
    if (visibility.visibilityState === 'hidden') {
      if (!hiddenTimer && !paused) {
        hiddenTimer = setTimeout(() => {
          hiddenTimer = null;
          if (stopped || visibility.visibilityState !== 'hidden') return;
          paused = true;
          release();
          setStatus('paused');
        }, HIDDEN_RELEASE_MS);
      }
      return;
    }
    hiddenTimer = clear(hiddenTimer);
    if (paused) {
      paused = false;
      attempt = 0; // a deliberate release is not a failure
      void connect();
    }
  }

  visibility?.addEventListener('visibilitychange', onVisibilityChange);
  if (visibility?.visibilityState === 'hidden') onVisibilityChange();
  void connect();

  return {
    stop: () => {
      stopped = true;
      hiddenTimer = clear(hiddenTimer);
      visibility?.removeEventListener('visibilitychange', onVisibilityChange);
      release();
      setStatus('offline');
    },
  };
}
