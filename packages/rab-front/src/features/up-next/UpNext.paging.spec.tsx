import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import UpNext from './UpNext';
import { londonDate } from './upNextModel';
import { api } from '../../shared/api';
import { MAX_PAGE_SIZE, MAX_WALK_PAGES } from '../../shared/table-toolbar/pagination';

/**
 * BUG-007: Up next read the first 100 rows of each queue and judged the queue from them, so a gap, an urgent offer or a
 * pending venue request past row 100 was never shown ("Nothing needs immediate attention", "You're up to date").
 * WB4 (owner, 2026-12-19, "fetch on open now"): the payroll month is read when Up next opens, not every 60 s.
 */
jest.mock('../../shared/api', () => ({ api: { get: jest.fn() } }));
const get = api.get as jest.Mock;

const SCOPE = 'account-a:workspace-a';
const ShiftTimeline = () => null;
const isPayrollApprovable = (row: { stage: string; payrollRecordId: string | null; ownHours: boolean }) =>
  row.stage === 'ready' && !!row.payrollRecordId && !row.ownHours;
const hours = (h: number) => new Date(Date.now() + h * 3600000).toISOString();

type Lists = Partial<Record<'/shifts' | '/offers' | '/shifts/requests' | '/venues', unknown[]>>;
/** A server that pages like the real list endpoints: `page`/`limit`, `{ data, total }`, never more than 200 a page. */
function serve(lists: Lists, caps: Record<string, boolean>, payroll: unknown[] = []) {
  get.mockImplementation(async (path: string, config?: { params?: Record<string, unknown> }) => {
    if (path === '/auth/capabilities') return { data: caps };
    if (path === '/payroll/period') return { data: { rows: payroll } };
    const all = lists[path as keyof Lists] ?? [];
    const limit = Number(config?.params?.limit ?? 50);
    const page = Number(config?.params?.page ?? 1);
    if (limit > MAX_PAGE_SIZE) throw { response: { status: 400 }, message: 'limit too large' };
    return { data: { data: all.slice((page - 1) * limit, page * limit), total: all.length } };
  });
}
const calls = (path: string) => get.mock.calls.filter(([p]) => p === path);

const filledShift = (i: number) => ({
  id: `filled-${i}`,
  status: 'fully_filled',
  startsAt: hours(1 + i / 100),
  endsAt: hours(2 + i / 100),
  requiredCount: 2,
  filledCount: 2,
  venueName: `Filled venue ${i}`,
});
const gapShift = { id: 'gap', status: 'open', startsAt: hours(5), endsAt: hours(9), requiredCount: 3, filledCount: 1, venueName: 'Late gap venue' };
const expiredOffer = (i: number) => ({ id: `expired-${i}`, staffName: `Expired ${i}`, status: 'staff_accepted', expiresAt: hours(-1) });
const urgentOffer = { id: 'urgent', staffName: 'Urgent staff', venueName: 'Test venue', status: 'staff_accepted', expiresAt: hours(1) };

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const view = (q: QueryClient) => (
  <QueryClientProvider client={q}>
    <MemoryRouter>
      <UpNext scope={SCOPE} composer={null} ShiftTimeline={ShiftTimeline} isPayrollApprovable={isPayrollApprovable} />
    </MemoryRouter>
  </QueryClientProvider>
);
const schedule = { 'schedule.view': true, 'offer.confirm': true };

beforeEach(() => {
  get.mockReset();
  jest.useRealTimers();
});

