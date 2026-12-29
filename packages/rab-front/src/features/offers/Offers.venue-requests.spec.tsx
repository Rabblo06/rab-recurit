import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

import { api } from '../../shared/api';
import Offers from './Offers';

/**
 * BUG-006: the Offers page used to fetch only the first 50 `GET /shifts/requests` and apply the shift-date filter in the
 * browser, so a venue request beyond the first 50 never appeared. Now the API filters and pages (keyset cursor), and the
 * page asks for the next page ("Load more venue requests") instead of dropping it.
 */
jest.mock('../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn() } }));
const get = api.get as jest.Mock;

interface Params { cursor?: string; shiftDateFrom?: string; shiftDateTo?: string; limit?: number; q?: string; status?: string }

const request = (id: string, venueName: string, startsAt: string) => ({
  id, status: 'pending_manager_approval', displayStatus: 'Pending approval', startsAt,
  endsAt: new Date(Date.parse(startsAt) + 4 * 3_600_000).toISOString(), selectedCount: 0, requiredCount: 1, venueName, roleName: 'Waiter',
});

/** `pages[cursor ?? ''] = { data, total, nextCursor }`; a missing page fails the request. */
function serve(pages: Record<string, { data: unknown[]; total: number; nextCursor: string | null } | Error>) {
  get.mockImplementation(async (url: string, config?: { params?: Params }) => {
    if (url === '/shifts/requests') {
      const page = pages[config?.params?.cursor ?? ''];
      if (!page || page instanceof Error) throw page ?? new Error('no such page');
      return { data: page };
    }
    return { data: { data: [], total: 0 } };
  });
}

const requestCalls = (): Params[] => get.mock.calls.filter(([u]: [string]) => u === '/shifts/requests').map(([, c]: [string, { params: Params }]) => c.params);

function mount(path = '/offers') {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}><Offers /></MemoryRouter>
    </QueryClientProvider>,
  );
}

const openButton = (venueName: string) => screen.findByRole('button', { name: `Open venue request for ${venueName}` });

beforeEach(() => get.mockReset());

it('sends the shift-date filter and an explicit page size to the API, and does not filter dates in the browser', async () => {
  // The server is the filter now: a row it returns is shown even if its date looks outside the range to the browser.
  serve({ '': { data: [request('r-1', 'Server Filtered Venue', '2031-01-01T10:00:00.000Z')], total: 1, nextCursor: null } });
  mount('/offers?shiftDateFrom=2030-03-01&shiftDateTo=2030-03-02');
  expect(await openButton('Server Filtered Venue')).toBeInTheDocument();
  expect(requestCalls()[0]).toEqual({ q: undefined, status: undefined, shiftDateFrom: '2030-03-01', shiftDateTo: '2030-03-02', limit: 50 });
  expect(requestCalls().every((p) => p.cursor === undefined)).toBe(true);
  expect(screen.getByText(/1 of 1 venue requests/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Load more venue requests' })).not.toBeInTheDocument();
});

it('a venue request beyond the first 50 is reached with "Load more", by cursor, with the same filters', async () => {
  const first = Array.from({ length: 50 }, (_, i) => request(`r-${i}`, `Venue ${i}`, '2030-03-01T10:00:00.000Z'));
  serve({
    '': { data: first, total: 51, nextCursor: 'CURSOR-1' },
    'CURSOR-1': { data: [request('r-50', 'Venue Fifty-One', '2030-03-02T10:00:00.000Z')], total: 51, nextCursor: null },
  });
  mount('/offers?shiftDateFrom=2030-03-01&shiftDateTo=2030-03-02');
  expect(await openButton('Venue 49')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Open venue request for Venue Fifty-One' })).not.toBeInTheDocument();
  expect(screen.getByText(/50 of 51 venue requests/)).toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Load more venue requests' }));
  expect(await openButton('Venue Fifty-One')).toBeInTheDocument();
  expect(requestCalls().find((p) => p.cursor === 'CURSOR-1')).toEqual({ q: undefined, status: undefined, shiftDateFrom: '2030-03-01', shiftDateTo: '2030-03-02', limit: 50, cursor: 'CURSOR-1' });
  // Every row of both pages is shown, once; the last page has no next cursor, so the button goes.
  expect(await screen.findByText(/51 of 51 venue requests/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Open venue request for Venue 0' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Load more venue requests' })).not.toBeInTheDocument();
});

it('a failed "Load more" keeps the rows already loaded and says so (never the whole-table error)', async () => {
  serve({
    '': { data: [request('r-1', 'Venue Kept', '2030-03-01T10:00:00.000Z')], total: 2, nextCursor: 'CURSOR-1' },
    'CURSOR-1': new Error('network'),
  });
  mount();
  expect(await openButton('Venue Kept')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Load more venue requests' }));
  expect(await screen.findByText('Could not load more venue requests.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Open venue request for Venue Kept' })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Load more venue requests' })).toBeEnabled());
});

it('a one-sided date range sends only that bound', async () => {
  serve({ '': { data: [request('r-1', 'Venue One', '2030-03-01T10:00:00.000Z')], total: 1, nextCursor: null } });
  mount('/offers?shiftDateFrom=2030-03-01');
  expect(await openButton('Venue One')).toBeInTheDocument();
  expect(requestCalls()[0]).toMatchObject({ shiftDateFrom: '2030-03-01', shiftDateTo: undefined, limit: 50 });
});
