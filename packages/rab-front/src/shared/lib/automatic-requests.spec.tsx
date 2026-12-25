import axios, { type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { act, render } from '@testing-library/react';
import { InfiniteQueryObserver, QueryClient, QueryClientProvider, QueryObserver, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';

import { api, bootstrapSession } from '../api';
import { installAutomaticQueryMarking } from './automatic-queries';
import { pollingOptions, refreshQuery } from './polling';
import { EVENT_INVALIDATION_DEBOUNCE_MS, RECONCILE_DEBOUNCE_MS, RECONCILE_JITTER_MS, RealtimeProvider } from './RealtimeProvider';
import { startRealtimeClient } from './realtime-client';
import { useSessionStatus } from './SessionProvider';
import { hasBackgroundMarker, noteUserActivity, resetAutomaticWindowsForTests, runAutomatic } from './user-activity';

/**
 * Owner I1 (OWNER-ANSWERS-AUDIT-2026-12-19): every automatic request the web console sends carries
 * `X-Crewflow-Background: 1`, whatever the input timing; the person's own navigation and actions do not. These run the
 * real `api` client (its real request interceptor) and real TanStack Query against a recording adapter, and drive each
 * automatic trigger the console has. The static sweep (`automatic-requests.sweep.spec.ts`) keeps the list complete.
 */
jest.mock('./api-base-url', () => ({ API_BASE_URL: '/rest/v1' }));
jest.mock('./SessionProvider', () => ({ useSessionStatus: jest.fn() }));
jest.mock('./realtime-client', () => ({
  startRealtimeClient: jest.fn(),
  getRealtimeStatus: () => 'offline',
  subscribeToRealtimeStatus: () => () => {},
}));

type Sent = { url: string; method: string; background: boolean };
let sent: Sent[] = [];
let reply: (config: InternalAxiosRequestConfig) => { status: number; data: unknown; delayMs?: number } = () => ({ status: 200, data: { ok: true } });

const adapter: AxiosAdapter = async (config) => {
  sent.push({ url: String(config.url).replace(/^.*\/rest\/v1/, ''), method: String(config.method), background: hasBackgroundMarker(config.headers) });
  const { status, data, delayMs } = reply(config);
  if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  const response = { data, status, statusText: String(status), headers: {}, config };
  if (status >= 400) throw Object.assign(new axios.AxiosError(`HTTP ${status}`, undefined, config, undefined, response), { response });
  return response;
};

/** The person's own input (what the capture-phase listeners in user-activity.ts record). */
const personActs = () => noteUserActivity();
const flush = () => act(async () => { await jest.advanceTimersByTimeAsync(0); });
const advance = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

function newClient(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: {
      // The same shape as App.tsx: 30 s stale time, focus refetch off except for polls, one retry for transient failures.
      queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: (count, error) => ((error as { response?: { status?: number } }).response?.status ?? 500) >= 500 && count < 1, gcTime: Infinity },
    },
  });
  installAutomaticQueryMarking(qc);
  qc.mount();
  return qc;
}

let clients: QueryClient[] = [];
const client = () => {
  const qc = newClient();
  clients.push(qc);
  return qc;
};

beforeEach(() => {
  jest.useFakeTimers();
  sent = [];
  reply = () => ({ status: 200, data: { ok: true } });
  api.defaults.adapter = adapter;
  axios.defaults.adapter = adapter;
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  resetAutomaticWindowsForTests();
  personActs();
});

afterEach(() => {
  for (const qc of clients) {
    qc.unmount();
    qc.clear();
  }
  clients = [];
  api.defaults.adapter = undefined;
  axios.defaults.adapter = undefined;
  jest.useRealTimers();
});