test('101 rows: the gap and the urgent offer at row 101 are shown, not "nothing needs attention"', async () => {
  serve(
    {
      '/shifts': [...Array.from({ length: 100 }, (_, i) => filledShift(i)), gapShift],
      '/offers': [...Array.from({ length: 100 }, (_, i) => expiredOffer(i)), urgentOffer],
    },
    schedule,
  );
  render(view(client()));
  expect(await screen.findByText('Late gap venue')).toBeInTheDocument();
  expect(screen.getAllByText('Urgent staff').length).toBeGreaterThan(0);
  expect(screen.queryByText(/Nothing needs immediate attention/)).not.toBeInTheDocument();
  expect(screen.queryByText(/You're up to date/)).not.toBeInTheDocument();
  // No list is read with the old 100-row cap, and none asks for more than the server's largest page.
  for (const [, config] of get.mock.calls.filter(([p]) => p !== '/auth/capabilities')) {
    expect(config?.params?.limit).toBe(MAX_PAGE_SIZE);
  }
});

test('exactly 100 rows: one request, and the 100th row is used', async () => {
  serve(
    {
      '/shifts': [...Array.from({ length: 99 }, (_, i) => filledShift(i)), gapShift],
      '/offers': [...Array.from({ length: 99 }, (_, i) => expiredOffer(i)), urgentOffer],
    },
    schedule,
  );
  render(view(client()));
  expect(await screen.findByText('Late gap venue')).toBeInTheDocument();
  expect(screen.getAllByText('Urgent staff').length).toBeGreaterThan(0);
  expect(calls('/shifts')).toHaveLength(1);
  expect(calls('/offers')).toHaveLength(1);
});

test('a full first page walks on: row 201 is read with page 2, and a page of exactly 200 stops there', async () => {
  serve(
    {
      '/shifts': [...Array.from({ length: 200 }, (_, i) => filledShift(i)), gapShift],
      '/offers': Array.from({ length: 200 }, (_, i) => expiredOffer(i)),
    },
    schedule,
  );
  render(view(client()));
  expect(await screen.findByText('Late gap venue')).toBeInTheDocument();
  expect(calls('/shifts').map(([, c]) => c.params.page)).toEqual([1, 2]);
  // 200 rows with total 200: no empty page 2 is requested, and all 200 expired offers leave the queue empty.
  expect(await screen.findByText(/You're up to date/)).toBeInTheDocument();
  expect(calls('/offers').map(([, c]) => c.params.page)).toEqual([1]);
});

test('venue requests past row 100 count: the earliest pending request at row 101 is listed', async () => {
  const request = (id: string, startsAt: string, venueName: string) => ({
    id,
    venueName,
    startsAt,
    status: 'pending_manager_approval',
    requiredCount: 1,
    selectedCount: 0,
  });
  serve(
    {
      '/shifts/requests': [
        ...Array.from({ length: 100 }, (_, i) => request(`r${i}`, hours(48 + i), `Later venue ${i}`)),
        request('earliest', hours(3), 'Earliest venue'),
      ],
    },
    { 'staffing_request.approve': true },
  );
  render(view(client()));
  expect(await screen.findByText('Earliest venue')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'View all venue requests' })).toBeInTheDocument();
});

test('empty queues: one request each, and each section says it is empty', async () => {
  serve({}, schedule);
  render(view(client()));
  expect(await screen.findByText(/No upcoming shifts to show/)).toBeInTheDocument();
  expect(await screen.findByText(/You're up to date/)).toBeInTheDocument();
  expect(screen.getByText(/Nothing needs immediate attention/)).toBeInTheDocument();
  expect(calls('/shifts')).toHaveLength(1);
  expect(calls('/offers')).toHaveLength(1);
});

const retryButtons = () => screen.findAllByRole('button', { name: 'Retry' });
const noFalseAllClear = () => {
  expect(screen.queryByText(/Nothing needs immediate attention/)).not.toBeInTheDocument();
  expect(screen.queryByText(/You're up to date/)).not.toBeInTheDocument();
  expect(screen.queryByText(/No upcoming shifts to show/)).not.toBeInTheDocument();
};
/** `serve(...)`, but `/shifts` and `/offers` page 2 answer with `failure` instead. */
function failPage2(failure: () => Promise<unknown>) {
  serve(
    {
      '/shifts': [...Array.from({ length: 200 }, (_, i) => filledShift(i)), gapShift],
      '/offers': [...Array.from({ length: 200 }, (_, i) => expiredOffer(i)), urgentOffer],
    },
    schedule,
  );
  const ok = get.getMockImplementation()!;
  get.mockImplementation(async (path: string, config?: { params?: Record<string, unknown> }) =>
    config?.params?.page === 2 ? failure() : ok(path, config),
  );
}

test.each([
  ['a 500', () => Promise.reject({ response: { status: 500 }, message: 'Unavailable' })],
  ['a 429', () => Promise.reject({ response: { status: 429, headers: { 'retry-after': '30' } }, message: 'Too many requests' })],
])('fail closed: %s on page 2 shows Retry, never a partial or "nothing to do" queue', async (_label, failure) => {
  failPage2(failure);
  render(view(client()));
  expect((await retryButtons()).length).toBeGreaterThan(0);
  noFalseAllClear();
  expect(screen.queryByText('Filled venue 0')).not.toBeInTheDocument();
});

test.each([
  ['{}', {}],
  ['null', null],
  ['an HTML page', '<!doctype html><html><body>Bad gateway</body></html>'],
])('fail closed: a 200 from /offers whose body is %s shows Retry, not "You\'re up to date"', async (_label, body) => {
  serve({}, schedule);
  const ok = get.getMockImplementation()!;
  get.mockImplementation(async (path: string, config?: { params?: Record<string, unknown> }) =>
    path === '/offers' ? { data: body } : ok(path, config),
  );
  render(view(client()));
  expect((await retryButtons()).length).toBeGreaterThan(0);
  expect(screen.queryByText(/You're up to date/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Nothing needs immediate attention/)).not.toBeInTheDocument();
});

test('fail closed: page 2 starting with page 1\'s last row (the list moved) shows Retry', async () => {
  const offers = [...Array.from({ length: 200 }, (_, i) => expiredOffer(i)), urgentOffer];
  serve({ '/offers': offers }, schedule);
  const ok = get.getMockImplementation()!;
  get.mockImplementation(async (path: string, config?: { params?: Record<string, unknown> }) =>
    path === '/offers' && config?.params?.page === 2
      ? { data: { data: [offers[199], urgentOffer], total: offers.length } }
      : ok(path, config),
  );
  render(view(client()));
  expect((await retryButtons()).length).toBeGreaterThan(0);
  expect(screen.queryByText(/You're up to date/)).not.toBeInTheDocument();
});

test('a list past the page cap is not retried (one walk of 200 pages, not two)', async () => {
  serve({}, schedule);
  const ok = get.getMockImplementation()!;
  get.mockImplementation(async (path: string, config?: { params?: Record<string, unknown> }) => {
    if (path !== '/offers') return ok(path, config);
    const page = Number(config?.params?.page);
    return { data: { data: Array.from({ length: MAX_PAGE_SIZE }, (_, i) => expiredOffer((page - 1) * MAX_PAGE_SIZE + i)) } };
  });
  // The app's own default: one retry for a failure that is not a 4xx.
  const q = new QueryClient({ defaultOptions: { queries: { retry: (failureCount) => failureCount < 1 } } });
  render(view(q));
  expect((await retryButtons()).length).toBeGreaterThan(0);
  expect(calls('/offers')).toHaveLength(MAX_WALK_PAGES);
});

const payrollCaps = { 'payroll.view': true, 'payroll.approve': true };
const readyRow = {
  attendanceId: 'att-1',
  payrollRecordId: 'pr-1',
  stage: 'ready',
  attendanceStatus: 'approved',
  staffName: 'Payroll person',
  venueName: 'Payroll venue',
  startsAt: hours(-30),
  ownHours: false,
};

test('WB4: the payroll month is read on open, and again on every reopen, even inside the 30 s cache window', async () => {
  serve({}, payrollCaps, [readyRow]);
  const q = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  const first = render(view(q));
  expect(await screen.findByText('Payroll person')).toBeInTheDocument();
  expect(calls('/payroll/period')).toHaveLength(1);
  expect(calls('/payroll/period')[0][1]).toEqual({ params: { month: londonDate(new Date()).slice(0, 7) } });
  first.unmount();
  render(view(q));
  await waitFor(() => expect(calls('/payroll/period')).toHaveLength(2));
});

test('WB4: an open Up next does not re-download the payroll month every 60 s (the shift poll still runs)', async () => {
  // Only the clocks are faked; React's scheduler and promise callbacks run as normal.
  jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'setImmediate', 'nextTick'] });
  serve({}, { ...payrollCaps, 'schedule.view': true }, [readyRow]);
  const q = client();
  render(view(q));
  // A few short steps: each lets a resolved read schedule (and then run) its render notification.
  for (let step = 0; step < 5; step++) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(100);
    });
  }
  expect(screen.getByText('Payroll person')).toBeInTheDocument();
  expect(calls('/payroll/period')).toHaveLength(1);
  const shiftReads = calls('/shifts').length;
  await act(async () => {
    await jest.advanceTimersByTimeAsync(5 * 60_000);
  });
  expect(calls('/payroll/period')).toHaveLength(1);
  expect(calls('/shifts').length).toBeGreaterThan(shiftReads);
});

test('denial: without payroll.view the payroll month is never requested, on open or reopen', async () => {
  serve({}, { 'payroll.approve': true, 'attendance.view': true });
  const q = client();
  const first = render(view(q));
  expect(await screen.findByText(/No staffing queues are available/)).toBeInTheDocument();
  first.unmount();
  render(view(q));
  expect(await screen.findByText(/No staffing queues are available/)).toBeInTheDocument();
  expect(calls('/payroll/period')).toHaveLength(0);
});
