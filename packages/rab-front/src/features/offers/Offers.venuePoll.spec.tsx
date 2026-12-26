import { act, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

import { api } from '../../shared/api';
import { POLL_JITTER } from '../../shared/lib/polling';
import Offers, { VENUE_REQUESTS_POLL_MS } from './Offers';

/** Owner WB1: the Offers venue-request poll is 30 s on the shared polling policy (was 10 s). */
jest.mock('../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn() } }));
const get = api.get as jest.Mock;

beforeEach(() => {
  jest.useFakeTimers();
  get.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === '/auth/me') return { data: { roles: ['manager'] } };
    if (url === '/job-roles') return { data: [] };
    return { data: { data: [], total: 0 } };
  });
});
afterEach(() => jest.useRealTimers());

const venueRequestReads = () => get.mock.calls.filter(([url]: [string]) => url === '/shifts/requests').length;

it('reads the venue requests on open, then every 30 s (±20 % jitter), never at the old 10 s', async () => {
  expect(VENUE_REQUESTS_POLL_MS).toBe(30_000);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><Offers /></MemoryRouter></QueryClientProvider>);
  await act(async () => { await jest.advanceTimersByTimeAsync(100); });
  expect(venueRequestReads()).toBe(1);

  // Before the earliest jittered tick (24 s): the old 10 s poll would have read twice by now.
  await act(async () => { await jest.advanceTimersByTimeAsync(VENUE_REQUESTS_POLL_MS * (1 - POLL_JITTER) - 500); });
  expect(venueRequestReads()).toBe(1);

  // After the latest jittered tick (36 s): exactly one more read.
  await act(async () => { await jest.advanceTimersByTimeAsync(VENUE_REQUESTS_POLL_MS * 2 * POLL_JITTER + 1_000); });
  expect(venueRequestReads()).toBe(2);
});
