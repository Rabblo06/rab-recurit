import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

import { api } from '../../shared/api';
import Users from './Users';
import UserDetailPanel from './UserDetailPanel';

jest.mock('../../shared/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
}));

// Deterministic presence (CI flake, 2026-11-13): the detail panel swaps its tab content inside
// `<AnimatePresence mode="wait">`, so the next tab (e.g. Assigned staff, and its GET
// /venue-managers/:id/staff) mounts only after the previous tab's exit animation has run in REAL
// time on animation frames. On a starved CI runner that wall-clock wait plus the renders outran
// waitFor's 1 s budget. These tests assert what the panel shows and which routes it calls, not
// motion, so presence is rendered synchronously here (the same passthrough as
// ProfileFeedback.spec.tsx / WelcomeOverlay.spec.tsx); every other framer-motion export is real.
// The product's animation is unchanged.
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  AnimatePresence: ({ children }: { children?: unknown }) => children,
}));
// A ceiling, not a wait: the panel test chains many role queries on a large DOM (its waits run on fake time, below).
jest.setTimeout(30_000);

const mockApi = api as unknown as { get: jest.Mock; post: jest.Mock };

/**
 * PHASE 12 / WEB-01 — `Users.tsx` mirrored each tab's derived rows into a
 * PARENT-owned `visibleRows` state via `onRows`, purely to feed... nothing:
 * that parent state was never read anywhere. The mirroring itself was the
 * bug — `const staff = data?.data ?? []` creates a brand-new array
 * reference on every render while `data` is still `undefined` (the entire
 * loading window), and `useEffect(() => onRows(visibleRows), [staff])`
 * treated that fresh reference as a real change every time, calling
 * `onRows` -> `setVisibleRows` in the parent -> re-render -> a fresh `[]`
 * again -> effect fires again, forever, until React's own
 * "Maximum update depth exceeded" safety net trips. These tests prove the
 * fix (removing the dead mirrored state) holds across every state a real
 * query can be in, using genuinely controllable/delayed promises — not a
 * single-render smoke test.
 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const EMPTY_JOB_ROLES = { data: [] as Array<{ id: string; name: string }> };

function staffRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 's1',
    staffRef: 'S-0001',
    email: 'alice@example.test',
    firstName: 'Alice',
    lastName: 'Example',
    phone: null,
    employmentStatus: 'active',
    startDate: null,
    defaultPayRatePence: 0,
    createdAt: new Date().toISOString(),
    accountStatus: 'active',
    invitationStatus: null,
    mustResetPassword: false,
    pendingInvite: null,
    ...overrides,
  };
}

function managerRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'm1',
    email: 'bob@example.test',
    firstName: 'Bob',
    lastName: 'Manager',
    phone: null,
    type: 'internal',
    jobTitle: null,
    createdAt: new Date().toISOString(),
    accountStatus: 'active',
    invitationStatus: null,
    mustResetPassword: false,
    pendingInvite: null,
    ...overrides,
  };
}

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/users']}>
        <Users />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { qc, ...utils };
}

// Suppresses nothing by default — a real "Maximum update depth exceeded"
// throw from React surfaces as a console.error AND (in React 18) can also
// reject the render outright; we assert on the console spy directly so a
// regression is a hard test failure, not just noisy test output.
function watchConsoleError() {
  const calls: unknown[][] = [];
  const spy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { calls.push(args); });
  return { spy, calls, hasLoopError: () => calls.some((args) => String(args[0]).includes('Maximum update depth exceeded')) };
}

describe('Users — WEB-01 render-loop regression', () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.post.mockReset();
  });

  describe('Staff tab (default)', () => {
    it('1: initial loading state renders without a loop while /staff is pending', async () => {
      const console_ = watchConsoleError();
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') return new Promise(() => {}); // never resolves
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      mount();
      await act(async () => { await Promise.resolve(); });

      expect(console_.hasLoopError()).toBe(false);
      console_.spy.mockRestore();
    });

    it('2: a delayed successful response with real rows resolves cleanly, no loop, no duplicate requests', async () => {
      const console_ = watchConsoleError();
      const staffDeferred = deferred<{ data: unknown }>();
      let staffCallCount = 0;
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') { staffCallCount += 1; return staffDeferred.promise; }
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      mount();
      await act(async () => { await Promise.resolve(); });
      staffDeferred.resolve({ data: { data: [staffRow()], total: 1 } });
      await waitFor(() => expect(screen.getByText('Alice Example')).toBeInTheDocument());

      expect(console_.hasLoopError()).toBe(false);
      expect(staffCallCount).toBe(1);
      console_.spy.mockRestore();
    });

    it('3: a delayed EMPTY successful response resolves cleanly, no loop — this is the exact reference-instability case (data?.data ?? [])', async () => {
      const console_ = watchConsoleError();
      const staffDeferred = deferred<{ data: unknown }>();
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') return staffDeferred.promise;
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      mount();
      await act(async () => { await Promise.resolve(); });
      staffDeferred.resolve({ data: { data: [], total: 0 } });
      await waitFor(() => expect(screen.getByText('Your team starts here')).toBeInTheDocument());

      expect(console_.hasLoopError()).toBe(false);
      console_.spy.mockRestore();
    });

    it('4/5: a delayed error, then a retry that succeeds, both resolve cleanly with no loop', async () => {
      const console_ = watchConsoleError();
      const staffDeferred = deferred<{ data: unknown }>();
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') return staffDeferred.promise;
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      const { qc } = mount();
      await act(async () => { await Promise.resolve(); });
      staffDeferred.reject(new Error('network error'));
      await act(async () => { await staffDeferred.promise.catch(() => undefined); });

      expect(console_.hasLoopError()).toBe(false);

      // Retry: a fresh successful response for the same query key.
      // `refetchQueries()`'s own returned promise only resolves once the
      // refetch completes, and the refetch can't complete until
      // `retryDeferred` is resolved below — so it's deliberately not
      // awaited here (fire-and-forget), or awaiting it would deadlock the
      // test against itself.
      const retryDeferred = deferred<{ data: unknown }>();
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') return retryDeferred.promise;
        return Promise.reject(new Error(`unexpected ${url}`));
      });
      act(() => { void qc.refetchQueries({ queryKey: ['staff'] }); });
      await act(async () => { await Promise.resolve(); });
      act(() => { retryDeferred.resolve({ data: { data: [staffRow()], total: 1 } }); });
      await waitFor(() => expect(screen.getByText('Alice Example')).toBeInTheDocument());

      expect(console_.hasLoopError()).toBe(false);
      console_.spy.mockRestore();
    });

    it('7: a rerender triggered by unrelated parent state (switching tab and back) does not reintroduce a loop', async () => {
      const console_ = watchConsoleError();
      mockApi.get.mockImplementation((url: string) => {
        // The Managers roster tab is the CEO's; these render-loop tests exercise it as a CEO.
        if (url === '/auth/me') return Promise.resolve({ data: { roles: ['ceo'], isPlatformAdmin: false } });
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') return Promise.resolve({ data: { data: [staffRow()], total: 1 } });
        if (url === '/managers') return Promise.resolve({ data: { data: [managerRow()], total: 1 } });
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      mount();
      await waitFor(() => expect(screen.getByText('Alice Example')).toBeInTheDocument());

      await userEvent.click(screen.getByRole('button', { name: /^Managers/ }));
      await waitFor(() => expect(screen.getByText('Bob Manager')).toBeInTheDocument());
      await userEvent.click(screen.getByRole('button', { name: /^Staff/ }));
      await waitFor(() => expect(screen.getByText('Alice Example')).toBeInTheDocument());

      expect(console_.hasLoopError()).toBe(false);
      console_.spy.mockRestore();
    });

    it('8/11: an explicit refetch does not multiply callback/API invocations unboundedly', async () => {
      const console_ = watchConsoleError();
      let staffCallCount = 0;
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') { staffCallCount += 1; return Promise.resolve({ data: { data: [staffRow()], total: 1 } }); }
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      const { qc } = mount();
      await waitFor(() => expect(screen.getByText('Alice Example')).toBeInTheDocument());
      const afterFirstLoad = staffCallCount;

      await act(async () => { await qc.invalidateQueries({ queryKey: ['staff'] }); });
      await waitFor(() => expect(staffCallCount).toBe(afterFirstLoad + 1));

      // Bounded: one invalidate -> exactly one more request, not a runaway series.
      await act(async () => { await Promise.resolve(); });
      expect(staffCallCount).toBe(afterFirstLoad + 1);
      expect(console_.hasLoopError()).toBe(false);
      console_.spy.mockRestore();
    });

    it('12: unmounting while a request is still pending produces no state-update-on-unmounted-component warning', async () => {
      const console_ = watchConsoleError();
      const staffDeferred = deferred<{ data: unknown }>();
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') return staffDeferred.promise;
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      const { unmount } = mount();
      await act(async () => { await Promise.resolve(); });
      unmount();
      staffDeferred.resolve({ data: { data: [staffRow()], total: 1 } });
      await act(async () => { await staffDeferred.promise.catch(() => undefined); });

      const hasUnmountWarning = console_.calls.some((args) =>
        String(args[0]).includes("Can't perform a React state update on an unmounted component") ||
        String(args[0]).includes('memory leak'),
      );
      expect(hasUnmountWarning).toBe(false);
      expect(console_.hasLoopError()).toBe(false);
      console_.spy.mockRestore();
    });
  });

  describe('Managers tab — independent root-cause verification, not a copy-paste assumption', () => {
    it('1-3: loading, delayed populated, and delayed empty responses all resolve without a loop', async () => {
      const console_ = watchConsoleError();
      const managersDeferred = deferred<{ data: unknown }>();
      mockApi.get.mockImplementation((url: string) => {
        // Staff is the default tab and mounts first — its own queries fire
        // regardless of which tab this test is targeting.
        // The Managers roster tab is the CEO's; these render-loop tests exercise it as a CEO.
        if (url === '/auth/me') return Promise.resolve({ data: { roles: ['ceo'], isPlatformAdmin: false } });
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') return new Promise(() => {});
        if (url === '/managers') return managersDeferred.promise;
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      mount();
      await waitFor(() => expect(screen.getByRole('button', { name: /^Managers/ })).toBeInTheDocument());
      await userEvent.click(screen.getByRole('button', { name: /^Managers/ }));
      await act(async () => { await Promise.resolve(); });
      expect(console_.hasLoopError()).toBe(false);

      managersDeferred.resolve({ data: { data: [], total: 0 } });
      await waitFor(() => expect(screen.getByText('No managers yet')).toBeInTheDocument());
      expect(console_.hasLoopError()).toBe(false);
      console_.spy.mockRestore();
    });

    it('4/5: a delayed error then a successful retry both resolve without a loop', async () => {
      const console_ = watchConsoleError();
      const first = deferred<{ data: unknown }>();
      mockApi.get.mockImplementation((url: string) => {
        // The Managers roster tab is the CEO's; these render-loop tests exercise it as a CEO.
        if (url === '/auth/me') return Promise.resolve({ data: { roles: ['ceo'], isPlatformAdmin: false } });
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') return new Promise(() => {});
        if (url === '/managers') return first.promise;
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      mount();
      await waitFor(() => expect(screen.getByRole('button', { name: /^Managers/ })).toBeInTheDocument());
      await userEvent.click(screen.getByRole('button', { name: /^Managers/ }));
      await act(async () => { await Promise.resolve(); });
      first.reject(new Error('network error'));
      await act(async () => { await first.promise.catch(() => undefined); });
      expect(console_.hasLoopError()).toBe(false);
      console_.spy.mockRestore();
    });

    it('6: a populated response renders the expected row', async () => {
      mockApi.get.mockImplementation((url: string) => {
        // The Managers roster tab is the CEO's; these render-loop tests exercise it as a CEO.
        if (url === '/auth/me') return Promise.resolve({ data: { roles: ['ceo'], isPlatformAdmin: false } });
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') return new Promise(() => {});
        if (url === '/managers') return Promise.resolve({ data: { data: [managerRow()], total: 1 } });
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      mount();
      await waitFor(() => expect(screen.getByRole('button', { name: /^Managers/ })).toBeInTheDocument());
      await userEvent.click(screen.getByRole('button', { name: /^Managers/ }));
      await waitFor(() => expect(screen.getByText('Bob Manager')).toBeInTheDocument());
    });

  });

  describe('Part 2 — background invitation poll must not block row clicks', () => {
    it('a same-params background refetch (the invitation poll) never applies table-loading, so rows stay clickable throughout', async () => {
      let staffCallCount = 0;
      const refetchDeferred = deferred<{ data: unknown }>();
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') {
          staffCallCount += 1;
          if (staffCallCount === 1) {
            return Promise.resolve({ data: { data: [staffRow({ invitationStatus: 'queued' })], total: 1 } });
          }
          return refetchDeferred.promise; // the simulated poll tick — stays pending so we can inspect mid-fetch state
        }
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      const { qc } = mount();
      await waitFor(() => expect(screen.getByText('Alice Example')).toBeInTheDocument());
      expect(document.querySelector('.table-container.table-loading')).toBeNull();

      // Same query key, same params — exactly what a background re-read of the
      // page (the bulk-invite settling poll, or the visible-tab catch-up) does;
      // `isFetching` is true for its duration even though nothing the user asked for changed.
      act(() => { void qc.refetchQueries({ queryKey: ['staff'] }); });
      await act(async () => { await Promise.resolve(); });
      expect(staffCallCount).toBe(2);

      // Mid-poll: the table must not be dimmed/blocked, and the row must
      // still be clickable (pointer-events: none from `.table-loading`
      // would make this element fail to receive the click in a real browser).
      expect(document.querySelector('.table-container.table-loading')).toBeNull();
      await userEvent.click(screen.getByText('Alice Example'));

      act(() => { refetchDeferred.resolve({ data: { data: [staffRow({ invitationStatus: 'queued' })], total: 1 } }); });
      await act(async () => { await refetchDeferred.promise; });
      expect(document.querySelector('.table-container.table-loading')).toBeNull();
    });

    it('a genuine params change (search) DOES apply table-loading while the new result is in flight', async () => {
      let staffCallCount = 0;
      const searchDeferred = deferred<{ data: unknown }>();
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') {
          staffCallCount += 1;
          if (staffCallCount === 1) {
            return Promise.resolve({ data: { data: [staffRow()], total: 1 } });
          }
          return searchDeferred.promise; // the search-triggered fetch — held pending deliberately
        }
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      mount();
      await waitFor(() => expect(screen.getByText('Alice Example')).toBeInTheDocument());
      expect(document.querySelector('.table-container.table-loading')).toBeNull();

      // One single change (not per-keystroke) — this input has no debounce
      // of its own, so each keystroke is its own params change; firing the
      // whole value in one event keeps this test's "exactly one new fetch"
      // assertion meaningful rather than racing multiple stale requests.
      fireEvent.change(screen.getByPlaceholderText('Search...'), { target: { value: 'ali' } });
      await waitFor(() => expect(staffCallCount).toBe(2));

      // A real, user-driven filter change — rows may reorder, so the brief
      // dim/block is expected here, unlike the background poll above.
      expect(document.querySelector('.table-container.table-loading')).not.toBeNull();

      act(() => { searchDeferred.resolve({ data: { data: [staffRow()], total: 1 } }); });
      await act(async () => { await searchDeferred.promise; });
      await waitFor(() => expect(document.querySelector('.table-container.table-loading')).toBeNull());
    });
  });

  describe('Managers tab regression guard', () => {
    it('9/10: does not throw "Maximum update depth exceeded" even under a long artificial delay', async () => {
      const console_ = watchConsoleError();
      const slow = deferred<{ data: unknown }>();
      mockApi.get.mockImplementation((url: string) => {
        // The Managers roster tab is the CEO's; these render-loop tests exercise it as a CEO.
        if (url === '/auth/me') return Promise.resolve({ data: { roles: ['ceo'], isPlatformAdmin: false } });
        if (url === '/job-roles') return Promise.resolve({ data: EMPTY_JOB_ROLES.data });
        if (url === '/staff') return new Promise(() => {});
        if (url === '/managers') return slow.promise;
        return Promise.reject(new Error(`unexpected ${url}`));
      });

      mount();
      await waitFor(() => expect(screen.getByRole('button', { name: /^Managers/ })).toBeInTheDocument());
      await userEvent.click(screen.getByRole('button', { name: /^Managers/ }));
      // Several macrotask/microtask turns with the query still pending —
      // this is exactly the window the old code looped in.
      for (let i = 0; i < 10; i++) {
        // eslint-disable-next-line no-await-in-loop
        await act(async () => { await Promise.resolve(); });
      }
      expect(console_.hasLoopError()).toBe(false);
      slow.resolve({ data: { data: [], total: 0 } });
      await act(async () => { await slow.promise; });
      console_.spy.mockRestore();
    });
  });
});

/**
 * Recurring 403 report (2026-10-15): a failed list must never read as a confirmed "Staff · 0", a permanent refusal is
 * explained (not retried forever), and staff creation is not offered when the server refused the list.
 */
