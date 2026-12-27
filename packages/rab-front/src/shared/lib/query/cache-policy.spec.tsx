import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider, useQuery, type Query, type QueryKey } from '@tanstack/react-query';

import {
  ANY,
  CACHE_RULES,
  CLASS_BEHAVIOUR,
  FOCUS_REFETCH_AFTER_MS,
  NEVER_CACHE_FIRST,
  classifyQueryKey,
  focusRefetch,
  isNeverCacheFirst,
  ruleFor,
  UnclassifiedQueryKeyError,
} from './cache-policy';
import { aiKeys } from '../../../features/ai/aiApi';
import { aiCardKeys } from '../../../features/ai/aiCardsApi';
import { createAppQueryClient } from './create-app-query-client';

jest.mock('../api-base-url', () => ({ API_BASE_URL: '/rest/v1' }));

const client = () => createAppQueryClient({ defaultOptions: { queries: { retry: false } } });
const sample = (pattern: readonly string[]): QueryKey => [...pattern.map((s) => (s === ANY ? 'scope' : s)), 'x'];

describe('§4 never-cache-first list (owner: these always ask the server)', () => {
  // The owner's four categories, by the real keys rab-front uses for them.
  const REQUIRED: [category: string, key: QueryKey][] = [
    ['sign-in and session checks', ['me']],
    ['sign-in and session checks', ['auth-me']],
    ['sign-in and session checks', ['auth-config']],
    ['sign-in and session checks', ['profile', 'sessions']],
    ['permission checks used to allow an action', ['auth', 'capabilities']],
    ['permission checks used to allow an action', ['up-next', 'manager', 'capabilities']],
    ['permission checks used to allow an action', ['leadership', 'capabilities']],
    ['permission checks used to allow an action', ['member-invitations', 'assignable-roles']],
    ['permission checks used to allow an action', ['ai', 'scope', 'availability']],
    ['permission checks used to allow an action', ['roles', 'definition', 'role-1']],
    ['payroll totals before approval', ['payroll', 'period', '2026-12']],
    ['payroll totals before approval', ['payroll', 'run', 'run-1']],
    ['payroll totals before approval', ['up-next', 'manager', 'payroll', '2026-12']],
    ['clock-in state', ['attendance']],
    ['clock-in state', ['venue-pipeline', 'shift-1']],
    ['clock-in state', ['dashboard', 'pipeline', 'shift-1']],
    ['clock-in state', ['dashboard', 'hours', '2026-12-20']],
    ['clock-in state', ['timeline', 'shift', 'shift-1']],
    ['clock-in state', ['staff', 'p-1', 'timeline']],
  ];

  it.each(REQUIRED)('%s: %j is never cache-first', (_category, key) => {
    expect(isNeverCacheFirst(key)).toBe(true);
  });

  it.each(NEVER_CACHE_FIRST.map((rule) => [rule.pattern.join('/'), rule] as const))(
    '%s: a call site cannot make it cache-first (staleTime 0, refetch on every mount)',
    (_name, rule) => {
      const qc = client();
      const options = qc.defaultQueryOptions({ queryKey: sample(rule.pattern), staleTime: 5 * 60_000, gcTime: 30 * 60_000, refetchOnMount: false });
      expect(options.staleTime).toBe(0);
      expect(options.refetchOnMount).toBe('always');
      // Money and attendance are never shown from the cache at all; session checks may show the last answer meanwhile.
      expect(options.gcTime).toBe(CLASS_BEHAVIOUR[rule.cls].showCachedWhileAsking ? 30 * 60_000 : 0);
    },
  );

  it('a hover prefetch of a never-cache-first query sends nothing; a cache-first one is prefetched', async () => {
    const qc = client();
    const payroll = jest.fn().mockResolvedValue({ total: 1 });
    const venues = jest.fn().mockResolvedValue([]);
    await qc.prefetchQuery({ queryKey: ['payroll', 'period', '2026-12'], queryFn: payroll });
    await qc.prefetchQuery({ queryKey: ['auth', 'capabilities'], queryFn: payroll });
    await qc.prefetchQuery({ queryKey: ['venues', 'with-archived'], queryFn: venues });
    expect(payroll).not.toHaveBeenCalled();
    expect(venues).toHaveBeenCalledTimes(1);
  });

  it('the same holds for an infinite list prefetch', async () => {
    const qc = client();
    const payroll = jest.fn().mockResolvedValue({ rows: [] });
    const venues = jest.fn().mockResolvedValue({ rows: [] });
    await qc.prefetchInfiniteQuery({ queryKey: ['payroll', 'records'], queryFn: payroll, initialPageParam: 1 });
    await qc.prefetchInfiniteQuery({ queryKey: ['venues', 'infinite'], queryFn: venues, initialPageParam: 1 });
    expect(payroll).not.toHaveBeenCalled();
    expect(venues).toHaveBeenCalledTimes(1);
  });

  it('ensureQueryData asks the server for a never-cache-first query even when an answer is cached', async () => {
    const qc = client();
    qc.setQueryData(['auth', 'capabilities'], { 'payroll.approve': true });
    const fetchCapabilities = jest.fn().mockResolvedValue({ 'payroll.approve': false });
    await expect(qc.ensureQueryData({ queryKey: ['auth', 'capabilities'], queryFn: fetchCapabilities })).resolves.toEqual({ 'payroll.approve': false });
    expect(fetchCapabilities).toHaveBeenCalledTimes(1);
  });
});

