import fs from 'fs';
import path from 'path';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { QueryKey } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { api } from '../shared/api';
import { PreloadIntentProvider } from '../shared/lib/query/preload-intent';
import { classifyQueryKey, isNeverCacheFirst } from '../shared/lib/query/cache-policy';
import SettingsSidebar from '../features/settings/layout/SettingsSidebar';
import CommandPalette from './CommandPalette';
import { OPERATIONAL_OBJECTS } from './operational-objects';
import * as pages from './consolePages';
import { CODE_ONLY_TARGETS, NAV_TARGETS, navTargetFor, preloadIntentFor, preloadNavTarget } from './consolePages';

/**
 * Owner prompt 2026-12-26 §2: hover, keyboard focus or a palette highlight preloads the page that link opens, every
 * page once per page load (`lazyWithPreload` keeps the first import: shared/lib/lazyWithPreload.spec.tsx "preload()
 * downloads once"), and never prefetches money, attendance, session or network-only data. The palette downloads code only.
 */
jest.mock('../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn(), defaults: { baseURL: 'http://api.test/rest/v1' } } }));
const get = api.get as jest.Mock;

beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn(); // jsdom has no layout; the palette scrolls its active row into view
});

beforeEach(() => {
  get.mockReset();
  get.mockImplementation((url: string) => (url === '/leadership/capabilities'
    ? Promise.resolve({ data: { leadership: { canCreateOrganisation: false, initialManagerScope: 'none' } } })
    : Promise.reject({ isAxiosError: true, response: { status: 404, data: {} } })));
});

afterEach(() => jest.restoreAllMocks());

const source = (file: string) => fs.readFileSync(path.join(__dirname, file), 'utf8');
const matches = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => m[1]);

/** Every page component `consolePages.ts` exports, with its preload replaced by a spy (no real chunk is imported). */
function spyOnEveryPage() {
  const spies = new Map<unknown, jest.SpyInstance>();
  for (const value of Object.values(pages)) {
    if (value && typeof (value as { preload?: unknown }).preload === 'function') {
      spies.set(value, jest.spyOn(value as { preload: () => Promise<unknown> }, 'preload').mockResolvedValue(undefined));
    }
  }
  return spies;
}

describe('every sidebar, settings and palette link has a preload target', () => {
  const sidebar = matches(source('Layout.tsx'), /\bto:\s*'([^']+)'/g);
  const settings = [
    ...matches(source('../features/settings/layout/SettingsSidebar.tsx'), /\bto:\s*'([^']+)'/g),
    ...matches(source('../features/settings/layout/SettingsSidebar.tsx'), /\bto="([^"]+)"/g),
  ];
  const palette = [
    ...matches(source('CommandPalette.tsx'), /link\('([^']+)'\)/g),
    ...matches(source('CommandPalette.tsx'), /\bto:\s*'([^']+)'/g),
    ...Object.values(OPERATIONAL_OBJECTS).map((object) => object.to),
  ];

  it('found the links (the source patterns still match)', () => {
    expect(sidebar.length).toBeGreaterThanOrEqual(12);
    expect(settings.length).toBeGreaterThanOrEqual(8);
    expect(palette.length).toBeGreaterThanOrEqual(20);
  });

  it.each([...new Set([...sidebar, ...settings, ...palette])])('%s', (to) => {
    expect(navTargetFor(to)).toBeDefined();
  });
});

describe('navTargetFor', () => {
  it('ignores a query string, a fragment and a trailing slash', () => {
    expect(navTargetFor('/settings/workspace/members?tab=roles')).toBe(CODE_ONLY_TARGETS['/settings/workspace/members']);
    expect(navTargetFor('/settings/my-workspace?tab=add')).toBe(CODE_ONLY_TARGETS['/settings/my-workspace']);
    expect(navTargetFor('/payroll#runs')).toBe(NAV_TARGETS['/payroll']);
    expect(navTargetFor('/users/')).toBe(NAV_TARGETS['/users']);
    expect(navTargetFor('/')).toBe(NAV_TARGETS['/']);
  });

  it('knows nothing it was not told: unknown, record and prototype paths have no target', () => {
    for (const unknown of ['/nope', '/users/123', '/settings/workspace/members/roles/abc', 'constructor', '__proto__', 'toString', '']) {
      expect(navTargetFor(unknown)).toBeUndefined();
    }
  });
});

describe('preloadNavTarget', () => {
  it('downloads the page and, for nested settings routes, its layout too', () => {
    const spies = spyOnEveryPage();
    preloadNavTarget('/settings/workspace/members?tab=roles');
    expect(spies.get(pages.SettingsLayout)).toHaveBeenCalledTimes(1);
    expect(spies.get(pages.MembersPage)).toHaveBeenCalledTimes(1);
    preloadNavTarget('/shifts/open');
    expect(spies.get(pages.Shifts)).toHaveBeenCalledTimes(1);
    const others = [...spies.entries()].filter(([page]) => ![pages.SettingsLayout, pages.MembersPage, pages.Shifts].includes(page as never));
    for (const [, spy] of others) expect(spy).not.toHaveBeenCalled();
  });

  it('an unknown path downloads nothing and asks for no data', () => {
    const spies = spyOnEveryPage();
    const qc = { prefetchQuery: jest.fn() };
    preloadNavTarget('/somewhere-else', qc as never);
    for (const spy of spies.values()) expect(spy).not.toHaveBeenCalled();
    expect(qc.prefetchQuery).not.toHaveBeenCalled();
  });

  it('a failed download is never surfaced (the route tries again when it is opened)', async () => {
    jest.spyOn(pages.Venues, 'preload').mockRejectedValue(new Error('chunk gone'));
    expect(() => preloadNavTarget('/venues/archived')).not.toThrow();
    await Promise.resolve();
  });
});