describe('query layer (automatic-queries.ts)', () => {
  it('a screen opening fetches unmarked; every poll tick is marked, even one second after the person clicked', async () => {
    const qc = client();
    const observer = new QueryObserver(qc, { queryKey: ['badge'], queryFn: () => api.get('/notifications/unread-count').then((r) => r.data), ...pollingOptions(15_000) });
    const unsubscribe = observer.subscribe(() => {});
    await flush();
    expect(sent).toEqual([{ url: '/notifications/unread-count', method: 'get', background: false }]);

    for (let tick = 0; tick < 3; tick += 1) {
      await advance(17_000);
      personActs(); // real input just before the next tick: I1 marks the poll anyway
      await advance(1_000);
    }
    unsubscribe();
    expect(sent.length).toBeGreaterThanOrEqual(4);
    expect(sent.slice(1).every((r) => r.background)).toBe(true);
  });

  it('a raw refetchInterval (Offers, Reports, Up Next) is marked like the shared policy', async () => {
    const qc = client();
    const observer = new QueryObserver(qc, { queryKey: ['venue-offers'], queryFn: () => api.get('/venues/requests').then((r) => r.data), refetchInterval: 30_000 });
    const unsubscribe = observer.subscribe(() => {});
    await flush();
    await advance(30_000);
    personActs();
    await advance(30_000);
    unsubscribe();
    expect(sent.map((r) => r.background)).toEqual([false, true, true]);
  });

  it('the catch-up when the tab becomes visible again is marked', async () => {
    const qc = client();
    const observer = new QueryObserver(qc, { queryKey: ['pipeline'], queryFn: () => api.get('/shifts/s1/pipeline').then((r) => r.data), ...pollingOptions(30_000) });
    const unsubscribe = observer.subscribe(() => {});
    await flush();
    personActs();
    await act(async () => {
      window.dispatchEvent(new Event('visibilitychange'));
      await jest.advanceTimersByTimeAsync(0);
    });
    unsubscribe();
    expect(sent.map((r) => r.background)).toEqual([false, true]);
  });

  it('a query that opts into refetchOnWindowFocus (AI availability) is marked on focus', async () => {
    const qc = client();
    const observer = new QueryObserver(qc, { queryKey: ['ai', 'availability'], queryFn: () => api.get('/ai/availability').then((r) => r.data), staleTime: 0, refetchOnWindowFocus: true });
    const unsubscribe = observer.subscribe(() => {});
    await flush();
    await act(async () => {
      window.dispatchEvent(new Event('visibilitychange'));
      await jest.advanceTimersByTimeAsync(0);
    });
    unsubscribe();
    expect(sent.map((r) => r.background)).toEqual([false, true]);
  });

  it('the refetch when the browser is back online is marked', async () => {
    const qc = client();
    const observer = new QueryObserver(qc, { queryKey: ['shifts'], queryFn: () => api.get('/shifts').then((r) => r.data), staleTime: 0 });
    const unsubscribe = observer.subscribe(() => {});
    await flush();
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
      await jest.advanceTimersByTimeAsync(0);
    });
    unsubscribe();
    expect(sent.map((r) => r.background)).toEqual([false, true]);
  });

  it('a retry of a failed poll is marked; a retry of the person’s own load is not', async () => {
    const qc = client();
    let calls = 0;
    reply = () => ({ status: (calls += 1) === 2 ? 503 : 200, data: { ok: true } });
    const observer = new QueryObserver(qc, { queryKey: ['health'], queryFn: () => api.get('/admin/health/report').then((r) => r.data), ...pollingOptions(15_000) });
    const unsubscribe = observer.subscribe(() => {});
    await flush();
    await advance(18_000); // tick → 503
    await advance(1_500); // TanStack's one retry, 1 s later
    unsubscribe();
    expect(sent.slice(0, 3).map((r) => r.background)).toEqual([false, true, true]);

    // The person's own load that fails is retried unmarked (they asked for it).
    sent = [];
    calls = 0;
    reply = () => ({ status: (calls += 1) === 1 ? 503 : 200, data: { ok: true } });
    personActs();
    const own = new QueryObserver(qc, { queryKey: ['own'], queryFn: () => api.get('/staff').then((r) => r.data) });
    const unsubscribeOwn = own.subscribe(() => {});
    await advance(1_500);
    unsubscribeOwn();
    expect(sent.map((r) => r.background)).toEqual([false, false]);
  });

  it('every page of an automatic infinite-list refetch is marked, including the pages after the first', async () => {
    const qc = client();
    reply = (config) => ({ status: 200, data: { items: [config.params?.cursor ?? 'p0'], next: config.params?.cursor ? null : 'p1' }, delayMs: 50 });
    const observer = new InfiniteQueryObserver(qc, {
      queryKey: ['timeline', 'shift', 's1'],
      queryFn: ({ pageParam }) => api.get('/timeline/shifts/s1', { params: { cursor: pageParam } }).then((r) => r.data as { items: string[]; next: string | null }),
      initialPageParam: null as string | null,
      getNextPageParam: (last) => last.next,
    });
    const unsubscribe = observer.subscribe(() => {});
    await advance(100);
    personActs();
    await act(async () => {
      const next = observer.fetchNextPage();
      await jest.advanceTimersByTimeAsync(100);
      await next;
    });
    expect(sent.map((r) => r.background)).toEqual([false, false]);

    // A realtime event: both pages are re-read, the second after the first one's response.
    sent = [];
    await act(async () => {
      runAutomatic(() => void qc.invalidateQueries({ queryKey: ['timeline'] }));
      await jest.advanceTimersByTimeAsync(200);
    });
    unsubscribe();
    expect(sent.map((r) => r.background)).toEqual([true, true]);
  });

  it('the refresh after the person’s own action stays unmarked, even while a poll is in flight', async () => {
    const qc = client();
    reply = () => ({ status: 200, data: { ok: true }, delayMs: 300 });
    const observer = new QueryObserver(qc, { queryKey: ['offers'], queryFn: () => api.get('/offers').then((r) => r.data), refetchInterval: 10_000 });
    const unsubscribe = observer.subscribe(() => {});
    await advance(400); // the screen's load answered at 300 ms; the interval is re-armed from there
    await advance(10_000); // the 10.3 s tick is now in flight (answers at 10.6 s)
    expect(sent.at(-1)).toEqual({ url: '/offers', method: 'get', background: true });
    personActs(); // the person confirms an offer
    await act(async () => {
      const confirm = api.post('/offers/o1/confirm');
      await jest.advanceTimersByTimeAsync(300);
      await confirm;
      void refreshQuery(qc, ['offers']);
      await jest.advanceTimersByTimeAsync(800);
    });
    unsubscribe();
    expect(sent.slice(-2)).toEqual([
      { url: '/offers/o1/confirm', method: 'post', background: false },
      { url: '/offers', method: 'get', background: false },
    ]);
  });

  it('a clock tick that rolls the query key over (Up Next’s new London day) starts a marked fetch', async () => {
    const qc = client();
    function Day() {
      const [day, setDay] = useState(1);
      useEffect(() => {
        const t = window.setInterval(() => runAutomatic(() => flushSync(() => setDay((d) => d + 1))), 30_000);
        return () => window.clearInterval(t);
      }, []);
      useQuery({ queryKey: ['up-next', 'shifts', day], queryFn: () => api.get('/shifts', { params: { day } }).then((r) => r.data) });
      return null;
    }
    const view = render(<QueryClientProvider client={qc}><Day /></QueryClientProvider>);
    await flush();
    personActs();
    await advance(30_000);
    view.unmount();
    expect(sent.map((r) => r.background)).toEqual([false, true]);
  });
});