describe('Users — failed lists are explained, never shown as zero', () => {
  const me = { roles: ['ceo'], isPlatformAdmin: true };
  const fail = (status: number) => Promise.reject({ response: { status, data: { message: 'x' } } });
  function serve(staff: () => Promise<unknown>) {
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/auth/me') return Promise.resolve({ data: me });
      if (url === '/job-roles') return Promise.resolve(EMPTY_JOB_ROLES);
      if (url === '/staff') return staff();
      if (url === '/managers') return Promise.resolve({ data: { data: [], total: 0 } });
      return Promise.resolve({ data: [] });
    });
  }
  const staffTabLabel = () => screen.getAllByRole('button').find((b) => /^Staff/.test(b.textContent ?? ''))!.textContent;
  const staffCalls = () => mockApi.get.mock.calls.filter(([u]) => u === '/staff').length;

  beforeEach(() => mockApi.get.mockReset());

  it('403: says permission is missing, shows no count, offers no New staff, and does not retry', async () => {
    serve(() => fail(403));
    mount();
    expect(await screen.findByText('You don’t have permission to view these records.')).toBeInTheDocument();
    expect(staffTabLabel()).toBe('Staff');
    // Offered only until the server's refusal of the list is known (both list queries settle independently).
    await waitFor(() => expect(screen.queryByRole('button', { name: /New staff/ })).toBeNull());
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    const calls = staffCalls();
    await act(async () => { await new Promise((r) => setTimeout(r, 1500)); });
    expect(staffCalls()).toBe(calls);
  });

  it('404: says no operational workspace is available, with no count and no retry', async () => {
    serve(() => fail(404));
    mount();
    expect(await screen.findByText('No operational workspace is available for your account yet.')).toBeInTheDocument();
    expect(staffTabLabel()).toBe('Staff');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a temporary server error offers Retry and still shows no count', async () => {
    serve(() => fail(503));
    mount();
    expect(await screen.findByRole('button', { name: 'Retry' }, { timeout: 8000 })).toBeInTheDocument();
    expect(screen.getByText('We couldn’t load these records.')).toBeInTheDocument();
    expect(staffTabLabel()).toBe('Staff');
  }, 15000);

  it('a genuinely empty list (200) shows the confirmed count 0 and the New staff action', async () => {
    serve(() => Promise.resolve({ data: { data: [], total: 0 } }));
    mount();
    await waitFor(() => expect(staffTabLabel()).toBe('Staff · 0'));
    expect(screen.getByRole('button', { name: /New staff/ })).toBeInTheDocument();
  });
});

