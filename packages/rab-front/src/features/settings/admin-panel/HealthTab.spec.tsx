import { fireEvent, screen, waitFor, within } from '@testing-library/react';

import { api } from '../../../shared/api';
import { TOAST_EVENT } from '../../../shared/lib/toast';
import { renderWithQuery, routeGet } from './adminPanelTestKit';
import HealthTab, { HEALTH_REFETCH_MS, METRICS_REFETCH_MS } from './HealthTab';

jest.mock('../../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn() } }));
const get = api.get as jest.Mock;
const post = api.post as jest.Mock;

const queues = {
  mode: 'interval',
  metrics: { collected: true, retentionMinutes: 10080 },
  worker: { heartbeatAgeSeconds: 4, stale: false, scheduler: null },
  cycles: [{ source: 'worker', loop: 'offer-expiry', runs: 3, p50Ms: 9, p95Ms: 85, maxMs: 85, lastMs: 8, succeeded: 3, idle: 0, failed: 0, skipped: 0, measuredAt: '2026-10-24T09:00:00Z' }],
  lastRuns: [],
  queues: [
    { name: 'rab-email', kind: 'consumer', counts: { failed: 2, active: 0, waiting: 0, delayed: 0, completed: 5 }, actions: { retry: ['failed'], delete: [], lockedReason: null } },
    { name: 'rab-push', kind: 'consumer', counts: { failed: 0 }, actions: { retry: ['failed'], delete: [], lockedReason: null } },
    { name: 'rab-shift-statements', kind: 'consumer', counts: { failed: 1 }, actions: { retry: [], delete: [], lockedReason: 'Payroll statements cannot be retried or deleted from here.' } },
  ],
};

const hourly = (n: number, at: (i: number) => { completed: number; failed: number }) =>
  Array.from({ length: n }, (_, i) => ({ at: new Date(Date.UTC(2026, 9, 24, 13 + i)).toISOString(), ...at(i) }));
function metricsFor(range: string, available: boolean) {
  const count = { '1H': 60, '4H': 4, '12H': 12, '1D': 24, '7D': 168 }[range]!;
  const buckets = hourly(count, (i) => (available ? { completed: 10 + i, failed: i === count - 1 ? 3 : 0 } : { completed: 0, failed: 0 }));
  const completed = buckets.reduce((t, b) => t + b.completed, 0);
  const failed = buckets.reduce((t, b) => t + b.failed, 0);
  return { queue: 'rab-email', range, bucketMinutes: range === '1H' ? 1 : 60, from: buckets[0]!.at, to: buckets[count - 1]!.at, available, reason: available ? null : 'NO_DATA', buckets, totals: { completed, failed }, generatedAt: new Date().toISOString() };
}
let metricsAvailable = false;

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  metricsAvailable = false;
  routeGet(get, {
    '/admin/queues/rab-email/metrics': (params?: Record<string, unknown>) => metricsFor(String(params?.range ?? '1D'), metricsAvailable),
    '/admin/queues/rab-shift-statements/metrics': (params?: Record<string, unknown>) => ({ ...metricsFor(String(params?.range ?? '1D'), false), queue: 'rab-shift-statements' }),
    '/admin/health/report': {
      checkedAt: new Date().toISOString(),
      attention: 1,
      cards: [
        { key: 'database', status: 'healthy', detail: 'PostgreSQL · 18 ms · pool 4 of 10 in use', latencyMs: 18 },
        { key: 'redis', status: 'warning', detail: 'Reachable · 1 ms · no password set', latencyMs: 1 },
      ],
    },
    '/admin/queues': queues,
    '/admin/queues/rab-email/jobs': { total: 1, items: [{ id: 'email-outbox.e1.attempt.0', name: 'send', state: 'failed', createdAt: null, processedAt: null, finishedAt: '2026-10-24T09:14:00Z', attemptsMade: 5, maxAttempts: 5, errorClass: 'PROVIDER_429', organisationId: null, entityId: null, scheduler: false }] },
    '/admin/outbox/failed': [
      { kind: 'email', id: 'e1', organisationId: 'o1', workspaceId: null, type: 'NOTIFICATION', attempts: 5, lastErrorCode: 'PROVIDER_429', failedAt: '2026-10-24T09:14:00Z', createdAt: '2026-10-24T09:00:00Z', replayable: true },
      { kind: 'push', id: 'p1', organisationId: 'o1', workspaceId: null, type: 'PUSH', attempts: 1, lastErrorCode: 'DEVICE_UNREGISTERED', failedAt: null, createdAt: '2026-10-24T09:00:00Z' },
    ],
  });
});