describe('§4 cache-first defaults per data class', () => {
  it('lists 60 s, settings and reference data 10 min, money and attendance 0 s', () => {
    const qc = client();
    expect(qc.defaultQueryOptions({ queryKey: ['shifts', { page: 1 }] }).staleTime).toBe(60_000);
    expect(qc.defaultQueryOptions({ queryKey: ['venues', { page: 1 }] }).staleTime).toBe(60_000);
    expect(qc.defaultQueryOptions({ queryKey: ['roles'] }).staleTime).toBe(10 * 60_000);
    expect(qc.defaultQueryOptions({ queryKey: ['job-roles'] }).staleTime).toBe(10 * 60_000);
    expect(qc.defaultQueryOptions({ queryKey: ['payroll', 'runs'] }).staleTime).toBe(0);
    expect(qc.defaultQueryOptions({ queryKey: ['attendance'] }).staleTime).toBe(0);
  });

  it("a cache-first query keeps its call site's own staleTime", () => {
    const qc = client();
    expect(qc.defaultQueryOptions({ queryKey: ['dashboard', 'venues'], staleTime: 5 * 60_000 }).staleTime).toBe(5 * 60_000);
    expect(qc.defaultQueryOptions({ queryKey: ['workspace-host'], staleTime: Infinity }).staleTime).toBe(Infinity);
  });

  it('global staleTime / refetchOnWindowFocus defaults cannot hide the policy', () => {
    const qc = createAppQueryClient({ defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: false } } });
    expect(qc.defaultQueryOptions({ queryKey: ['shifts'] }).staleTime).toBe(60_000);
    expect(typeof qc.defaultQueryOptions({ queryKey: ['shifts'] }).refetchOnWindowFocus).toBe('function');
  });

  it('back in the tab: cache-first data refreshes only after 5 minutes; money and attendance whenever stale', () => {
    const now = Date.now();
    const answeredAgo = (ms: number) => ({ state: { dataUpdatedAt: now - ms, errorUpdatedAt: 0 } }) as unknown as Query;
    expect(focusRefetch('list')(answeredAgo(60_000))).toBe(false);
    expect(focusRefetch('list')(answeredAgo(FOCUS_REFETCH_AFTER_MS + 1_000))).toBe(true);
    expect(focusRefetch('reference')(answeredAgo(4 * 60_000))).toBe(false);
    expect(focusRefetch('money')(answeredAgo(1_000))).toBe(true);
    expect(focusRefetch('attendance')(answeredAgo(1_000))).toBe(true);
  });

  it('a poll keeps its own focus catch-up (call-site refetchOnWindowFocus wins)', () => {
    const own = () => 'always' as const;
    expect(client().defaultQueryOptions({ queryKey: ['offers'], refetchOnWindowFocus: own }).refetchOnWindowFocus).toBe(own);
  });

  it('first match wins: specific prefixes come before their broader root', () => {
    expect(classifyQueryKey(['profile', 'sessions'])).toBe('session');
    expect(classifyQueryKey(['profile', 'preferences'])).toBe('reference');
    expect(classifyQueryKey(['up-next', 'manager', 'payroll', '2026-12'])).toBe('money');
    expect(classifyQueryKey(['up-next', 'manager', 'shifts', '2026-12-26'])).toBe('list');
    expect(classifyQueryKey(['dashboard', 'hours', 'x'])).toBe('attendance');
    expect(classifyQueryKey(['dashboard', 'week', 'x'])).toBe('list');
  });
});

