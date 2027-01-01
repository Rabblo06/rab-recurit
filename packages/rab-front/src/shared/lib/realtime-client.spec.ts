import {
  FIRST_RETRY_SPREAD_MS,
  getRealtimeStatus,
  MAX_RETRY_AFTER_MS,
  MIN_RETRY_AFTER_MS,
  PLANNED_CLOSE_MIN_CONNECTED_MS,
  HIDDEN_RELEASE_MS,
  parseRetryAfter,
  readRetryAfter,
  startRealtimeClient,
  STABLE_CONNECTION_MS,
  WATCHDOG_MS,
  type RealtimeConnectionStatus,
  type RealtimeEnvelope,
  type VisibilitySource,
} from './realtime-client';
import { getIdentitySnapshot, getSessionId } from './auth-session';
import { bootstrapSession, clearSessionAndRedirect, getLastIdentityFailure } from '../api';

jest.mock('./auth-session', () => ({
  getIdentitySnapshot: jest.fn(),
  getSessionId: jest.fn(),
}));
jest.mock('../api', () => ({
  api: { defaults: { baseURL: 'http://localhost:3000/rest/v1' } },
  bootstrapSession: jest.fn(),
  getLastIdentityFailure: jest.fn(),
  clearSessionAndRedirect: jest.fn(),
}));

const mockGetIdentitySnapshot = getIdentitySnapshot as jest.Mock;
const mockGetSessionId = getSessionId as jest.Mock;
const mockBootstrapSession = bootstrapSession as jest.Mock;
const mockGetLastIdentityFailure = getLastIdentityFailure as jest.Mock;
const mockClearSessionAndRedirect = clearSessionAndRedirect as jest.Mock;

/**
 * A controllable fake of `response.body.getReader()` — `realtime-client.ts` only ever calls
 * `.read()` on it, so this is the entire surface that needs faking. Each `push` becomes one
 * resolved `{ done: false, value }`; `end()` makes the NEXT `read()` resolve `{ done: true }`,
 * matching a real stream closing (the server dropping the connection, a network interruption).
 * Like a real fetch body, a pending `read()` rejects when the request's AbortSignal fires.
 */
function makeFakeReader(signal?: AbortSignal) {
  const chunks: Uint8Array[] = [];
  let ended = false;
  let aborted = false;
  let waiter: (() => void) | null = null;
  function wake() {
    if (waiter) { const w = waiter; waiter = null; w(); }
  }
  signal?.addEventListener('abort', () => { aborted = true; wake(); });
  return {
    reader: {
      read: async () => {
        for (;;) {
          if (aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          if (chunks.length > 0) return { done: false, value: chunks.shift()! };
          if (ended) return { done: true, value: undefined };
          await new Promise<void>((resolve) => { waiter = resolve; });
        }
      },
    },
    push(frame: string) {
      chunks.push(new TextEncoder().encode(frame));
      wake();
    },
    end() {
      ended = true;
      wake();
    },
    get aborted() { return aborted; },
  };
}

type FakeReader = ReturnType<typeof makeFakeReader>;

function envelope(overrides: Partial<RealtimeEnvelope> = {}): RealtimeEnvelope {
  return {
    version: 1,
    eventId: 'evt-1',
    type: 'offer.accepted',
    organisationId: 'org-1',
    workspaceId: 'ws-1',
    targetUserId: 'user-1',
    entityId: 'offer-1',
    occurredAt: new Date().toISOString(),
    ...overrides,
  };
}

function sseFrame(env: RealtimeEnvelope): string {
  return `data: ${JSON.stringify(env)}\n\n`;
}

function fakeVisibility(initial: DocumentVisibilityState = 'visible') {
  let state = initial;
  const listeners = new Set<() => void>();
  const source: VisibilitySource = {
    get visibilityState() { return state; },
    addEventListener: (_t, l) => listeners.add(l),
    removeEventListener: (_t, l) => listeners.delete(l),
  };
  return { source, set(next: DocumentVisibilityState) { state = next; listeners.forEach((l) => l()); }, listeners };
}

/** fetch answering with a live stream each call; the readers are kept so a test can drive them. */
function streamingFetch(fetchMock: jest.Mock): FakeReader[] {
  const readers: FakeReader[] = [];
  fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
    const fake = makeFakeReader(init.signal ?? undefined);
    readers.push(fake);
    return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => fake.reader } };
  });
  return readers;
}

const statusResponse = (status: number, retryAfter?: string) => ({ ok: status >= 200 && status < 300, status, headers: { get: (n: string) => (n.toLowerCase() === 'retry-after' ? retryAfter ?? null : null) }, body: null });