describe('Users — a Manager sees and adds only their own Venue Managers', () => {
  function serve(me: { roles: string[]; isPlatformAdmin: boolean }, capabilities: Record<string, boolean>) {
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/auth/me') return Promise.resolve({ data: me });
      if (url === '/auth/capabilities') return Promise.resolve({ data: capabilities });
      if (url === '/job-roles') return Promise.resolve(EMPTY_JOB_ROLES);
      if (url === '/staff') return Promise.resolve({ data: { data: [], total: 0 } });
      if (url === '/venue-managers') {
        return Promise.resolve({ data: { data: [{ ...managerRow({ id: 'vm1', firstName: 'Venue', lastName: 'Test 3', type: 'venue' }), venues: [{ id: 'v1', name: 'Venue Test 3' }] }], total: 1 } });
      }
      if (url === '/venue-managers/vm1/staff') return Promise.resolve({ data: [] });
      if (url === '/venue-managers/vm1') {
        return Promise.resolve({ data: { ...managerRow({ id: 'vm1', firstName: 'Venue', lastName: 'Test 3', type: 'venue', email: 'venutest3@example.test', avatarKey: null }), venues: [{ id: 'v1', name: 'Venue Test 3' }] } });
      }
      if (url === '/managers') return Promise.reject({ response: { status: 403, data: { message: 'forbidden' } } });
      return Promise.resolve({ data: [] });
    });
  }
  const managerCalls = () => mockApi.get.mock.calls.filter(([u]) => u === '/managers').length;

  beforeEach(() => mockApi.get.mockReset());
  afterEach(() => jest.useRealTimers());

  it('with venue_manager.create: a "Venue managers" tab lists GET /venue-managers rows with their venue, offers "New venue manager", and never calls the CEO-only /managers', async () => {
    serve({ roles: ['manager'], isPlatformAdmin: false }, { 'venue_manager.create': true });
    mount();
    const tab = await screen.findByRole('button', { name: /^Venue managers/ });
    await waitFor(() => expect(tab.textContent).toBe('Venue managers · 1'));
    await userEvent.click(tab);
    expect(await screen.findByText('Venue Test 3', { selector: 'td' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /New venue manager/ })).toBeInTheDocument();
    expect(screen.queryByText('You don’t have permission to view these records.')).toBeNull();
    expect(managerCalls()).toBe(0);
  });

  it('clicking a Venue Manager opens the reference panel (Overview, Timeline, Email, More → Notes / Assigned staff; Add Staff on that tab) backed only by /venue-managers routes', async () => {
    serve({ roles: ['manager'], isPlatformAdmin: false }, { 'venue_manager.create': true });
    // Fake time: every findBy / waitFor below advances Jest's clock instead of spending a 1 s wall-clock budget, so a
    // starved runner (CPU, not the app) can no longer time a wait out. Everything awaited is a mocked promise.
    jest.useFakeTimers();
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    // The panel is mounted by the app shell (Layout), next to the page.
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/users']}>
          <Users />
          <UserDetailPanel />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await user.click(await screen.findByRole('button', { name: /^Venue managers/ }));
    await user.click(await screen.findByRole('button', { name: /Venue Test 3$/ }));
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/venue-managers/vm1'));
    for (const tab of [/Overview/, /Timeline/, /Email/]) expect(await screen.findByRole('tab', { name: tab })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /2 More/ })).toHaveAttribute('aria-haspopup', 'menu');
    expect(screen.queryByRole('tab', { name: /^Notes$/ })).toBeNull();
    expect(screen.getAllByText('Venue').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Venue Test 3').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Change photo' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Send Email/ }).length).toBeGreaterThan(0);
    await user.click(screen.getByRole('tab', { name: /Timeline/ }));
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/venue-managers/vm1/timeline'));
    await user.click(screen.getByRole('button', { name: /2 More/ }));
    await user.click(screen.getByRole('menuitem', { name: /Assigned staff/ }));
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/venue-managers/vm1/staff'));
    expect(screen.getByRole('button', { name: /Add Staff/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Send Email/ })).toBeNull();
    expect(managerCalls()).toBe(0);
    expect(mockApi.get.mock.calls.some(([u]) => String(u).startsWith('/managers/'))).toBe(false);
  });

  it('without venue_manager.create and without the CEO role: no managers tab at all (no 403 screen to land on)', async () => {
    serve({ roles: ['manager'], isPlatformAdmin: false }, { 'venue_manager.create': false });
    mount();
    await screen.findByRole('button', { name: /^Staff/ });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByRole('button', { name: /^(Managers|Venue managers)/ })).toBeNull();
    expect(managerCalls()).toBe(0);
  });
});