describe('§4 money and attendance screens always show fresh data', () => {
  function PayrollTotal({ fetchTotal }: { fetchTotal: () => Promise<number> }) {
    const { data } = useQuery({ queryKey: ['payroll', 'period', '2026-12'], queryFn: fetchTotal, staleTime: 5 * 60_000 });
    return <p>{data === undefined ? 'loading' : `total ${data}`}</p>;
  }

  it('reopening the screen never shows the earlier total, even with a cache-first staleTime at the call site', async () => {
    const qc = client();
    const fetchTotal = jest.fn().mockResolvedValueOnce(100).mockResolvedValueOnce(250);
    const first = render(
      <QueryClientProvider client={qc}>
        <PayrollTotal fetchTotal={fetchTotal} />
      </QueryClientProvider>,
    );
    await screen.findByText('total 100');
    first.unmount();
    // Let the garbage collection of the unwatched answer run (gcTime 0).
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    const second = render(
      <QueryClientProvider client={qc}>
        <PayrollTotal fetchTotal={fetchTotal} />
      </QueryClientProvider>,
    );
    const firstFrame = second.container.textContent;
    await screen.findByText('total 250');
    expect(firstFrame).toBe('loading');
    expect(fetchTotal).toHaveBeenCalledTimes(2);
  });

  it('a session check asks the server again on every mount (the last answer may show meanwhile)', async () => {
    const qc = client();
    const fetchMe = jest.fn().mockResolvedValueOnce({ roles: ['manager'] }).mockResolvedValueOnce({ roles: ['ceo'] });
    function Me() {
      const { data } = useQuery({ queryKey: ['me'], queryFn: fetchMe, staleTime: 5 * 60_000 });
      return <p>{data ? data.roles.join(',') : 'loading'}</p>;
    }
    const first = render(<QueryClientProvider client={qc}><Me /></QueryClientProvider>);
    await screen.findByText('manager');
    first.unmount();
    render(<QueryClientProvider client={qc}><Me /></QueryClientProvider>);
    await screen.findByText('ceo');
    expect(fetchMe).toHaveBeenCalledTimes(2);
  });

  it('a cache-first list opened again inside its staleTime is shown from the cache with no request', async () => {
    const qc = client();
    const fetchShifts = jest.fn().mockResolvedValue(['s1']);
    function List() {
      const { data } = useQuery({ queryKey: ['shifts', { page: 1 }], queryFn: fetchShifts });
      return <p>{data ? data.join(',') : 'loading'}</p>;
    }
    const first = render(<QueryClientProvider client={qc}><List /></QueryClientProvider>);
    await screen.findByText('s1');
    first.unmount();
    const second = render(<QueryClientProvider client={qc}><List /></QueryClientProvider>);
    expect(second.container.textContent).toBe('s1');
    await waitFor(() => expect(fetchShifts).toHaveBeenCalledTimes(1));
  });
});

const SRC = join(__dirname, '..', '..', '..');
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.spec\.|TestKit|testKit|setup-tests|jest-jsdom/.test(entry.name) ? [path] : [];
  });
const rel = (file: string) => relative(SRC, file).replace(/\\/g, '/');

describe('§4.3 the server 304 / ETag answers are reused', () => {
  it('no request opts out of the browser HTTP cache (so a revalidation can come back 304 and reuse the cached body)', () => {
    const offenders = sources(SRC).filter((file) =>
      /['"](?:Cache-Control|Pragma|If-None-Match|If-Modified-Since)['"]\s*\]?\s*[:=]|cache:\s*['"](?:no-store|reload|no-cache)['"]|[?&]_t=/i.test(readFileSync(file, 'utf8')),
    );
    // The AI answer stream is an event stream (one live response), never a cacheable read.
    const STREAMS = ['features/ai/aiStream.ts'];
    expect(offenders.map(rel).filter((file) => !STREAMS.includes(file))).toEqual([]);
  });

  it('an unchanged answer keeps the same data object, so nothing on screen re-renders', async () => {
    const qc = client();
    const fetchVenues = jest.fn().mockImplementation(async () => ({ data: [{ id: 'v1', name: 'Grand' }], total: 1 }));
    const first = await qc.fetchQuery({ queryKey: ['venues', { page: 1 }], queryFn: fetchVenues });
    await qc.refetchQueries({ queryKey: ['venues', { page: 1 }] });
    expect(fetchVenues).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(['venues', { page: 1 }])).toBe(first);
  });
});