it('polls every 15 seconds (metrics every 30 s: the server caches them that long)', () => {
  expect(HEALTH_REFETCH_MS).toBe(15_000);
  expect(METRICS_REFETCH_MS).toBe(30_000);
});

it('health cards come from the server report (status pill + fixed detail text)', async () => {
  renderWithQuery(<HealthTab />);
  expect(await screen.findByText('PostgreSQL · 18 ms · pool 4 of 10 in use')).toBeTruthy();
  expect(screen.getAllByText('Healthy').length).toBeGreaterThan(0); // new UI: pill + Status detail
  expect(screen.getAllByText('Warning').length).toBeGreaterThan(0);
});

it('X1.1: the security audit events card shows failed-login drops over the 10,000 backlog', async () => {
  routeGet(get, {
    '/admin/health/report': {
      checkedAt: new Date().toISOString(),
      attention: 1,
      cards: [{ key: 'auditEvents', status: 'warning', detail: 'Failed-login events over the 10,000 backlog: 42 dropped in total · 3 by this API process', latencyMs: null }],
    },
    '/admin/queues': queues,
  });
  renderWithQuery(<HealthTab />);
  expect(await screen.findByText('Failed-login events over the 10,000 backlog: 42 dropped in total · 3 by this API process')).toBeTruthy();
  expect(screen.getByText('Security audit events')).toBeTruthy();
});