/**
 * 2026-10-20: the workspace Venue Managers tab supports selection like Staff — accessible checkboxes, select-all for the
 * visible page (with indeterminate state), white selected rows, and bulk actions that only ever carry Venue Manager ids.
 */
describe('Users — Venue Managers tab selection', () => {
  const vm = (id: string, accountStatus: string) => ({ id, email: `${id}@example.test`, firstName: 'VM', lastName: id, accountStatus, invitationStatus: null, pendingInvite: null, createdAt: '2026-10-16T00:00:00Z', venues: [{ id: 'v1', name: 'Venue Test 3' }] });
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/auth/me') return Promise.resolve({ data: { roles: ['manager'], isPlatformAdmin: false } });
      if (url === '/auth/capabilities') return Promise.resolve({ data: { 'venue_manager.create': true, 'staff.deactivate': true } });
      if (url === '/job-roles') return Promise.resolve(EMPTY_JOB_ROLES);
      if (url === '/staff') return Promise.resolve({ data: { data: [], total: 0 } });
      if (url === '/venue-managers') return Promise.resolve({ data: { data: [vm('vm-a', 'active'), vm('vm-b', 'invite_expired')], total: 2 } });
      return Promise.resolve({ data: [] });
    });
  });

  it('selects individually and all-on-page, shows "Selected: 2", and Send Email carries only Venue Manager ids', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /^Venue managers/ }));
    const one = await screen.findByRole('checkbox', { name: 'Select VM vm-a' });
    fireEvent.click(one);
    const all = screen.getByRole('checkbox', { name: 'Select all venue managers on this page' }) as HTMLInputElement;
    expect(all.indeterminate).toBe(true);
    expect(one.closest('tr')).toHaveClass('row-selected');
    fireEvent.click(all);
    expect(all.checked).toBe(true);
    const bar = await screen.findByRole('toolbar', { name: 'Bulk actions for selected records' });
    await waitFor(() => expect(bar).toHaveTextContent('Selected: 2')); // the count tweens 1 → 2

    const heard: unknown[] = [];
    const listener = (e: Event) => heard.push((e as CustomEvent).detail);
    document.addEventListener('open-bulk-email', listener);
    fireEvent.click(within(bar).getByRole('button', { name: 'Send Email' }));
    document.removeEventListener('open-bulk-email', listener);
    expect(heard).toEqual([{ role: 'venueManager', userIds: ['vm-a', 'vm-b'], names: ['VM vm-a', 'VM vm-b'] }]);
  });

  it('ticking a checkbox never opens the detail panel, and switching tabs clears the selection', async () => {
    const opened = jest.fn();
    document.addEventListener('open-user-detail', opened);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /^Venue managers/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select VM vm-a' }));
    expect(opened).not.toHaveBeenCalled();
    expect(await screen.findByRole('toolbar', { name: 'Bulk actions for selected records' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Staff/ }));
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Bulk actions for selected records' })).toBeNull());
    document.removeEventListener('open-user-detail', opened);
  });
});

