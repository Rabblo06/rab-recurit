import axios, { type AxiosAdapter } from 'axios';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { installAutomaticQueryMarking } from '../../../shared/lib/automatic-queries';
import { SessionBootstrap } from '../../../shared/lib/SessionProvider';
import { hasBackgroundMarker, noteUserActivity, resetAutomaticWindowsForTests } from '../../../shared/lib/user-activity';
import { api } from '../../../shared/api';
import HealthTab from './HealthTab';

/**
 * Owner I1, web: the platform-admin 30-minute test on the client side. The server half is
 * `platform-admin-idle-30min.integration.spec.ts` (rab-server), which replays these same headers and proves a marked
 * request leaves `idle_expires_at` alone. Here a platform administrator opens the console's Health tab (the busiest
 * admin screen: five polls) and then leaves the tab open for 30 minutes without input, switching away and back now and
 * then. Every request the console sends in those 30 minutes must carry `X-Crewflow-Background: 1`, so none of them can
 * keep the 30-minute session alive; the administrator's next real action is sent unmarked.
 */
jest.mock('../../../shared/lib/api-base-url', () => ({ API_BASE_URL: '/rest/v1' }));

const QUEUES = {
  mode: 'interval',
  metrics: { collected: true, retentionMinutes: 10080 },
  worker: { heartbeatAgeSeconds: 4, stale: false, scheduler: null },
  cycles: [],
  lastRuns: [],
  queues: [{ name: 'rab-email', kind: 'consumer', counts: { failed: 0, active: 0, waiting: 0, delayed: 0, completed: 5 }, actions: { retry: ['failed'], delete: [], lockedReason: null } }],
};
const metrics = (range: string) => ({ queue: 'rab-email', range, bucketMinutes: 60, from: '2026-10-24T13:00:00.000Z', to: '2026-10-24T14:00:00.000Z', available: false, reason: 'NO_DATA', buckets: [], totals: { completed: 0, failed: 0 }, generatedAt: '2026-10-24T14:00:00.000Z' });

function route(url: string, params: Record<string, unknown> | undefined): unknown {
  if (url === '/auth/me') return { id: 'admin-1', sessionId: 'sess-1', sessionExpiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(), isPlatformAdmin: true };
  if (url === '/admin/health/report') return { checkedAt: new Date().toISOString(), attention: 0, cards: [{ key: 'database', status: 'healthy', detail: 'PostgreSQL · 18 ms', latencyMs: 18 }] };
  if (url === '/admin/queues') return QUEUES;
  if (url === '/admin/queues/rab-email/jobs') return { total: 0, items: [] };
  if (url === '/admin/queues/rab-email/metrics') return metrics(String(params?.range ?? '1D'));
  if (url === '/admin/outbox/failed') return [];
  return undefined; // anything else (the AI admin counters) answers 404, so that section shows "not available"
}

let sent: { url: string; background: boolean; params?: Record<string, unknown> }[] = [];
const adapter: AxiosAdapter = async (config) => {
  const url = String(config.url).replace(/^.*\/rest\/v1/, '');
  sent.push({ url, background: hasBackgroundMarker(config.headers), params: config.params });
  const data = route(url, config.params);
  if (data === undefined) {
    const response = { data: { message: 'Not found' }, status: 404, statusText: 'Not Found', headers: {}, config };
    throw Object.assign(new axios.AxiosError('HTTP 404', undefined, config, undefined, response), { response });
  }
  return { data, status: 200, statusText: 'OK', headers: {}, config };
};

const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  // As a browser fires it: at the document, bubbling to the window (TanStack's focus listener is on the window).
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
};

beforeEach(() => {
  jest.useFakeTimers();
  sent = [];
  api.defaults.adapter = adapter;
  axios.defaults.adapter = adapter;
  resetAutomaticWindowsForTests();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

afterEach(() => {
  api.defaults.adapter = undefined;
  axios.defaults.adapter = undefined;
  jest.useRealTimers();
});

it('a platform administrator who leaves the Health tab open for 30 minutes sends only background requests; their next action is not', async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: false } } });
  installAutomaticQueryMarking(qc);
  noteUserActivity(); // the administrator opens the console
  const view = render(
    <QueryClientProvider client={qc}>
      <SessionBootstrap>
        <HealthTab />
      </SessionBootstrap>
    </QueryClientProvider>,
  );
  await act(async () => { await jest.advanceTimersByTimeAsync(100); });
  const opening = sent.map((r) => r.url);
  // The page load and the screen's first reads are the administrator's own: unmarked.
  expect(opening).toEqual(expect.arrayContaining(['/auth/me', '/admin/health/report', '/admin/queues', '/admin/outbox/failed']));
  expect(sent.every((r) => !r.background)).toBe(true);

  // 30 minutes without input. Every 5 minutes the administrator switches to another tab for a minute and back.
  sent = [];
  for (let minute = 1; minute <= 30; minute += 1) {
    if (minute % 5 === 0) {
      await act(async () => {
        setVisibility('hidden');
        await jest.advanceTimersByTimeAsync(60_000);
        setVisibility('visible');
        await jest.advanceTimersByTimeAsync(0);
      });
    } else {
      await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    }
  }
  const urls = new Set(sent.map((r) => r.url));
  expect(sent.length).toBeGreaterThan(100); // five polls at 15–30 s for 30 minutes, minus the hidden minutes
  for (const url of ['/auth/me', '/admin/health/report', '/admin/queues', '/admin/queues/rab-email/jobs', '/admin/queues/rab-email/metrics', '/admin/outbox/failed']) expect(urls).toContain(url);
  expect(sent.filter((r) => !r.background)).toEqual([]);

  // The administrator's next real action (the Refresh button): unmarked, so it is what extends the session.
  sent = [];
  await act(async () => {
    const button = screen.getByRole('button', { name: 'Refresh' });
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    await jest.advanceTimersByTimeAsync(50);
  });
  expect(sent).toEqual([{ url: '/admin/health/report', background: false, params: { refresh: '1' } }]);
  view.unmount();
  qc.clear();
}, 180_000); // 30 simulated minutes of a screen with a 1 s clock: a few seconds of real time