describe('realtime-driven refreshes (RealtimeProvider)', () => {
  it('the refetch an event causes is marked, and so is the reconnect reconciliation', async () => {
    (useSessionStatus as jest.Mock).mockReturnValue('authenticated');
    let opts: { onEvent: (e: unknown) => void; onStatusChange: (s: string) => void } | null = null;
    (startRealtimeClient as jest.Mock).mockImplementation((o) => {
      opts = o;
      return { stop: jest.fn() };
    });
    const qc = client();
    function Notifications() {
      useQuery({ queryKey: ['notifications', 'list'], queryFn: () => api.get('/notifications').then((r) => r.data) });
      return null;
    }
    const view = render(<QueryClientProvider client={qc}><RealtimeProvider><Notifications /></RealtimeProvider></QueryClientProvider>);
    await flush();
    personActs();
    await act(async () => {
      opts!.onEvent({ type: 'notification.created', eventId: 'e1', entityId: 'n1' });
      await jest.advanceTimersByTimeAsync(EVENT_INVALIDATION_DEBOUNCE_MS + 10);
    });
    await act(async () => {
      opts!.onStatusChange('connected');
      opts!.onStatusChange('reconnecting');
      opts!.onStatusChange('connected');
      // The reconcile waits its debounce plus up to RECONCILE_JITTER_MS of jitter (R3 follow-up).
      await jest.advanceTimersByTimeAsync(RECONCILE_DEBOUNCE_MS + RECONCILE_JITTER_MS + 10);
    });
    view.unmount();
    expect(sent.map((r) => r.background)).toEqual([false, true, true]);
  });
});

describe('identity re-checks that bypass the api interceptor (api.ts)', () => {
  it('the person’s page load is unmarked; the visibility re-check and a boot retry are marked', async () => {
    reply = () => ({ status: 200, data: { id: 'u1', sessionId: 's1', sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString() } });
    await act(async () => { await bootstrapSession(); });
    await act(async () => { await bootstrapSession({ background: true }); });
    expect(sent).toEqual([
      { url: '/auth/me', method: 'get', background: false },
      { url: '/auth/me', method: 'get', background: true },
    ]);
  });

  it('the re-check behind an automatic request’s 401 is marked, and so is the replay', async () => {
    let first = true;
    reply = (config) => {
      if (config.url === '/notifications/unread-count' && first) {
        first = false;
        return { status: 401, data: { message: 'Unauthorized' } };
      }
      return { status: 200, data: { id: 'u1', sessionId: 's1', sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), count: 0 } };
    };
    const qc = client();
    const observer = new QueryObserver(qc, { queryKey: ['badge'], queryFn: () => api.get('/notifications/unread-count').then((r) => r.data), refetchInterval: 15_000 });
    const unsubscribe = observer.subscribe(() => {});
    await flush();
    sent = [];
    first = true;
    await advance(15_000);
    unsubscribe();
    expect(sent.slice(0, 3)).toEqual([
      { url: '/notifications/unread-count', method: 'get', background: true },
      { url: '/auth/me', method: 'get', background: true },
      { url: '/notifications/unread-count', method: 'get', background: true },
    ]);
  });
});