describe('startRealtimeClient', () => {
  let fetchMock: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    mockGetIdentitySnapshot.mockReset().mockReturnValue({ userId: 'user-1', sessionId: 'sess-1', generation: 1 });
    mockGetSessionId.mockReset().mockReturnValue('sess-1');
    mockBootstrapSession.mockReset().mockResolvedValue(true);
    mockGetLastIdentityFailure.mockReset().mockReturnValue(null);
    mockClearSessionAndRedirect.mockReset();
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('sends credentials, the expected-session header and the background marker on connect (a stream never slides the idle window)', async () => {
    streamingFetch(fetchMock);
    const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/rest/v1/realtime/stream',
      expect.objectContaining({
        credentials: 'include',
        headers: expect.objectContaining({ 'X-Crewflow-Expected-Session-Id': 'sess-1', 'X-Crewflow-Background': '1' }),
      }),
    );
    handle.stop();
  });

  it('parses a delivered frame and calls onEvent with the decoded envelope; comment frames are not events', async () => {
    const readers = streamingFetch(fetchMock);
    const onEvent = jest.fn();
    const onStatusChange = jest.fn();

    const handle = startRealtimeClient({ onEvent, onStatusChange, visibility: null });
    await jest.advanceTimersByTimeAsync(0);
    expect(onStatusChange).toHaveBeenCalledWith('connected');
    expect(getRealtimeStatus()).toBe('connected');

    readers[0].push(': connected\n\n');
    readers[0].push(': keepalive\n\n');
    readers[0].push(sseFrame(envelope({ eventId: 'evt-A' })));
    await jest.advanceTimersByTimeAsync(0);

    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'evt-A', type: 'offer.accepted' }));
    handle.stop();
    expect(getRealtimeStatus()).toBe('offline');
  });

  it('drops a duplicate eventId delivered twice in the same stream (at-least-once outbox delivery)', async () => {
    const readers = streamingFetch(fetchMock);
    const onEvent = jest.fn();
    const handle = startRealtimeClient({ onEvent, onStatusChange: jest.fn(), visibility: null });
    await jest.advanceTimersByTimeAsync(0);

    readers[0].push(sseFrame(envelope({ eventId: 'evt-dup' })));
    await jest.advanceTimersByTimeAsync(0);
    readers[0].push(sseFrame(envelope({ eventId: 'evt-dup' })));
    await jest.advanceTimersByTimeAsync(0);

    expect(onEvent).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it('discards a frame whose identity generation moved on while the read was in flight — the cross-tab/logout fencing', async () => {
    const readers = streamingFetch(fetchMock);
    const onEvent = jest.fn();
    const handle = startRealtimeClient({ onEvent, onStatusChange: jest.fn(), visibility: null });
    await jest.advanceTimersByTimeAsync(0); // connect() captures generation 1 here

    mockGetIdentitySnapshot.mockReturnValue({ userId: 'user-2', sessionId: 'sess-2', generation: 2 });
    readers[0].push(sseFrame(envelope({ eventId: 'evt-stale' })));
    await jest.advanceTimersByTimeAsync(0);

    expect(onEvent).not.toHaveBeenCalled();
    handle.stop();
  });

  it('never connects when there is no authenticated identity', async () => {
    mockGetIdentitySnapshot.mockReturnValue({ userId: null, sessionId: null, generation: 0 });
    const onStatusChange = jest.fn();
    const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null });
    await Promise.resolve();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(onStatusChange).toHaveBeenCalledWith('offline');
    handle.stop();
  });

  it('schedules a bounded, jittered reconnect after the stream ends, and reconnects successfully', async () => {
    const readers = streamingFetch(fetchMock);
    const onStatusChange = jest.fn();
    const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null, random: () => 0.15 });
    await jest.advanceTimersByTimeAsync(0);
    expect(onStatusChange).toHaveBeenCalledWith('connected');

    readers[0].end(); // the server ends the stream cleanly
    await jest.advanceTimersByTimeAsync(0);
    expect(onStatusChange).toHaveBeenCalledWith('reconnecting');
    expect(fetchMock).toHaveBeenCalledTimes(1); // not yet retried — still inside the backoff window

    await jest.advanceTimersByTimeAsync(2000); // first retry after a server-side end: 0.15 × 10 s = 1.5 s
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onStatusChange).toHaveBeenLastCalledWith('connected');
    handle.stop();
  });

  describe('C1b — terminal answers stop; 429 honours Retry-After', () => {
    it('a 204 (real-time disabled on the server) is `disabled` and never reconnects', async () => {
      fetchMock.mockResolvedValue(statusResponse(204));
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null });
      await jest.advanceTimersByTimeAsync(10 * 60_000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onStatusChange).not.toHaveBeenCalledWith('connected');
      expect(onStatusChange).toHaveBeenLastCalledWith('disabled');
      handle.stop();
    });

    it.each([401, 403])('a %i stops (re-auth path) instead of reconnecting forever', async (status) => {
      fetchMock.mockResolvedValue(statusResponse(status));
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null });
      await jest.advanceTimersByTimeAsync(10 * 60_000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onStatusChange).toHaveBeenLastCalledWith('unauthorized');
      handle.stop();
    });

    it('a 429 waits Retry-After (seconds) before the next attempt, not the 1 s backoff', async () => {
      fetchMock.mockResolvedValueOnce(statusResponse(429, '10'));
      streamingFetch(fetchMock); // later calls: a live stream
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null, random: () => 0.5 });
      await jest.advanceTimersByTimeAsync(0);
      expect(onStatusChange).toHaveBeenLastCalledWith('limited');

      await jest.advanceTimersByTimeAsync(9_900);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1_200); // 10 s + 10 % jitter (random 0.5 × 20 %)
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onStatusChange).toHaveBeenLastCalledWith('connected');
      handle.stop();
    });

    it('a 429 without Retry-After waits the 30 s default', async () => {
      fetchMock.mockResolvedValueOnce(statusResponse(429));
      streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0 });
      await jest.advanceTimersByTimeAsync(29_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1_500);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('parseRetryAfter reads delta-seconds and HTTP dates', () => {
      const now = Date.parse('2026-10-31T10:00:00Z');
      expect(parseRetryAfter('7', now)).toBe(7_000);
      expect(parseRetryAfter('Sat, 31 Oct 2026 10:00:45 GMT', now)).toBe(45_000);
      expect(parseRetryAfter(null, now)).toBe(30_000);
      expect(parseRetryAfter('garbage', now)).toBe(30_000);
    });

    it('treats a 5xx as a connection failure and schedules a backoff reconnect', async () => {
      fetchMock.mockResolvedValueOnce(statusResponse(503));
      streamingFetch(fetchMock);
      const onStatusChange: jest.Mock<void, [RealtimeConnectionStatus]> = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null, random: () => 0.1 });
      await jest.advanceTimersByTimeAsync(0);
      expect(onStatusChange).toHaveBeenCalledWith('reconnecting');

      await jest.advanceTimersByTimeAsync(2000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });
  });

  describe('§1 follow-up — a refused stream asks /auth/me once; only that answer signs out', () => {
    it.each([401, 403])('a %i, then /auth/me rejects the session → the ordinary sign-out (which empties the saved cache) runs', async (status) => {
      fetchMock.mockResolvedValue(statusResponse(status));
      mockBootstrapSession.mockResolvedValue(false);
      mockGetLastIdentityFailure.mockReturnValue('rejected');
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockBootstrapSession).toHaveBeenCalledTimes(1);
      expect(mockBootstrapSession).toHaveBeenCalledWith({ background: true });
      expect(mockClearSessionAndRedirect).toHaveBeenCalledTimes(1);
      handle.stop();
    });

    it('a 401, then /auth/me confirms the session → nothing is cleared, nobody is signed out', async () => {
      fetchMock.mockResolvedValue(statusResponse(401));
      mockBootstrapSession.mockResolvedValue(true);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
      await jest.advanceTimersByTimeAsync(10 * 60_000);

      expect(mockBootstrapSession).toHaveBeenCalledTimes(1);
      expect(mockClearSessionAndRedirect).not.toHaveBeenCalled();
      handle.stop();
    });

    it('a 401, then /auth/me cannot be reached → nothing is cleared (an outage is not a sign-out)', async () => {
      fetchMock.mockResolvedValue(statusResponse(401));
      mockBootstrapSession.mockResolvedValue(false);
      mockGetLastIdentityFailure.mockReturnValue('unavailable');
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockClearSessionAndRedirect).not.toHaveBeenCalled();
      handle.stop();
    });

    it('one re-check per refusal: no storm while the stream stays refused', async () => {
      fetchMock.mockResolvedValue(statusResponse(401));
      let answer: (ok: boolean) => void = () => undefined;
      mockBootstrapSession.mockImplementation(() => new Promise<boolean>((resolve) => { answer = resolve; }));
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
      await jest.advanceTimersByTimeAsync(10 * 60_000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mockBootstrapSession).toHaveBeenCalledTimes(1);
      answer(true);
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mockBootstrapSession).toHaveBeenCalledTimes(1);
      handle.stop();
    });

    it('an answer about an identity that has since changed (signed out, another account) is ignored', async () => {
      fetchMock.mockResolvedValue(statusResponse(401));
      let answer: (ok: boolean) => void = () => undefined;
      mockBootstrapSession.mockImplementation(() => new Promise<boolean>((resolve) => { answer = resolve; }));
      mockGetLastIdentityFailure.mockReturnValue('rejected');
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
      await jest.advanceTimersByTimeAsync(0);
      mockGetIdentitySnapshot.mockReturnValue({ userId: 'user-2', sessionId: 'sess-2', generation: 2 });
      answer(false);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockClearSessionAndRedirect).not.toHaveBeenCalled();
      handle.stop();
    });

    it('other stream failures (5xx, a dropped stream) never ask /auth/me', async () => {
      fetchMock.mockResolvedValueOnce(statusResponse(500));
      streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0 });
      await jest.advanceTimersByTimeAsync(5_000);

      expect(mockBootstrapSession).not.toHaveBeenCalled();
      handle.stop();
    });
  });

  describe('R3 client follow-up — spread the first retry after a server-side end', () => {
    /** Delay until the 2nd fetch, measured in 100 ms steps (fake clock). */
    async function delayUntilRetry(maxMs = 40_000): Promise<number> {
      let waited = 0;
      while (fetchMock.mock.calls.length < 2 && waited < maxMs) {
        await jest.advanceTimersByTimeAsync(100);
        waited += 100;
      }
      return waited;
    }

    it.each([0, 0.5, 0.999])('a clean end of stream: the first retry is full jitter over 0–10 s (random %p)', async (r) => {
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => r });
      await jest.advanceTimersByTimeAsync(0);
      readers[0].end();
      const waited = await delayUntilRetry();
      expect(waited).toBeLessThanOrEqual(Math.ceil((r * FIRST_RETRY_SPREAD_MS) / 100) * 100 + 100);
      expect(waited).toBeGreaterThanOrEqual(Math.floor((r * FIRST_RETRY_SPREAD_MS) / 100) * 100);
      handle.stop();
    });

    it('random 0 retries at once; random → 1 stays under 10 s (the window bounds)', async () => {
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0 });
      await jest.advanceTimersByTimeAsync(0);
      readers[0].end();
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();

      fetchMock.mockReset();
      const readers2 = streamingFetch(fetchMock);
      const handle2 = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.999_999 });
      await jest.advanceTimersByTimeAsync(0);
      readers2[0].end();
      await jest.advanceTimersByTimeAsync(FIRST_RETRY_SPREAD_MS - 50);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(50);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle2.stop();
    });

    it.each([500, 502, 503, 504])('a %i (no Retry-After) gets the 0–10 s first retry too', async (status) => {
      fetchMock.mockResolvedValueOnce(statusResponse(status));
      streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.7 });
      await jest.advanceTimersByTimeAsync(6_900);
      expect(fetchMock).toHaveBeenCalledTimes(1); // 0.5–1 s would have retried long ago
      await jest.advanceTimersByTimeAsync(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('a network error keeps the 0.5–1 s first retry (one client losing its own link is not a fleet event)', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.999 });
      await jest.advanceTimersByTimeAsync(1_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('later retries keep the existing exponential backoff (2nd retry 1–2 s, 3rd 2–4 s)', async () => {
      fetchMock.mockResolvedValue(statusResponse(502));
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.5 });
      await jest.advanceTimersByTimeAsync(4_990); // first: 0.5 × 10 s = 5 s
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(20);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1_480); // second: 2 s × 0.75 = 1.5 s (t = 6.5 s)
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(20);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(2_980); // third: 4 s × 0.75 = 3 s (t = 9.5 s)
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(20);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      handle.stop();
    });
  });

  describe('R2 item 6 — a mid-stream reset gets the same 0–10 s first-retry spread', () => {
    /** The connection is reset mid-stream: the read after the next chunk rejects, as a real fetch body does. */
    function resetStream(fake: FakeReader): void {
      jest.spyOn(fake.reader, 'read').mockRejectedValueOnce(new TypeError('network error'));
      fake.push(': keepalive\n\n'); // wakes the pending read; the following read rejects
    }

    /** Delay until the next fetch, measured in 100 ms steps (fake clock). */
    async function delayUntilCall(n: number, maxMs = 40_000): Promise<number> {
      let waited = 0;
      while (fetchMock.mock.calls.length < n && waited < maxMs) {
        await jest.advanceTimersByTimeAsync(100);
        waited += 100;
      }
      return waited;
    }

    it.each([0, 0.5, 0.999])('a reset after the stream connected: the first retry is full jitter over 0–10 s (random %p)', async (r) => {
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => r });
      await jest.advanceTimersByTimeAsync(0);
      resetStream(readers[0]);
      const waited = await delayUntilCall(2);
      expect(waited).toBeGreaterThanOrEqual(Math.floor((r * FIRST_RETRY_SPREAD_MS) / 100) * 100);
      expect(waited).toBeLessThanOrEqual(Math.ceil((r * FIRST_RETRY_SPREAD_MS) / 100) * 100 + 100);
      expect(waited).toBeLessThanOrEqual(FIRST_RETRY_SPREAD_MS);
      handle.stop();
    });

    it('a reset is not the old 0.5–1 s retry: random 0.7 waits ~7 s', async () => {
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.7 });
      await jest.advanceTimersByTimeAsync(0);
      resetStream(readers[0]);
      await jest.advanceTimersByTimeAsync(6_900);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('a reset of a connection that held (backoff already reset) is spread too', async () => {
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.5 });
      await jest.advanceTimersByTimeAsync(0);
      for (let t = 0; t < STABLE_CONNECTION_MS + 1_000; t += 20_000) {
        readers[0].push(': keepalive\n\n'); // stays inside the watchdog window
        await jest.advanceTimersByTimeAsync(Math.min(20_000, STABLE_CONNECTION_MS + 1_000 - t));
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      resetStream(readers[0]);
      await jest.advanceTimersByTimeAsync(4_900);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('only the first retry is spread: if the reconnect then fails, the backoff continues (2nd retry 1–2 s)', async () => {
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.5 });
      await jest.advanceTimersByTimeAsync(0);
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      resetStream(readers[0]);
      await jest.advanceTimersByTimeAsync(5_100); // first: 0.5 × 10 s = 5 s, and that fetch fails
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1_300); // second: 2 s × 0.75 = 1.5 s
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(300);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      handle.stop();
    });

    it('a request that never connected keeps the 0.5–1 s first retry (random → 1)', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.999 });
      const waited = await delayUntilCall(2);
      expect(waited).toBeGreaterThanOrEqual(500);
      expect(waited).toBeLessThanOrEqual(1_000);
      handle.stop();
    });

    it("the watchdog's own abort of a silent stream is not a reset: it keeps the 0.5–1 s first retry", async () => {
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.999 });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(WATCHDOG_MS);
      expect(readers[0].aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1_100); // a 0–10 s spread at random 0.999 would wait ~10 s
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });
  });

  describe('R3 client follow-up — `: reconnect` is a planned close, not an error', () => {
    it('is never an event, and the stream that carried it is followed by a 0–10 s first retry', async () => {
      const readers = streamingFetch(fetchMock);
      const onEvent = jest.fn();
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent, onStatusChange, visibility: null, random: () => 0.3 });
      await jest.advanceTimersByTimeAsync(0);
      readers[0].push(': connected\n\n');
      readers[0].push(': keepalive\n\n');
      await jest.advanceTimersByTimeAsync(PLANNED_CLOSE_MIN_CONNECTED_MS);
      readers[0].push(': reconnect\n\n');
      readers[0].end();
      await jest.advanceTimersByTimeAsync(0);
      expect(onEvent).not.toHaveBeenCalled();
      expect(onStatusChange).toHaveBeenLastCalledWith('reconnecting');
      expect(onStatusChange).not.toHaveBeenCalledWith('unauthorized');
      await jest.advanceTimersByTimeAsync(2_900);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(200); // 0.3 × 10 s
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onStatusChange).toHaveBeenLastCalledWith('connected');
      handle.stop();
    });

    it('does not count as a failure: after several failed attempts, a `: reconnect` resets the backoff to a first retry', async () => {
      // Three quick failures grow the backoff (attempt 3 → the next would be 4–8 s)…
      fetchMock.mockResolvedValueOnce(statusResponse(502)).mockResolvedValueOnce(statusResponse(502)).mockResolvedValueOnce(statusResponse(502));
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.01 });
      await jest.advanceTimersByTimeAsync(0); // 502 → first retry 0.1 s
      await jest.advanceTimersByTimeAsync(200); // 502 → 2nd retry ~1 s
      await jest.advanceTimersByTimeAsync(1_100); // 502 → 3rd retry ~2 s
      await jest.advanceTimersByTimeAsync(2_100); // live stream
      expect(fetchMock).toHaveBeenCalledTimes(4);
      await jest.advanceTimersByTimeAsync(PLANNED_CLOSE_MIN_CONNECTED_MS); // held, but short of STABLE_CONNECTION_MS
      // …then the server's planned close: the next retry is a FIRST retry (0.01 × 10 s = 0.1 s), not 4 s+.
      readers[0].push(': reconnect\n\n');
      readers[0].end();
      await jest.advanceTimersByTimeAsync(200);
      expect(fetchMock).toHaveBeenCalledTimes(5);
      handle.stop();
    });

    it('a reset right after `: reconnect` is still the planned close (0–10 s window, not a grown backoff)', async () => {
      fetchMock.mockResolvedValueOnce(statusResponse(502)).mockResolvedValueOnce(statusResponse(502));
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.01 });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(200);
      await jest.advanceTimersByTimeAsync(1_100);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(PLANNED_CLOSE_MIN_CONNECTED_MS);
      readers[0].push(': reconnect\n\n');
      await jest.advanceTimersByTimeAsync(0);
      // The connection is then reset instead of ending cleanly: the read after the next chunk rejects.
      jest.spyOn(readers[0].reader, 'read').mockRejectedValueOnce(new TypeError('network error'));
      readers[0].push(': keepalive\n\n'); // wakes the pending read; the following read rejects
      await jest.advanceTimersByTimeAsync(200);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      handle.stop();
    });

    it('a `: reconnect` on every stream, at once, cannot hold the backoff down (at most ~8 connects a minute, like C1b)', async () => {
      fetchMock.mockImplementation(async () => {
        const fake = makeFakeReader();
        fake.push(': connected\n\n');
        fake.push(': reconnect\n\n');
        fake.end();
        return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => fake.reader } };
      });
      // random 0.5: 5 s first, then 1.5, 3, 6, 12, 22.5 s — the backoff grows; a reset on every `: reconnect` would give ~12.
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.5 });
      await jest.advanceTimersByTimeAsync(60_000);
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(8);
      handle.stop();
    });

    it('a planned close never weakens sign-out: if the session ended meanwhile, the reconnect gets 401 and stops', async () => {
      const readers = streamingFetch(fetchMock);
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null, random: () => 0.2 });
      await jest.advanceTimersByTimeAsync(0);
      fetchMock.mockResolvedValue(statusResponse(401)); // the session was revoked / expired
      readers[0].push(': reconnect\n\n');
      readers[0].end();
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onStatusChange).toHaveBeenLastCalledWith('unauthorized');
      handle.stop();
    });
  });

  describe('R1/R3 client follow-up — a 503 honours Retry-After like a 429', () => {
    it('a 503 + Retry-After: 5 waits 5 s + 0–20 % jitter (shutting down / link down), then connects', async () => {
      fetchMock.mockResolvedValueOnce(statusResponse(503, '5'));
      streamingFetch(fetchMock);
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null, random: () => 0.5 });
      await jest.advanceTimersByTimeAsync(0);
      expect(onStatusChange).toHaveBeenLastCalledWith('reconnecting');
      await jest.advanceTimersByTimeAsync(5_450);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(100); // 5 s + 0.5 × 20 % = 5.5 s
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onStatusChange).toHaveBeenLastCalledWith('connected');
      handle.stop();
    });

    it.each([0, 0.999])('the 503 wait stays inside [Retry-After, Retry-After × 1.2] (random %p)', async (r) => {
      fetchMock.mockResolvedValueOnce(statusResponse(503, '5'));
      streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => r });
      await jest.advanceTimersByTimeAsync(4_990);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1_020);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('a 503 Retry-After as an HTTP date is honoured', async () => {
      jest.setSystemTime(Date.parse('2026-12-25T10:00:00Z'));
      fetchMock.mockResolvedValueOnce(statusResponse(503, 'Fri, 25 Dec 2026 10:00:08 GMT'));
      streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0 });
      await jest.advanceTimersByTimeAsync(7_900);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('repeated 503s keep backing off: never shorter than the backoff already reached (a long outage still reaches 30 s)', async () => {
      fetchMock.mockResolvedValue(statusResponse(503, '5'));
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.999 });
      await jest.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(31_000);
      const before = fetchMock.mock.calls.length;
      await jest.advanceTimersByTimeAsync(29_000); // at the cap, each wait is ~30 s, not 5–6 s
      expect(fetchMock.mock.calls.length - before).toBeLessThanOrEqual(1);
      handle.stop();
    });

    it('a 429 is unchanged: Retry-After, `limited`', async () => {
      fetchMock.mockResolvedValueOnce(statusResponse(429, '5'));
      streamingFetch(fetchMock);
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null, random: () => 0 });
      await jest.advanceTimersByTimeAsync(0);
      expect(onStatusChange).toHaveBeenLastCalledWith('limited');
      await jest.advanceTimersByTimeAsync(5_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('readRetryAfter returns null when absent or unreadable (so a bare 503 is an ordinary 5xx)', () => {
      expect(readRetryAfter(null)).toBeNull();
      expect(readRetryAfter('')).toBeNull();
      expect(readRetryAfter('soon')).toBeNull();
      expect(readRetryAfter('5')).toBe(5_000);
    });

    it('every Retry-After is clamped to [1 s, 5 min]: `0` and a past date never retry at once, a day-long one is cut', () => {
      const now = Date.parse('2026-12-25T10:00:00Z');
      expect(readRetryAfter('0', now)).toBe(MIN_RETRY_AFTER_MS);
      expect(readRetryAfter('Fri, 25 Dec 2026 09:00:00 GMT', now)).toBe(MIN_RETRY_AFTER_MS);
      expect(readRetryAfter('86400', now)).toBe(MAX_RETRY_AFTER_MS);
      expect(parseRetryAfter('0', now)).toBe(1_000);
      expect(MAX_RETRY_AFTER_MS).toBe(300_000);
    });

    it('a 503 + Retry-After: 0 waits at least 1 s (no immediate retry)', async () => {
      fetchMock.mockResolvedValueOnce(statusResponse(503, '0'));
      streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0 });
      await jest.advanceTimersByTimeAsync(990);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(20);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('a tab hidden while 503s keep coming is released after 60 s (no retries while paused); visible again reconnects at once', async () => {
      fetchMock.mockResolvedValue(statusResponse(503, '5'));
      const vis = fakeVisibility('visible');
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: vis.source, random: () => 0 });
      await jest.advanceTimersByTimeAsync(0);
      vis.set('hidden');
      await jest.advanceTimersByTimeAsync(HIDDEN_RELEASE_MS + 1_000);
      expect(onStatusChange).toHaveBeenLastCalledWith('paused');
      const calls = fetchMock.mock.calls.length;
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(calls); // the pending Retry-After timer was cleared by the release
      vis.set('visible');
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(calls + 1);
      handle.stop();
    });
  });

  describe('R2 — web is cookie-authenticated: no token-expiry close to make-before-break around', () => {
    it('never attaches a Bearer token, and opens exactly one stream per client (no handover, so nothing to exceed the per-user cap)', async () => {
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
      await jest.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 40; i++) {
        readers[0].push(': keepalive\n\n');
        await jest.advanceTimersByTimeAsync(25_000); // 1000 s: well past a 15-minute access-token lifetime
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const init = fetchMock.mock.calls[0][1] as RequestInit;
      expect(Object.keys(init.headers as Record<string, string>).map((k) => k.toLowerCase())).not.toContain('authorization');
      handle.stop();
    });

    it.each([401, 403])('a session that ended answers the next stream with %i: signed out stays signed out (no retry loop)', async (code) => {
      const readers = streamingFetch(fetchMock);
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null, random: () => 0 });
      await jest.advanceTimersByTimeAsync(0);
      fetchMock.mockResolvedValue(statusResponse(code));
      readers[0].end(); // the server closed the stream at a heartbeat (revoked / idle / absolute expiry)
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onStatusChange).toHaveBeenLastCalledWith('unauthorized');
      handle.stop();
    });
  });

  describe('C1b — backoff resets only after a sustained connection', () => {
    it('a stream that sends its `: connected` comment and closes at once keeps backing off (bytes alone never reset it)', async () => {
      fetchMock.mockImplementation(async () => {
        const fake = makeFakeReader();
        fake.push(': connected\n\n');
        fake.end();
        return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => fake.reader } };
      });
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
      await jest.advanceTimersByTimeAsync(60_000);
      // Reset-on-any-frame reconnected ~40–60 times a minute here; bounded backoff (0–10 s first, then 2,4,8,16,30 s) stays ≤ 8.
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(8);
      handle.stop();
    });

    it('a connection that genuinely held resets the backoff, so the next drop reconnects quickly', async () => {
      const readers = streamingFetch(fetchMock);
      // 0.05: a first retry after a clean end is 0.05 × 10 s = 0.5 s; the second is 2 s × (0.5 + 0.025) = 1.05 s.
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null, random: () => 0.05 });
      await jest.advanceTimersByTimeAsync(0);
      // Fail a few times first so the backoff has grown.
      readers[0].end();
      await jest.advanceTimersByTimeAsync(1_000);
      readers[1].end();
      await jest.advanceTimersByTimeAsync(2_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Hold, with keepalives, past STABLE_CONNECTION_MS.
      for (let t = 0; t < STABLE_CONNECTION_MS + 5_000; t += 20_000) {
        readers[2].push(': keepalive\n\n');
        await jest.advanceTimersByTimeAsync(20_000);
      }
      readers[2].end();
      await jest.advanceTimersByTimeAsync(1_000); // a first retry again (0.5 s) — not the grown backoff
      expect(fetchMock).toHaveBeenCalledTimes(4);
      handle.stop();
    });
  });

  describe('C1b — watchdog', () => {
    it('no bytes for 2 × keepalive aborts the dead stream and reconnects', async () => {
      const readers = streamingFetch(fetchMock);
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null });
      await jest.advanceTimersByTimeAsync(0);

      await jest.advanceTimersByTimeAsync(WATCHDOG_MS - 1_000);
      expect(readers[0].aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1_500);
      expect(readers[0].aborted).toBe(true);
      expect(onStatusChange).toHaveBeenCalledWith('reconnecting');
      await jest.advanceTimersByTimeAsync(2_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('keepalive comments keep a quiet stream alive indefinitely', async () => {
      const readers = streamingFetch(fetchMock);
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
      await jest.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 12; i++) {
        readers[0].push(': keepalive\n\n');
        await jest.advanceTimersByTimeAsync(25_000);
      }
      expect(readers[0].aborted).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      handle.stop();
    });
  });

  describe('C1b — hidden tab releases the stream', () => {
    it('hidden for more than 60 s releases the stream (paused); visible again reconnects at once', async () => {
      const readers = streamingFetch(fetchMock);
      const vis = fakeVisibility('visible');
      const onStatusChange = jest.fn();
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: vis.source });
      await jest.advanceTimersByTimeAsync(0);

      vis.set('hidden');
      readers[0].push(': keepalive\n\n');
      await jest.advanceTimersByTimeAsync(25_000);
      readers[0].push(': keepalive\n\n');
      await jest.advanceTimersByTimeAsync(HIDDEN_RELEASE_MS - 25_000 - 1_000); // 59 s hidden
      expect(readers[0].aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(2_000);
      expect(readers[0].aborted).toBe(true);
      expect(onStatusChange).toHaveBeenLastCalledWith('paused');

      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1); // no reconnect while hidden

      vis.set('visible');
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onStatusChange).toHaveBeenLastCalledWith('connected');
      handle.stop();
    });

    it('a short hide (< 60 s) keeps the stream', async () => {
      const readers = streamingFetch(fetchMock);
      const vis = fakeVisibility('visible');
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: vis.source });
      await jest.advanceTimersByTimeAsync(0);
      vis.set('hidden');
      readers[0].push(': keepalive\n\n');
      await jest.advanceTimersByTimeAsync(30_000);
      vis.set('visible');
      readers[0].push(': keepalive\n\n');
      await jest.advanceTimersByTimeAsync(40_000);
      expect(readers[0].aborted).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      handle.stop();
    });

    it('stop() removes the visibility listener', () => {
      streamingFetch(fetchMock);
      const vis = fakeVisibility('visible');
      const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: vis.source });
      expect(vis.listeners.size).toBe(1);
      handle.stop();
      expect(vis.listeners.size).toBe(0);
    });
  });

  it('stop() prevents any further reconnect attempt', async () => {
    const readers = streamingFetch(fetchMock);
    const onStatusChange = jest.fn();
    const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange, visibility: null });
    await jest.advanceTimersByTimeAsync(0);
    handle.stop();
    expect(onStatusChange).toHaveBeenCalledWith('offline');

    readers[0].end();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); // never retried post-stop
  });

  it('ignores a malformed (non-JSON) data frame without crashing the stream', async () => {
    const readers = streamingFetch(fetchMock);
    const onEvent = jest.fn();
    const handle = startRealtimeClient({ onEvent, onStatusChange: jest.fn(), visibility: null });
    await jest.advanceTimersByTimeAsync(0);

    readers[0].push('data: {not-json\n\n');
    await jest.advanceTimersByTimeAsync(0);
    expect(onEvent).not.toHaveBeenCalled();

    readers[0].push(sseFrame(envelope({ eventId: 'evt-after-malformed' })));
    await jest.advanceTimersByTimeAsync(0);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'evt-after-malformed' }));
    handle.stop();
  });
});