describe('Users — Phase C1 invitation settling (pending rows only, bounded backoff)', () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.post.mockReset();
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5); // jitter factor exactly 1
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
  const tick = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  const calls = (url: string) => mockApi.get.mock.calls.filter(([u]: [string]) => u === url).length;

  it('polls only the pending row\'s own record (2 → 4 → 8 → 15 s), never the whole page, and settles the row in place', async () => {
    let detail = 0;
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/job-roles') return Promise.resolve({ data: [] });
      if (url === '/staff') return Promise.resolve({ data: { data: [staffRow({ id: 's1', accountStatus: 'invited', invitationStatus: 'queued' }), staffRow({ id: 's2', firstName: 'Bea', email: 'bea@example.test' })], total: 2 } });
      if (url === '/staff/s1') {
        detail += 1;
        return Promise.resolve({ data: staffRow({ id: 's1', accountStatus: 'invited', invitationStatus: detail < 4 ? 'queued' : 'pending', pendingInvite: detail < 4 ? null : { sendNumber: 1 } }) });
      }
      return Promise.resolve({ data: { data: [], total: 0 } });
    });
    const { qc } = mount();
    await tick(20);
    expect(screen.getByText('Invitation queued')).toBeInTheDocument();
    const listCalls = calls('/staff');
    await tick(1_800);
    expect(calls('/staff/s1')).toBe(0);
    await tick(300); // ≈ 2.1 s
    expect(calls('/staff/s1')).toBe(1);
    await tick(3_800); // ≈ 5.9 s
    expect(calls('/staff/s1')).toBe(1);
    await tick(300); // ≈ 6.2 s
    expect(calls('/staff/s1')).toBe(2);
    await tick(7_900); // ≈ 14.1 s
    expect(calls('/staff/s1')).toBe(3);
    await tick(14_800); // ≈ 28.9 s
    expect(calls('/staff/s1')).toBe(3);
    await tick(300); // ≈ 29.2 s: the fourth poll answers "pending"
    expect(calls('/staff/s1')).toBe(4);
    await tick(50); // the in-place row update is published on the next notify tick
    // The status pill reads "Pending" once the invitation is out (the n/3 counter left the list in the new UI).
    const aliceRow = screen.getByText('alice@example.test').closest('tr') as HTMLElement;
    expect(within(aliceRow).getByText('Pending')).toBeInTheDocument();
    expect(within(aliceRow).queryByText('Invitation queued')).toBeNull();
    await tick(120_000);
    expect(calls('/staff/s1')).toBe(4); // settled: polling stops
    expect(calls('/staff')).toBe(listCalls); // the page itself was never re-polled
    expect(calls('/staff/s2')).toBe(0); // a settled row is never polled
    qc.clear();
  });

  it('stops after 3 minutes even if the invitation never settles', async () => {
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/job-roles') return Promise.resolve({ data: [] });
      if (url === '/staff') return Promise.resolve({ data: { data: [staffRow({ id: 's1', accountStatus: 'invited', invitationStatus: 'sending' })], total: 1 } });
      if (url === '/staff/s1') return Promise.resolve({ data: staffRow({ id: 's1', accountStatus: 'invited', invitationStatus: 'sending' }) });
      return Promise.resolve({ data: { data: [], total: 0 } });
    });
    const { qc } = mount();
    await tick(20);
    await tick(200_000);
    const atWindowEnd = calls('/staff/s1');
    expect(atWindowEnd).toBeGreaterThan(3);
    expect(atWindowEnd).toBeLessThanOrEqual(15); // 2, 6, 14, then every 15 s up to the 3-minute mark
    await tick(600_000);
    expect(calls('/staff/s1')).toBe(atWindowEnd);
    qc.clear();
  });

  it('many pending rows: one page request per step instead of one request per row (bounded)', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => staffRow({ id: `p${i}`, firstName: `P${i}`, email: `p${i}@example.test`, accountStatus: 'invited', invitationStatus: 'queued' }));
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/job-roles') return Promise.resolve({ data: [] });
      if (url === '/staff') return Promise.resolve({ data: { data: rows, total: rows.length } });
      return Promise.resolve({ data: staffRow() });
    });
    const { qc } = mount();
    await tick(20);
    const listCalls = calls('/staff');
    await tick(6_200);
    expect(calls('/staff')).toBe(listCalls + 2); // at 2 s and 6 s
    expect(mockApi.get.mock.calls.filter(([u]: [string]) => /^\/staff\/p\d+$/.test(u))).toHaveLength(0);
    qc.clear();
  });
});