describe('no data prefetch for money, attendance, session or network-only keys', () => {
  const allTargets = { ...NAV_TARGETS, ...CODE_ONLY_TARGETS };

  it.each(Object.keys(allTargets))('%s prefetches only cache-first keys', (to) => {
    spyOnEveryPage();
    const keys: QueryKey[] = [];
    const qc = { prefetchQuery: jest.fn((options: { queryKey: QueryKey }) => { keys.push(options.queryKey); return Promise.resolve(); }) };
    preloadNavTarget(to, qc as never);
    for (const key of keys) {
      expect([key, isNeverCacheFirst(key)]).toEqual([key, false]);
      expect(['money', 'attendance', 'session', 'network-only']).not.toContain(classifyQueryKey(key));
    }
  });

  it('the destinations added for §2 download code only', () => {
    for (const target of Object.values(CODE_ONLY_TARGETS)) expect(target.prefetch).toBeUndefined();
    expect(NAV_TARGETS['/payroll'].prefetch).toBeUndefined();
  });
});

describe('the shell intent', () => {
  it('a link prefetches its cache-first data; a code-only intent (the palette) asks for none', () => {
    spyOnEveryPage();
    const qc = { prefetchQuery: jest.fn(() => Promise.resolve()) };
    preloadIntentFor(qc as never)('/calendar', { codeOnly: true });
    expect(qc.prefetchQuery).not.toHaveBeenCalled();
    preloadIntentFor(qc as never)('/calendar');
    expect(qc.prefetchQuery).toHaveBeenCalled();
  });
});

describe('Settings links preload on hover and keyboard focus', () => {
  const mountSidebar = (preload?: jest.Mock) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const sidebar = <SettingsSidebar isPlatformAdmin isPlatformAdminOnly={false} onLogoutClick={() => undefined} showAi />;
    return render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/settings/profile']}>
          {preload ? <PreloadIntentProvider value={preload}>{sidebar}</PreloadIntentProvider> : sidebar}
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it('hover and focus hand the link path to the shell', () => {
    const preload = jest.fn();
    mountSidebar(preload);
    fireEvent.mouseEnter(screen.getByRole('link', { name: 'Experience' }));
    expect(preload).toHaveBeenLastCalledWith('/settings/experience');
    fireEvent.focus(screen.getByRole('link', { name: 'Members' }));
    expect(preload).toHaveBeenLastCalledWith('/settings/workspace/members');
    fireEvent.mouseEnter(screen.getByRole('link', { name: 'Admin Panel' }));
    expect(preload).toHaveBeenLastCalledWith('/settings/admin');
    expect(preload).toHaveBeenCalledTimes(3);
  });

  it('outside the shell (no provider) hovering does nothing and never throws', () => {
    mountSidebar();
    expect(() => fireEvent.mouseEnter(screen.getByRole('link', { name: 'Experience' }))).not.toThrow();
  });
});

describe('Command palette preloads the highlighted command, code only', () => {
  function Where() {
    const location = useLocation();
    return <output data-testid="where">{location.pathname + location.search}</output>;
  }

  /** The palette lists every command whatever the user may do, so a highlight never asks the server for data. */
  const mountPalette = () => {
    const qc = new QueryClient();
    const prefetch = jest.spyOn(qc, 'prefetchQuery');
    const spies = spyOnEveryPage();
    const calls = () => [...spies.values()].reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    // The shell's real intent (what Layout provides), on a client whose prefetches are recorded.
    render(
      <MemoryRouter initialEntries={['/']}>
        <PreloadIntentProvider value={preloadIntentFor(qc)}>
          <Routes>
            <Route path="*" element={<><Where /><CommandPalette open onClose={jest.fn()} onOpenSearch={jest.fn()} onOpenTimeline={jest.fn()} /></>} />
          </Routes>
        </PreloadIntentProvider>
      </MemoryRouter>,
    );
    return { page: (component: unknown) => spies.get(component)!, calls, prefetch };
  };

  afterEach(() => expect(get).not.toHaveBeenCalled());

  it('opening the palette preloads nothing (the default first row is not intent)', () => {
    const { calls } = mountPalette();
    expect(calls()).toBe(0);
  });

  it('hovering a page command downloads that page and asks for no data; a command that opens no page downloads nothing', () => {
    const { page, calls, prefetch } = mountPalette();
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Go to Payroll' }));
    expect(page(pages.Payroll)).toHaveBeenCalledTimes(1);
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Go to Calendar' })); // the sidebar link also prefetches reference data
    expect(page(pages.Calendar)).toHaveBeenCalledTimes(1);
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Go to Role/Permission Settings' }));
    expect(page(pages.SettingsLayout)).toHaveBeenCalledTimes(1);
    expect(page(pages.MembersPage)).toHaveBeenCalledTimes(1);
    expect(prefetch).not.toHaveBeenCalled();
    const before = calls();
    fireEvent.mouseEnter(screen.getByRole('button', { name: /^Search Users/ }));
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'View Timeline Activities' }));
    expect(calls()).toBe(before);
  });

  it('the arrow keys preload the row they move to, and Enter opens it', () => {
    const { page, prefetch } = mountPalette();
    const input = screen.getByRole('textbox', { name: 'Search commands' });
    // On the Dashboard the current-page commands come first: Up next, Calendar, Offers, Payroll.
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(page(pages.Calendar)).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(page(pages.Offers)).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(page(pages.Calendar)).toHaveBeenCalledTimes(2);
    expect(prefetch).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('where').textContent).toBe('/calendar');
  });
});