describe('§4 classification sweep', () => {
  const KEY_ROOT = [/queryKey:\s*\[\s*'([^']+)'/g, /\b\w*(?:key|Key|KEY)\s*=\s*\[\s*'([^']+)'/g];

  it('every literal query key root in rab-front has a cache rule (a new root must choose its data class here)', () => {
    const unclassified = new Set<string>();
    for (const file of sources(SRC)) {
      const src = readFileSync(file, 'utf8');
      for (const re of KEY_ROOT) for (const match of src.matchAll(re)) if (!ruleFor([match[1]!])) unclassified.add(`${rel(file)}: '${match[1]}'`);
    }
    expect([...unclassified]).toEqual([]);
  });

  // A permission, money or attendance segment anywhere in a literal key (not only its root) must be never-cache-first.
  const SENSITIVE = /capabilit|assignable|availability|payroll|attendance|role-rates|definition|rate|pay|timesheet|export|clock|hours|permission|\brole\b|features|switch/;
  const KEY_LITERAL = [/queryKey:\s*\[([^\]]*)\]/g, /=>\s*\[([^\]]*)\]\s*as const/g];

  it('every literal key with a permission, money or attendance segment is never cache-first', () => {
    const wrong: string[] = [];
    for (const file of sources(SRC)) {
      const src = readFileSync(file, 'utf8');
      for (const re of KEY_LITERAL) {
        for (const match of src.matchAll(re)) {
          const key = match[1]!.split(',').map((part) => part.trim()).filter(Boolean).map((part) => /^'[^']*'$/.test(part) ? part.slice(1, -1) : 'x');
          if (typeof key[0] !== 'string' || key[0] === 'x') continue;
          if (key.some((segment) => SENSITIVE.test(segment)) && !isNeverCacheFirst(key)) wrong.push(`${rel(file)}: [${key.join(', ')}]`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('keys built from a key factory ([...aiKeys.x(scope), ...]) follow the same rule', () => {
    const factories: Record<string, Record<string, (...args: string[]) => readonly unknown[]>> = { aiKeys, aiCardKeys };
    const SPREAD = /\[\s*\.\.\.(\w+)\.(\w+)\(([^)]*)\)\s*((?:,[^\]]*)?)\]/g;
    const literal = (part: string) => (/^'[^']*'$/.test(part) ? part.slice(1, -1) : 'x');
    const wrong: string[] = [];
    let built = 0;
    for (const file of sources(SRC)) {
      const src = readFileSync(file, 'utf8');
      for (const match of src.matchAll(SPREAD)) {
        const factory = factories[match[1]!]?.[match[2]!];
        if (!factory) continue;
        const args = match[3]!.split(',').map((part) => part.trim()).filter(Boolean).map(literal);
        const rest = match[4]!.split(',').map((part) => part.trim()).filter(Boolean).map(literal);
        const key = [...factory(...args).map((segment) => (typeof segment === 'string' ? segment : 'x')), ...rest];
        built += 1;
        if (!ruleFor(key)) wrong.push(`${rel(file)}: [${key.join(', ')}] has no rule`);
        else if (key.some((segment) => typeof segment === 'string' && SENSITIVE.test(segment)) && !isNeverCacheFirst(key)) wrong.push(`${rel(file)}: [${key.join(', ')}]`);
      }
    }
    expect(built).toBeGreaterThan(3);
    expect(wrong).toEqual([]);
  });

  it('fails closed: an unclassified key is never cache-first, and under test it throws', () => {
    expect(ruleFor(['brand-new'])).toBeUndefined();
    expect(classifyQueryKey(['brand-new'])).toBe('network-only');
    expect(isNeverCacheFirst(['brand-new'])).toBe(true);
    expect(() => client().getQueryCache().build(client(), { queryKey: ['brand-new'] })).toThrow(UnclassifiedQueryKeyError);
  });

  it('the AI agent role editor and the AI chat features are never cache-first', () => {
    expect(classifyQueryKey(['ai', 'scope', 'settings', 'agents', 'agent-1', 'role'])).toBe('network-only');
    expect(isNeverCacheFirst(['ai', 'scope', 'chat-features'])).toBe(true);
    expect(classifyQueryKey(['roles', 'definition', 'r1'])).toBe('network-only');
    expect(CLASS_BEHAVIOUR['network-only'].showCachedWhileAsking).toBe(false);
  });

  it('every rule says why', () => {
    expect(CACHE_RULES.filter((rule) => !rule.why.trim())).toEqual([]);
  });
});