it('no recorded data point → "Metrics unavailable" (never numbers made up from counts); the ranges ask the server for that range', async () => {
  renderWithQuery(<HealthTab />);
  expect(await screen.findByRole('img', { name: 'Metrics unavailable' })).toBeTruthy();
  expect(screen.getByText(/No completed or failed job has been recorded for this queue yet/)).toBeTruthy();
  expect(get).toHaveBeenCalledWith('/admin/queues/rab-email/metrics', { params: { range: '1D' } });
  for (const r of ['1H', '4H', '12H', '1D', '7D']) expect((screen.getByRole('button', { name: r }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByRole('button', { name: '1D' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '7D' }));
  await waitFor(() => expect(get).toHaveBeenCalledWith('/admin/queues/rab-email/metrics', { params: { range: '7D' } }));
  expect(screen.getByRole('button', { name: '7D' }).getAttribute('aria-pressed')).toBe('true');
});

// Slow-machine margin (coordinator decision 2026-10-26): the chart's first render can pass Jest's 5 s default late in an
// in-band run on a memory-capped machine (about 0.5 s alone). The assertions are unchanged.
it('with recorded metrics: the chart is drawn from the server buckets, the subtitle states the real totals and failure rate', async () => {
  metricsAvailable = true;
  renderWithQuery(<HealthTab />);
  // 24 hourly buckets: completed 10..33 (sum 516) + 3 failed in the last hour → 519 jobs, 0.6% failed.
  // The chart module (recharts) is lazy-loaded: allow for a slow first import under a parallel test run.
  const chart = await screen.findByRole('img', { name: 'rab-email completed and failed jobs, last 24 h · 519 jobs · 0.6% failed' }, { timeout: 15_000 });
  expect(chart).toBeTruthy();
  expect(screen.getByText('· last 24 h · 519 jobs · 0.6% failed')).toBeTruthy();
  expect(screen.queryByRole('img', { name: 'Metrics unavailable' })).toBeNull();
  // Switching queue asks for that queue's own metrics.
  fireEvent.click(screen.getByRole('button', { name: /rab-shift-statements/ }));
  await waitFor(() => expect(get).toHaveBeenCalledWith('/admin/queues/rab-shift-statements/metrics', { params: { range: '1D' } }));
  expect(await screen.findByRole('img', { name: 'Metrics unavailable' })).toBeTruthy();
}, 15_000);

it('a metrics read the server could not answer says so (UNAVAILABLE), still no invented numbers', async () => {
  routeGet(get, {
    '/admin/health/report': { checkedAt: new Date().toISOString(), attention: 0, cards: [] },
    '/admin/queues': queues,
    '/admin/queues/rab-email/metrics': { ...metricsFor('1D', false), reason: 'UNAVAILABLE' },
    '/admin/queues/rab-email/jobs': { total: 0, items: [] },
    '/admin/outbox/failed': [],
  });
  renderWithQuery(<HealthTab />);
  expect(await screen.findByText(/The queue metrics could not be read right now/)).toBeTruthy();
});

it('jobs table shows ids + safe error class; retry runs step-up first (when a password is typed) then the retry with the ids and reason', async () => {
  post.mockResolvedValue({ data: { queue: 'rab-email', done: ['email-outbox.e1.attempt.0'], skipped: [] } });
  renderWithQuery(<HealthTab />);
  const row = (await screen.findByText('email-outbox.e1.attempt.0')).closest('tr')!;
  expect(within(row).getByText('PROVIDER_429')).toBeTruthy();
  fireEvent.click(within(row).getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Retry selected' }));
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Reason (saved to the audit log)'), { target: { value: 'Rate limit cleared' } });
  fireEvent.change(within(dialog).getByLabelText('Your password'), { target: { value: 'pw' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/queues/rab-email/jobs/retry', { jobIds: ['email-outbox.e1.attempt.0'], reason: 'Rate limit cleared' }));
  expect(post.mock.calls[0]).toEqual(['/auth/step-up', { currentPassword: 'pw' }]);
});

it('D7: Delete is never available on rab-email; nothing at all on rab-shift-statements', async () => {
  renderWithQuery(<HealthTab />);
  await screen.findByText('email-outbox.e1.attempt.0');
  expect((screen.getByRole('button', { name: 'Delete selected' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: /rab-shift-statements/ }));
  expect((screen.getByRole('button', { name: 'Retry selected' }) as HTMLButtonElement).title).toBe('Payroll statements cannot be retried or deleted from here.');
});

it('worker cycles table (interval mode) and failed outbox: replay only for replayable emails', async () => {
  renderWithQuery(<HealthTab />);
  expect(await screen.findByText('offer-expiry')).toBeTruthy();
  const pushRow = (await screen.findByText('DEVICE_UNREGISTERED')).closest('tr')!;
  expect((within(pushRow).getByRole('button', { name: 'Replay' }) as HTMLButtonElement).disabled).toBe(true);
  const emailRow = screen.getAllByText('PROVIDER_429').map((n) => n.closest('tr')!).find((r) => within(r).queryByText('Email'))!;
  expect((within(emailRow).getByRole('button', { name: 'Replay' }) as HTMLButtonElement).disabled).toBe(false);
});

describe('feedback follow-up (FEEDBACK_REPORT §6, Admin panel items 3-4)', () => {
  let toasts: Array<{ variant: string; message: string }> = [];
  const onToast = (e: Event) => toasts.push((e as CustomEvent<{ variant: string; message: string }>).detail);
  beforeEach(() => {
    toasts = [];
    document.addEventListener(TOAST_EVENT, onToast);
  });
  afterEach(() => document.removeEventListener(TOAST_EVENT, onToast));

  async function retrySelected() {
    const row = (await screen.findByText('email-outbox.e1.attempt.0')).closest('tr')!;
    fireEvent.click(within(row).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Retry selected' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Reason (saved to the audit log)'), { target: { value: 'Rate limit cleared' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
  }

  it('item 4: a partial result (some skipped) is a warning, never a plain success; nothing done is a warning too', async () => {
    post.mockResolvedValueOnce({ data: { queue: 'rab-email', done: ['a'], skipped: ['b'] } });
    renderWithQuery(<HealthTab />);
    await retrySelected();
    await waitFor(() => expect(toasts).toEqual([expect.objectContaining({ variant: 'warning', message: '1 job queued for retry · 1 skipped (no longer eligible)' })]));
  });

  it('item 3: the success toast and the closed dialog come from the server answer, not after the refetch of every admin query', async () => {
    post.mockResolvedValueOnce({ data: { queue: 'rab-email', done: ['email-outbox.e1.attempt.0'], skipped: [] } });
    renderWithQuery(<HealthTab />);
    await screen.findByText('email-outbox.e1.attempt.0');
    const fast = get.getMockImplementation()!;
    // From now on every refetch hangs: the feedback must not wait for it.
    get.mockImplementation(() => new Promise(() => undefined));
    await retrySelected();
    await waitFor(() => expect(toasts).toEqual([expect.objectContaining({ variant: 'success', message: '1 job queued for retry' })]));
    expect(screen.queryByRole('dialog')).toBeNull();
    get.mockImplementation(fast);
  });
});

describe('X2.4 health indicators (Twenty admin-panel/indicators)', () => {
  const indicatorReport = {
    checkedAt: new Date().toISOString(),
    attention: 1,
    cards: [
      { key: 'api', status: 'healthy', detail: 'Version 2.4.0 · Node v24.1.0 · up 3 h 2 min', latencyMs: null, facts: [{ label: 'Process uptime', value: '3 h 2 min' }] },
      { key: 'database', status: 'healthy', detail: 'PostgreSQL 16 · 4 ms · 12 of 100 connections (12%)', latencyMs: 4, facts: [{ label: 'Connections', value: '12 of 100 (12%)' }] },
      { key: 'redis', status: 'healthy', detail: 'Redis 7.2.4 · 1.0 MB of 64.0 MB (2%) · 1 ms', latencyMs: 1, facts: [{ label: 'Eviction policy', value: 'noeviction' }] },
      { key: 'worker', status: 'healthy', detail: 'Heartbeat 4 s ago · 2 failed · 3 waiting across 5 queues', latencyMs: null, facts: [{ label: 'rab-email', value: '2 failed · 3 waiting · 0 active · 0 delayed' }] },
      { key: 'scheduler', status: 'degraded', detail: 'No BullMQ schedulers in Redis: scans are not being triggered.', latencyMs: null, facts: [{ label: 'Schedulers in Redis', value: '0' }] },
    ],
  };

  it('renders every indicator: label, status, detail and its numbers', async () => {
    routeGet(get, { '/admin/health/report': indicatorReport, '/admin/queues': queues });
    renderWithQuery(<HealthTab />);
    expect(await screen.findByText('Version 2.4.0 · Node v24.1.0 · up 3 h 2 min')).toBeTruthy();
    for (const label of ['API', 'Database', 'Redis', 'Worker', 'BullMQ schedulers']) expect(screen.getByText(label, { selector: 'summary > span' })).toBeTruthy();
    expect(screen.getByText('PostgreSQL 16 · 4 ms · 12 of 100 connections (12%)')).toBeTruthy();
    expect(screen.getByText('Redis 7.2.4 · 1.0 MB of 64.0 MB (2%) · 1 ms')).toBeTruthy();
    expect(screen.getByText('No BullMQ schedulers in Redis: scans are not being triggered.')).toBeTruthy();
    expect(screen.getAllByText('Degraded').length).toBeGreaterThan(0);
    const worker = screen.getByLabelText('Worker details');
    expect(within(worker).getByText('rab-email')).toBeTruthy();
    expect(within(worker).getByText('2 failed · 3 waiting · 0 active · 0 delayed')).toBeTruthy();
    expect(within(screen.getByLabelText('Database details')).getByText('12 of 100 (12%)')).toBeTruthy();
    expect(within(screen.getByLabelText('Redis details')).getByText('noeviction')).toBeTruthy();
  });

  it('Refresh asks for a live, audited check (?refresh=1); polling never sends it', async () => {
    routeGet(get, { '/admin/health/report': indicatorReport, '/admin/queues': queues });
    renderWithQuery(<HealthTab />);
    await screen.findByText('Version 2.4.0 · Node v24.1.0 · up 3 h 2 min');
    expect(get.mock.calls.filter(([u]: [string]) => u === '/admin/health/report').every(([, cfg]: [string, unknown]) => cfg === undefined)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(get).toHaveBeenCalledWith('/admin/health/report', { params: { refresh: '1' } }));
  });
});

describe('BUG-033: a card key or status the client does not list never crashes the tab', () => {
  const at = new Date().toISOString();

  it('the server upgrade card renders with its label, icon, status and detail', async () => {
    routeGet(get, {
      '/admin/health/report': { checkedAt: at, attention: 1, cards: [{ key: 'upgrade', status: 'warning', detail: 'Upgrade 2.4.0 → 2.5.0 · step 3 of 7', latencyMs: null }] },
      '/admin/queues': queues,
    });
    renderWithQuery(<HealthTab />);
    expect(await screen.findByText('Upgrade 2.4.0 → 2.5.0 · step 3 of 7')).toBeTruthy();
    const summary = screen.getByText('Upgrade', { selector: 'summary > span' }).closest('summary')!;
    expect(summary.querySelector('svg')).toBeTruthy();
    expect(within(summary).getByText('Warning')).toBeTruthy();
  });

  it('an unknown key renders a neutral icon and label, an unknown status a warning pill, with the card data', async () => {
    routeGet(get, {
      '/admin/health/report': {
        checkedAt: at,
        attention: 1,
        cards: [
          { key: 'database', status: 'healthy', detail: 'PostgreSQL · 4 ms', latencyMs: 4 },
          { key: 'futureCheck', status: 'paused', detail: 'A check this bundle predates · 7 ms', latencyMs: 7, facts: [{ label: 'Runs', value: '3' }] },
        ],
      },
      '/admin/queues': queues,
    });
    renderWithQuery(<HealthTab />);
    expect(await screen.findByText('A check this bundle predates · 7 ms')).toBeTruthy();
    expect(screen.getByText('PostgreSQL · 4 ms')).toBeTruthy();
    const summary = screen.getByText('Other check', { selector: 'summary > span' }).closest('summary')!;
    expect(summary.querySelector('svg')).toBeTruthy();
    const pill = within(summary).getByText('Unknown');
    expect(pill.className.split(/\s+/).sort()).toEqual(['ap-pill', 'ap-warn']);
    expect(screen.getByText('7 ms')).toBeTruthy();
    expect(within(screen.getByLabelText('Other check details')).getByText('3')).toBeTruthy();
  });

  it('a key or status named like an inherited property (toString / constructor) falls back too', async () => {
    routeGet(get, {
      '/admin/health/report': { checkedAt: at, attention: 1, cards: [{ key: 'toString', status: 'constructor', detail: 'Prototype-named card · 2 ms', latencyMs: 2 }] },
      '/admin/queues': queues,
    });
    renderWithQuery(<HealthTab />);
    expect(await screen.findByText('Prototype-named card · 2 ms')).toBeTruthy();
    const summary = screen.getByText('Other check', { selector: 'summary > span' }).closest('summary')!;
    expect(summary.querySelector('svg')).toBeTruthy();
    expect(within(summary).getByText('Unknown').className.split(/\s+/).sort()).toEqual(['ap-pill', 'ap-warn']);
  });
});
