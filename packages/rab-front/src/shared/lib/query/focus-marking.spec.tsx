import axios, { type AxiosAdapter } from 'axios';
import { act } from '@testing-library/react';
import { QueryObserver } from '@tanstack/react-query';

import { api } from '../../api';
import { installAutomaticQueryMarking } from '../automatic-queries';
import { hasBackgroundMarker, noteUserActivity, resetAutomaticWindowsForTests } from '../user-activity';
import { FOCUS_REFETCH_AFTER_MS } from './cache-policy';
import { createAppQueryClient, type CachePolicyQueryClient } from './create-app-query-client';

/**
 * Owner I1 with the §4 policy: the refetch the cache policy starts when the tab becomes visible again (cache-first data
 * older than 5 minutes) is automatic traffic, marked `X-Crewflow-Background: 1` like every other focus refetch.
 */
jest.mock('../api-base-url', () => ({ API_BASE_URL: '/rest/v1' }));

let sent: { url: string; background: boolean }[] = [];
const adapter: AxiosAdapter = async (config) => {
  sent.push({ url: String(config.url), background: hasBackgroundMarker(config.headers) });
  return { data: { ok: true }, status: 200, statusText: '200', headers: {}, config };
};

let qc: CachePolicyQueryClient;

beforeEach(() => {
  jest.useFakeTimers();
  sent = [];
  api.defaults.adapter = adapter;
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  resetAutomaticWindowsForTests();
  noteUserActivity();
  qc = createAppQueryClient({ defaultOptions: { queries: { retry: false } } });
  installAutomaticQueryMarking(qc);
  qc.mount();
});

afterEach(() => {
  qc.unmount();
  qc.clear();
  api.defaults.adapter = undefined;
  axios.defaults.adapter = undefined;
  jest.useRealTimers();
});

const becomeVisible = () =>
  act(async () => {
    window.dispatchEvent(new Event('visibilitychange'));
    await jest.advanceTimersByTimeAsync(0);
  });

it('back in the tab after more than 5 minutes: the policy refetches a cache-first list, marked as background', async () => {
  const observer = new QueryObserver(qc, { queryKey: ['shifts', { page: 1 }], queryFn: () => api.get('/shifts').then((r) => r.data) });
  const unsubscribe = observer.subscribe(() => {});
  await act(async () => { await jest.advanceTimersByTimeAsync(0); });
  // Within 5 minutes nothing is refetched on focus.
  await becomeVisible();
  expect(sent.map((r) => r.background)).toEqual([false]);
  jest.setSystemTime(Date.now() + FOCUS_REFETCH_AFTER_MS + 1_000);
  noteUserActivity();
  await becomeVisible();
  unsubscribe();
  expect(sent.map((r) => r.background)).toEqual([false, true]);
});

it('back in the tab: an open payroll screen refreshes at once, marked as background', async () => {
  const observer = new QueryObserver(qc, { queryKey: ['payroll', 'runs'], queryFn: () => api.get('/payroll/runs').then((r) => r.data) });
  const unsubscribe = observer.subscribe(() => {});
  await act(async () => { await jest.advanceTimersByTimeAsync(0); });
  await becomeVisible();
  unsubscribe();
  expect(sent.map((r) => r.background)).toEqual([false, true]);
});