/**
 * Bulk Send Email needs the edit-level permission the server enforces (owner decision batch 13): `staff.edit` for Staff,
 * `manager.manage` for Managers. A view-only role must not be offered an action that can only answer 403.
 */
describe('Users — bulk Send Email follows the server permission', () => {
  function serve(me: { roles: string[]; isPlatformAdmin: boolean }, capabilities: Record<string, boolean>) {
    mockApi.get.mockReset();
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/auth/me') return Promise.resolve({ data: me });
      if (url === '/auth/capabilities') return Promise.resolve({ data: capabilities });
      if (url === '/job-roles') return Promise.resolve(EMPTY_JOB_ROLES);
      if (url === '/staff') return Promise.resolve({ data: { data: [staffRow()], total: 1 } });
      if (url === '/managers') return Promise.resolve({ data: { data: [managerRow()], total: 1 } });
      return Promise.resolve({ data: [] });
    });
  }
  const bar = () => screen.findByRole('toolbar', { name: 'Bulk actions for selected records' });
  const offered = (toolbar: HTMLElement) =>
    [...within(toolbar).queryAllByRole('button'), ...screen.queryAllByRole('menuitem')].some((el) => /Send Email/.test(el.textContent ?? ''));

  it('Staff: a view-only role (staff.view, no staff.edit) is not offered Send Email', async () => {
    // staff.deactivate is granted so the bar visibly reacts once capabilities have loaded (Activate appears): the
    // assertion below is then made against the loaded permissions, not the empty first render.
    serve({ roles: ['manager'], isPlatformAdmin: false }, { 'staff.view': true, 'staff.edit': false, 'staff.deactivate': true });
    mount();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Alice Example' }));
    const toolbar = await bar();
    expect(await within(toolbar).findByRole('button', { name: 'Activate' })).toBeInTheDocument();
    expect(offered(toolbar)).toBe(false);
  });

  it('Staff: with staff.edit, Send Email is offered and carries the selected staff id', async () => {
    serve({ roles: ['manager'], isPlatformAdmin: false }, { 'staff.view': true, 'staff.edit': true });
    mount();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Alice Example' }));
    const toolbar = await bar();
    const heard: unknown[] = [];
    const listener = (e: Event) => heard.push((e as CustomEvent).detail);
    document.addEventListener('open-bulk-email', listener);
    fireEvent.click(await within(toolbar).findByRole('button', { name: 'Send Email' }));
    document.removeEventListener('open-bulk-email', listener);
    expect(heard).toEqual([{ role: 'staff', userIds: ['s1'], names: ['Alice Example'] }]);
  });

  it('Managers: a CEO without manager.manage is not offered Send Email; with it, it is', async () => {
    // staff.deactivate is granted only as a visible signal: the Staff bar's Activate proves the capabilities answer has
    // reached the page before the Managers assertion (a capability-dependent element, not a timer).
    serve({ roles: ['ceo'], isPlatformAdmin: false }, { 'manager.manage': false, 'staff.deactivate': true });
    const first = mount();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Alice Example' }));
    expect(await within(await bar()).findByRole('button', { name: 'Activate' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Managers/ })); // switching tabs clears the selection
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bob Manager' }));
    expect(offered(await bar())).toBe(false);
    first.unmount();

    serve({ roles: ['ceo'], isPlatformAdmin: false }, { 'manager.manage': true });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /^Managers/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bob Manager' }));
    expect(await within(await bar()).findByRole('button', { name: 'Send Email' })).toBeInTheDocument();
  });
});
