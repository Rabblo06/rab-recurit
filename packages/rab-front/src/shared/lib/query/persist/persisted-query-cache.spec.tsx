import { act, render, screen, waitFor } from '@testing-library/react';
import { dehydrate, hashKey, hydrate, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useEffect, type ReactNode } from 'react';
import { freshAnswer } from '../fresh-answer';
import { persistQueryClientSave } from '@tanstack/react-query-persist-client';
import type { SessionStatus } from '../../auth-session';
import axios from 'axios';
import { applyIdentityFromServer, getSessionStatus, markUnauthenticated } from '../../auth-session';
import { startRealtimeClient } from '../../realtime-client';
import { resolveIdentityViaCookie } from '../../../api';
import { AppQueryClientProvider, liveSessionSource, setUpPersistedQueryCache } from './AppQueryClientProvider';
import { createMemoryStore, isIndexedDbAvailable, openIndexedDbStore, type KeyValueStore } from './indexeddb-store';
import { mayPersist, NEVER_PERSIST, PERSIST_ALLOW_LIST } from './persist-allow-list';
import {
  createPersistedQueryCache,
  EMPTIED_NOTE_KEY,
  MAX_AGE_MS,
  MAX_RECORD_BYTES,
  POINTER_KEY,
  readAppVersion,
  recordKey,
  sanitizeClient,
  type EmptiedNote,
  type PersistedQueryCache,
} from './persisted-query-cache';

jest.mock('../../api-base-url', () => ({ API_BASE_URL: '/rest/v1' }));

/** Owner prompt 2026-12-26 §1 / §5: what is saved in the browser, when it is emptied, and that nothing else is. */

const VERSION = 'index-abc123.js';
const A = { userId: 'user-a', organisationId: 'org-1' };
const HOST = { state: 'workspace', defaultUrl: 'https://crewflow.test', workspaceBaseDomain: 'crewflow.test', canonicalUrl: 'https://acme.crewflow.test', workspace: { subdomain: 'acme', displayName: 'Acme' } };

function fakeSession(initial: { status: SessionStatus; userId: string | null; org: string | null }) {
  let state = { ...initial };
  const listeners = new Set<() => void>();
  return {
    source: {
      getStatus: () => state.status,
      getUserId: () => state.userId,
      getConfirmedOrganisationId: () => state.org,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    set(next: Partial<typeof state>) {
      state = { ...state, ...next };
      for (const listener of listeners) listener();
    },
  };
}

const settle = () => act(async () => {
  await Promise.resolve();
  await Promise.resolve();
});

/** Every sentinel below must never reach the store. */
function fillCache(qc: QueryClient) {
  qc.setQueryData(['me'], { id: 'user-a', organisationId: 'org-1', roles: ['manager'], isPlatformAdmin: false, email: 'SECRET-EMAIL@example.com', firstName: 'SECRET-FIRST', sessionId: 'SECRET-SESSION', sessionExpiresAt: '2027-01-01' });
  qc.setQueryData(['auth', 'capabilities'], { 'offer.send': true, 'payroll.approve': false, note: 'SECRET-CAPABILITY-TEXT' });
  qc.setQueryData(['ai', '1:SECRET-SESSION-ID:w-1', 'availability'], { enabled: true }); // the AI scope carries the session id
  qc.setQueryData(['profile', 'preferences'], { theme: 'dark', accent: 'blue' });
  qc.setQueryData(['workspace-host'], { ...HOST, internalNote: 'SECRET-HOST-FIELD' });
  qc.setQueryData(['manager-workspace'], { id: 'w1', name: 'Acme', subdomain: 'acme', logoKey: 'k', status: 'active', schemaStatus: 'READY', onboardingCompletedAt: '2026-02-01T00:00:00Z', createdAt: '2026-01-01', ownerEmail: 'SECRET-OWNER' });
  qc.setQueryData(['payroll', 'periods'], [{ totalPence: 'SECRET-PAYROLL' }]);
  qc.setQueryData(['reports', 'venues'], { gross: 'SECRET-REPORT' });
  qc.setQueryData(['attendance', 'today'], [{ clockInAt: 'SECRET-ATTENDANCE' }]);
  qc.setQueryData(['staff', { page: 1 }], { data: [{ name: 'SECRET-STAFF', phone: 'SECRET-PHONE' }] });
  qc.setQueryData(['offers', {}], { data: ['SECRET-OFFER'] });
  qc.setQueryData(['shifts', {}], { data: ['SECRET-SHIFT'] });
  qc.setQueryData(['audit-logs', {}], { data: ['SECRET-AUDIT'] });
  qc.setQueryData(['ai', 'org-1', 'conversations'], ['SECRET-CONVERSATION']);
  qc.setQueryData(['profile', 'sessions'], ['SECRET-SESSIONS']);
  qc.setQueryData(['auth', 'mfa', 'status'], { secret: 'SECRET-MFA' });
  qc.setQueryData(['admin', 'organisations'], ['SECRET-OTHER-ORG']);
  qc.setQueryData(['venues', { page: 1 }], { data: ['SECRET-VENUE-LIST'] }); // not on the allow-list: default deny
}

/** The "emptied" note in memory, so tests never share the page's localStorage. */
function memoryNote(): EmptiedNote & { isSet: () => boolean } {
  let present = false;
  let stamp = 0;
  return {
    set: () => { present = true; stamp += 1; },
    present: () => present,
    remove: () => { present = false; },
    stamp: () => String(stamp),
    isSet: () => present,
  };
}

function setUp(opts: { store?: KeyValueStore; status?: SessionStatus; userId?: string | null; org?: string | null; appVersion?: string; now?: () => number; note?: EmptiedNote } = {}) {
  const store = opts.store ?? createMemoryStore();
  const note = opts.note ?? memoryNote();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const session = fakeSession({ status: opts.status ?? 'authenticated', userId: opts.userId === undefined ? A.userId : opts.userId, org: opts.org === undefined ? A.organisationId : opts.org });
  const cache = createPersistedQueryCache({ queryClient: qc, store, appVersion: opts.appVersion ?? VERSION, session: session.source, now: opts.now, throttleMs: 1_000, emptiedNote: note });
  return { store, qc, session, cache, note };
}

async function save(qc: QueryClient, cache: PersistedQueryCache) {
  await persistQueryClientSave({ queryClient: qc, ...cache.persistOptions });
  await cache.flush();
}

async function savedRecord(store: KeyValueStore) {
  const key = (await store.get(POINTER_KEY)) as string | undefined;
  if (!key) return undefined;
  return { key, json: (await store.get(key)) as string, record: JSON.parse((await store.get(key)) as string) };
}

const disposers: PersistedQueryCache[] = [];
afterEach(() => {
  for (const cache of disposers.splice(0)) cache.dispose();
  jest.useRealTimers();
});
function track<T extends { cache: PersistedQueryCache }>(value: T): T {
  disposers.push(value.cache);
  return value;
}

describe('what is written (default deny)', () => {
  it('writes only allow-listed queries, only their kept fields, and no sentinel', async () => {
    const { store, qc, cache } = track(setUp());
    fillCache(qc);
    await save(qc, cache);
    const saved = await savedRecord(store);
    expect(saved?.key).toBe(recordKey(A, VERSION));
    expect(await store.keys()).toEqual(expect.arrayContaining([POINTER_KEY, recordKey(A, VERSION)]));
    expect((await store.keys()).length).toBe(2);
    const keys = saved!.record.client.clientState.queries.map((q: { queryKey: unknown[] }) => q.queryKey);
    for (const key of keys) expect(mayPersist(key)).toBe(true);
    expect(keys).toEqual(expect.arrayContaining([['me'], ['auth', 'capabilities'], ['profile', 'preferences'], ['workspace-host'], ['manager-workspace']]));
    expect(keys.length).toBe(5);
    expect(saved!.json).not.toMatch(/SECRET/);
    expect(saved!.record.client.clientState.mutations).toEqual([]);
    const me = saved!.record.client.clientState.queries.find((q: { queryKey: unknown[] }) => q.queryKey[0] === 'me').state.data;
    expect(Object.keys(me).sort()).toEqual(['id', 'isPlatformAdmin', 'organisationId', 'roles']);
  });

  it('filters again inside the persister, whatever it is handed (every query, mutations included)', async () => {
    const { store, qc, cache } = track(setUp());
    fillCache(qc);
    const everything = dehydrate(qc, { shouldDehydrateQuery: () => true, shouldDehydrateMutation: () => true });
    await cache.persistOptions.persister.persistClient({ timestamp: Date.now(), buster: VERSION, clientState: everything });
    await cache.flush();
    const saved = await savedRecord(store);
    expect(saved!.json).not.toMatch(/SECRET/);
    for (const q of saved!.record.client.clientState.queries) expect(mayPersist(q.queryKey)).toBe(true);
  });

  it('no key carrying a session id is ever written (allowed keys match exactly; every AI key is never saved)', async () => {
    const SID = '9f1c2d3e-session-id';
    const { store, qc, cache } = track(setUp());
    qc.setQueryData(['ai', `1:${SID}:w-1`, 'availability'], { enabled: true });
    qc.setQueryData(['ai', `1:${SID}:w-1`, 'capabilities'], { canChat: true });
    qc.setQueryData(['me', SID], { id: 'user-a', roles: [] });
    qc.setQueryData(['profile', 'preferences', SID], { theme: 'dark' });
    qc.setQueryData(['auth', 'capabilities', { sessionId: SID }], { flags: [] });
    qc.setQueryData(['workspace-host', SID], { name: 'Acme' });
    qc.setQueryData(['workspace-host'], HOST);
    const everything = dehydrate(qc, { shouldDehydrateQuery: () => true });
    await cache.persistOptions.persister.persistClient({ timestamp: Date.now(), buster: VERSION, clientState: everything });
    await cache.flush();
    const saved = await savedRecord(store);
    expect(saved!.record.client.clientState.queries.map((q: { queryKey: unknown[] }) => q.queryKey)).toEqual([['workspace-host']]);
    for (const key of await store.keys()) expect(key).not.toContain(SID);
    expect(saved!.json).not.toContain(SID);
    expect(mayPersist(['ai', `1:${SID}:w-1`, 'availability'])).toBe(false);
  });

  it('never-persist wins over the allow-list, and nothing sensitive is allow-listed', () => {
    for (const pattern of NEVER_PERSIST) expect(mayPersist(pattern.map((s) => (s === '*' ? 'x' : s)))).toBe(false);
    for (const rule of PERSIST_ALLOW_LIST) {
      expect(rule.pattern.join('/')).not.toMatch(/payroll|attendance|staff|offer|shift|audit|conversation|session|token|rate|report/);
    }
  });

  it('source sweep: the only literal query keys that can be saved are the reviewed ones', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    const root = path.join(__dirname, '../../../..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name) && !/\.spec\./.test(entry.name)) files.push(full);
      }
    };
    walk(root);
    const persisted = new Set<string>();
    let scanned = 0;
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      // Literal keys at call sites, and the key factories (`(x) => ['ai', x, 'availability'] as const`).
      for (const match of text.matchAll(/(?:queryKey:\s*|=>\s*)\[([^\]]*)\](?:\s*as const)?/g)) {
        const parts = match[1]!.split(',').map((s) => s.trim()).filter(Boolean);
        const key = parts.map((p) => (/^'[^']*'$/.test(p) ? p.slice(1, -1) : '<expr>'));
        scanned += 1;
        if (mayPersist(key)) persisted.add(key.join('/'));
      }
    }
    expect(scanned).toBeGreaterThan(100);
    // A new key here needs the §1 review (THREAT-MODEL.md): add it only after that.
    expect([...persisted].sort()).toEqual(['auth/capabilities', 'manager-workspace', 'me', 'profile/preferences', 'workspace-host']);
  });
});

describe('limits', () => {
  it('does not write a record over the size cap, and empties the store', async () => {
    const { store, qc, cache } = track(setUp());
    qc.setQueryData(['workspace-host'], HOST);
    await save(qc, cache);
    expect(await savedRecord(store)).toBeDefined();
    qc.setQueryData(['profile', 'preferences'], { theme: 'x'.repeat(MAX_RECORD_BYTES + 10) });
    await save(qc, cache);
    expect(await store.keys()).toEqual([]);
  });

  it('ignores and deletes a record older than the maximum age', async () => {
    let clock = 1_000_000;
    const first = track(setUp({ now: () => clock }));
    first.qc.setQueryData(['workspace-host'], HOST);
    await save(first.qc, first.cache);
    clock += MAX_AGE_MS + 1;
    const second = track(setUp({ store: first.store, now: () => clock }));
    expect(await second.cache.persistOptions.persister.restoreClient()).toBeUndefined();
    expect(await first.store.keys()).toEqual([]);
  });

  it('deletes a record from another app version', async () => {
    const first = track(setUp());
    first.qc.setQueryData(['workspace-host'], HOST);
    await save(first.qc, first.cache);
    const next = track(setUp({ store: first.store, appVersion: 'index-def456.js' }));
    expect(await next.cache.persistOptions.persister.restoreClient()).toBeUndefined();
    expect(await first.store.keys()).toEqual([]);
  });

  it('gives up restoring after the timeout and starts empty', async () => {
    const never: KeyValueStore = { ...createMemoryStore(), get: () => new Promise(() => undefined) };
    const { cache } = track(setUp({ store: never }));
    const started = Date.now();
    expect(await cache.persistOptions.persister.restoreClient()).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('writes at most once per throttle window', async () => {
    jest.useFakeTimers();
    const store = createMemoryStore();
    const setSpy = jest.spyOn(store, 'set');
    const { qc, cache } = track(setUp({ store }));
    for (let i = 0; i < 20; i += 1) {
      qc.setQueryData(['profile', 'preferences'], { theme: `t${i}` });
      await persistQueryClientSave({ queryClient: qc, ...cache.persistOptions });
    }
    expect(setSpy).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    await cache.flush();
    expect(setSpy).toHaveBeenCalledTimes(2); // the record and its pointer, once
    const saved = await savedRecord(store);
    expect(saved!.record.client.clientState.queries[0].state.data).toEqual({ theme: 't19' });
  });

  it('writes nothing while nobody is confirmed', async () => {
    const { store, qc, cache } = track(setUp({ status: 'loading', userId: null, org: null }));
    fillCache(qc);
    await save(qc, cache);
    expect(await store.keys()).toEqual([]);
  });
});

describe('emptied', () => {
  async function saved() {
    const ctx = track(setUp());
    ctx.qc.setQueryData(['workspace-host'], HOST);
    ctx.qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    await save(ctx.qc, ctx.cache);
    expect(await ctx.store.keys()).not.toEqual([]);
    return ctx;
  }

  it('on sign-out, "sign out everywhere", a revoked session or a 401 (all end in signed out)', async () => {
    const { store, session } = await saved();
    session.set({ status: 'unauthenticated', userId: null, org: null });
    await settle();
    expect(await store.keys()).toEqual([]);
  });

  it('drops a save that was waiting when the person signed out', async () => {
    jest.useFakeTimers();
    const { store, qc, cache, session } = track(setUp());
    qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    await persistQueryClientSave({ queryClient: qc, ...cache.persistOptions });
    session.set({ status: 'unauthenticated', userId: null, org: null });
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    await cache.flush();
    expect(await store.keys()).toEqual([]);
  });

  it('a clear the browser dropped on unload (sign-out reloads at once) is finished on the next load, nothing restored', async () => {
    const note = memoryNote();
    const disk = createMemoryStore();
    // This page: the record is on disk; sign-out asks for a clear that never completes (the page unloaded first).
    let unloading = false;
    const lost: KeyValueStore = { ...disk, clear: () => (unloading ? new Promise(() => undefined) : disk.clear()) };
    const page = track(setUp({ store: lost, note }));
    page.qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    await save(page.qc, page.cache);
    expect(await disk.keys()).not.toEqual([]);
    unloading = true;
    page.session.set({ status: 'unauthenticated', userId: null, org: null });
    await settle();
    expect(await disk.keys()).not.toEqual([]); // the clear was lost
    expect(note.isSet()).toBe(true); // ...but the note was written synchronously

    // The next load: same disk, same note. It deletes instead of restoring.
    const next = track(setUp({ store: disk, note }));
    expect(await next.cache.persistOptions.persister.restoreClient()).toBeUndefined();
    expect(await disk.keys()).toEqual([]);
    expect(note.isSet()).toBe(false); // finished: the load after that restores normally again
  });

  it('removes the note once the clear has finished, so the next load restores normally', async () => {
    const { store, qc, cache, session, note } = await saved();
    session.set({ status: 'unauthenticated', userId: null, org: null });
    await settle();
    await cache.flush();
    expect(await store.keys()).toEqual([]);
    expect((note as ReturnType<typeof memoryNote>).isSet()).toBe(false);
    session.set({ status: 'authenticated', userId: A.userId, org: A.organisationId });
    qc.setQueryData(['profile', 'preferences'], { theme: 'light' });
    await save(qc, cache);
    const next = track(setUp({ store, note }));
    expect(await next.cache.persistOptions.persister.restoreClient()).toBeDefined();
  });

  it('on an organisation switch: the previous person:organisation record is deleted', async () => {
    const { store, qc, cache, session } = await saved();
    const before = recordKey(A, VERSION);
    expect(await store.keys()).toContain(before);
    session.set({ org: 'org-2' });
    await settle();
    expect(await store.keys()).not.toContain(before);
    qc.setQueryData(['profile', 'preferences'], { theme: 'light' });
    await save(qc, cache);
    expect(await store.keys()).toEqual(expect.arrayContaining([recordKey({ userId: A.userId, organisationId: 'org-2' }, VERSION)]));
    expect(await store.keys()).not.toContain(before);
  });
});

describe('restored', () => {
  async function storeFor(owner = A) {
    const ctx = track(setUp({ userId: owner.userId, org: owner.organisationId }));
    ctx.qc.setQueryData(['workspace-host'], HOST);
    ctx.qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    await save(ctx.qc, ctx.cache);
    return ctx.store;
  }

  it('restores for the same person, on probation until the server confirms them', async () => {
    const store = await storeFor();
    const { qc, cache, session } = track(setUp({ store, status: 'loading', userId: null, org: null }));
    const client = await cache.persistOptions.persister.restoreClient();
    expect(client?.clientState.queries.map((q) => q.queryKey)).toEqual(expect.arrayContaining([['workspace-host'], ['profile', 'preferences']]));
    expect(client?.buster).toBe(VERSION);
    // Nothing is written while on probation.
    await cache.persistOptions.persister.persistClient({ timestamp: Date.now(), buster: VERSION, clientState: { queries: [], mutations: [] } });
    await cache.flush();
    expect((await savedRecord(store))!.record.client.clientState.queries.length).toBe(2);
    session.set({ status: 'authenticated', userId: A.userId, org: A.organisationId });
    await settle();
    expect(await store.keys()).toContain(recordKey(A, VERSION));
    void qc;
  });

  it('another person signs in: the restored cache leaves memory and the store before it can render', async () => {
    const store = await storeFor();
    const { qc, cache, session } = track(setUp({ store, status: 'loading', userId: null, org: null }));
    await act(async () => {
      render(
        <AppQueryClientProvider client={qc} persisted={cache}>
          <div />
        </AppQueryClientProvider>,
      );
    });
    await waitFor(() => expect(qc.getQueryData(['profile', 'preferences'])).toEqual({ theme: 'dark' }));
    session.set({ status: 'authenticated', userId: 'user-b', org: 'org-1' });
    expect(qc.getQueryData(['profile', 'preferences'])).toBeUndefined(); // synchronously, in the session event
    await settle();
    expect(await store.keys()).toEqual([]);
  });

  it('same person, another organisation: emptied once the organisation is confirmed', async () => {
    const store = await storeFor();
    const { qc, cache, session } = track(setUp({ store, status: 'loading', userId: null, org: null }));
    await cache.persistOptions.persister.restoreClient();
    qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    session.set({ status: 'authenticated', userId: A.userId, org: 'org-2' });
    await settle();
    expect(qc.getQueryData(['profile', 'preferences'])).toBeUndefined();
    expect(await store.keys()).toEqual([]);
  });

  it('the session answered "signed out" before the store did: nothing is restored', async () => {
    const store = await storeFor();
    const { cache } = track(setUp({ store, status: 'unauthenticated', userId: null, org: null }));
    expect(await cache.persistOptions.persister.restoreClient()).toBeUndefined();
    expect(await store.keys()).toEqual([]);
  });

  it('signed out while on probation: the restored cache leaves memory too', async () => {
    const store = await storeFor();
    const { qc, cache, session } = track(setUp({ store, status: 'loading', userId: null, org: null }));
    await cache.persistOptions.persister.restoreClient();
    qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    session.set({ status: 'unauthenticated' });
    expect(qc.getQueryData(['profile', 'preferences'])).toBeUndefined();
    await settle();
    expect(await store.keys()).toEqual([]);
  });

  it('shows the saved answer at once, then asks the server again in the background', async () => {
    const store = await storeFor();
    const { qc, cache } = track(setUp({ store }));
    let answer: (value: { theme: string }) => void = () => undefined;
    const queryFn = jest.fn(() => new Promise<{ theme: string }>((resolve) => { answer = resolve; }));
    function Theme() {
      const { data } = useQuery({ queryKey: ['profile', 'preferences'], queryFn, staleTime: 10 * 60_000 });
      return <p>{data ? (data as { theme: string }).theme : 'none'}</p>;
    }
    render(
      <AppQueryClientProvider client={qc} persisted={cache}>
        <Theme />
      </AppQueryClientProvider>,
    );
    await screen.findByText('dark');
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1)); // in the background, the saved answer still shown
    expect(screen.getByText('dark')).toBeTruthy();
    await act(async () => answer({ theme: 'fresh' }));
    await screen.findByText('fresh');
    expect(queryFn).toHaveBeenCalledTimes(1);
  });
});

describe('security review follow-ups (2026-12-26)', () => {
  const savedKeys = async (store: KeyValueStore) => ((await savedRecord(store))?.record.client.clientState.queries ?? []).map((q: { queryKey: unknown[] }) => q.queryKey);

  it('saves the workspace only once it is set up, and the host only when settled', async () => {
    const { store, qc, cache } = track(setUp());
    qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    qc.setQueryData(['manager-workspace'], null);
    qc.setQueryData(['workspace-host'], { state: 'renamed', defaultUrl: 'x', workspaceBaseDomain: 'y', canonicalUrl: 'https://new.crewflow.test' });
    await save(qc, cache);
    expect(await savedKeys(store)).toEqual([['profile', 'preferences']]);
    qc.setQueryData(['manager-workspace'], { id: 'w1', name: 'Acme', onboardingCompletedAt: null, schemaStatus: 'READY' });
    await save(qc, cache);
    expect(await savedKeys(store)).toEqual([['profile', 'preferences']]);
    qc.setQueryData(['manager-workspace'], { id: 'w1', name: 'Acme', onboardingCompletedAt: '2026-02-01', schemaStatus: 'CREATING' });
    await save(qc, cache);
    expect(await savedKeys(store)).toEqual([['profile', 'preferences']]);
    qc.setQueryData(['manager-workspace'], { id: 'w1', name: 'Acme', onboardingCompletedAt: '2026-02-01', schemaStatus: 'READY' });
    qc.setQueryData(['workspace-host'], HOST);
    await save(qc, cache);
    expect(await savedKeys(store)).toEqual(expect.arrayContaining([['manager-workspace'], ['workspace-host']]));
  });

  it('keeps only true/false flags from the permission list', async () => {
    const { store, qc, cache } = track(setUp());
    qc.setQueryData(['auth', 'capabilities'], { 'offer.send': true, 'payroll.approve': false, note: 'SECRET', nested: { a: true } });
    await save(qc, cache);
    const saved = await savedRecord(store);
    expect(saved!.record.client.clientState.queries[0].state.data).toEqual({ 'offer.send': true, 'payroll.approve': false });
  });

  it('an organisation switch in one page load never writes the old organisation\'s answers under the new key', async () => {
    const { store, qc, cache, session } = track(setUp());
    qc.setQueryData(['manager-workspace'], { id: 'w1', name: 'ORG-ONE-SENTINEL', onboardingCompletedAt: '2026-02-01', schemaStatus: 'READY' });
    await save(qc, cache);
    session.set({ org: 'org-2' });
    await settle();
    expect(qc.getQueryData(['manager-workspace'])).toBeUndefined(); // dropped from memory too
    qc.setQueryData(['profile', 'preferences'], { theme: 'light' });
    await save(qc, cache);
    const saved = await savedRecord(store);
    expect(saved!.key).toBe(recordKey({ userId: A.userId, organisationId: 'org-2' }, VERSION));
    expect(saved!.json).not.toContain('ORG-ONE-SENTINEL');
  });

  it('a restore that finishes after the timeout changes nothing, and saving still works', async () => {
    const ctx = track(setUp());
    ctx.qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    await save(ctx.qc, ctx.cache);
    const real = ctx.store;
    let releaseGet: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (releaseGet = resolve));
    const slow: KeyValueStore = { ...real, get: async (key) => { await gate; return real.get(key); }, set: real.set, del: real.del, keys: real.keys, clear: real.clear };
    const { qc, cache, session } = track(setUp({ store: slow, status: 'loading', userId: null, org: null }));
    const restored = cache.persistOptions.persister.restoreClient();
    expect(await restored).toBeUndefined(); // 500 ms
    releaseGet();
    await settle();
    expect(await real.keys()).toContain(recordKey(A, VERSION)); // the late read deleted nothing
    session.set({ status: 'authenticated', userId: A.userId, org: A.organisationId });
    await settle();
    qc.setQueryData(['profile', 'preferences'], { theme: 'light' });
    await save(qc, cache);
    expect((await savedRecord(real))!.record.client.clientState.queries[0].state.data).toEqual({ theme: 'light' }); // not on probation
  });

  it('signing out while a record is being written leaves nothing behind, not even the pointer', async () => {
    const base = createMemoryStore();
    let releaseSet: () => void = () => undefined;
    let held = false;
    const store: KeyValueStore = {
      ...base,
      get: base.get, del: base.del, keys: base.keys, clear: base.clear,
      set: async (key, value) => {
        if (!held && key !== POINTER_KEY) {
          held = true;
          await new Promise<void>((resolve) => (releaseSet = resolve));
        }
        await base.set(key, value);
      },
    };
    const { qc, cache, session } = track(setUp({ store }));
    qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    await persistQueryClientSave({ queryClient: qc, ...cache.persistOptions });
    const flushing = cache.flush();
    await settle();
    session.set({ status: 'unauthenticated', userId: null, org: null });
    releaseSet();
    await flushing;
    await cache.flush();
    await settle();
    expect(await base.keys()).toEqual([]);
  });

  it('re-saving an entry never extends it past the maximum age of the server answer', async () => {
    let clock = 10 * MAX_AGE_MS;
    const { store, qc, cache } = track(setUp({ now: () => clock }));
    qc.setQueryData(['profile', 'preferences'], { theme: 'dark' }, { updatedAt: clock - MAX_AGE_MS - 1 });
    qc.setQueryData(['workspace-host'], HOST, { updatedAt: clock });
    await save(qc, cache);
    expect(await savedKeys(store)).toEqual([['workspace-host']]);
    clock += 1;
  });
});

describe('security review of #527 (2026-12-26)', () => {
  const state = (data: unknown, extra: Record<string, unknown> = {}) => ({
    data, dataUpdateCount: 3, dataUpdatedAt: Date.now() - 1_000, error: null, errorUpdateCount: 0, errorUpdatedAt: 0,
    fetchFailureCount: 0, fetchFailureReason: null, fetchMeta: null, isInvalidated: false, status: 'success', fetchStatus: 'idle', ...extra,
  });
  async function plant(store: KeyValueStore, queries: unknown[], savedAt = Date.now()) {
    const key = recordKey(A, VERSION);
    await store.set(key, JSON.stringify({ owner: A, appVersion: VERSION, savedAt, client: { timestamp: savedAt, buster: VERSION, clientState: { mutations: [], queries } } }));
    await store.set(POINTER_KEY, key);
  }

  it('saves no error or fetch counters: the state written is a fixed field list', async () => {
    const { store, qc, cache } = track(setUp());
    let fail = true;
    const queryFn = async () => { if (fail) throw new Error('down'); return { canApprovePayroll: true }; };
    await qc.fetchQuery({ queryKey: ['auth', 'capabilities'], queryFn }).catch(() => undefined);
    fail = false;
    await qc.fetchQuery({ queryKey: ['auth', 'capabilities'], queryFn, staleTime: 0 });
    expect(qc.getQueryState(['auth', 'capabilities'])?.errorUpdateCount).toBe(1);
    await save(qc, cache);
    const saved = (await savedRecord(store))!.record.client.clientState.queries.find((q: { queryKey: unknown[] }) => q.queryKey[0] === 'auth');
    expect(saved.state).toEqual({
      data: { canApprovePayroll: true }, dataUpdatedAt: expect.any(Number), dataUpdateCount: 0, error: null, errorUpdateCount: 0, errorUpdatedAt: 0,
      fetchFailureCount: 0, fetchFailureReason: null, fetchMeta: null, isInvalidated: true, status: 'success', fetchStatus: 'idle',
    });
  });

  it('a restored permission list (even a planted errorUpdateCount) is never a fresh answer until the server answers', async () => {
    const disk = createMemoryStore();
    await plant(disk, [{ queryKey: ['auth', 'capabilities'], queryHash: '["auth","capabilities"]', state: state({ canApprovePayroll: true }, { errorUpdateCount: 5, errorUpdatedAt: 1 }) }]);
    let releaseRead: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { releaseRead = resolve; });
    const store: KeyValueStore = { ...disk, get: async (key) => { await held; return disk.get(key); } };
    const { qc, cache } = track(setUp({ store }));
    let answer: (value: unknown) => void = () => undefined;
    const queryFn = () => new Promise((resolve) => { answer = resolve; });
    function Approve() {
      const result = useQuery({ queryKey: ['auth', 'capabilities'], queryFn });
      const fresh = freshAnswer(result) as { canApprovePayroll?: boolean } | undefined;
      return <p>{`shown:${(result.data as { canApprovePayroll?: boolean } | undefined)?.canApprovePayroll ?? '-'} fresh:${fresh?.canApprovePayroll ?? '-'}`}</p>;
    }
    render(<AppQueryClientProvider client={qc} persisted={cache}><Approve /></AppQueryClientProvider>);
    expect(screen.queryByText(/shown:/)).toBeNull(); // the app renders once the restore has finished
    await act(async () => { releaseRead(); });
    await screen.findByText('shown:true fresh:-'); // restored: shown, never fresh
    await act(async () => { answer({ canApprovePayroll: false }); });
    await screen.findByText('shown:false fresh:false'); // only the server's answer is fresh
  });

  it('an observer mounted before the restored state is hydrated still never sees it as fresh', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let answer: (value: unknown) => void = () => undefined;
    const queryFn = () => new Promise((resolve) => { answer = resolve; });
    function Approve() {
      const result = useQuery({ queryKey: ['auth', 'capabilities'], queryFn, staleTime: Infinity });
      const fresh = freshAnswer(result) as { canApprovePayroll?: boolean } | undefined;
      return <p>{`shown:${(result.data as { canApprovePayroll?: boolean } | undefined)?.canApprovePayroll ?? '-'} fresh:${fresh?.canApprovePayroll ?? '-'}`}</p>;
    }
    render(<QueryClientProvider client={qc}><Approve /></QueryClientProvider>);
    await screen.findByText('shown:- fresh:-');
    const planted = sanitizeClient({ timestamp: 0, buster: VERSION, clientState: { mutations: [], queries: [
      { queryKey: ['auth', 'capabilities'], queryHash: 'x', state: state({ canApprovePayroll: true }, { errorUpdateCount: 5, errorUpdatedAt: 1, dataUpdatedAt: Date.now() + 10_000 }) as never },
    ] } }, Date.now());
    await act(async () => { hydrate(qc, planted.clientState); });
    await screen.findByText('shown:true fresh:-');
    await act(async () => { answer({ canApprovePayroll: false }); });
    await screen.findByText('shown:false fresh:false');
  });

  it.each([
    ['hangs', () => new Promise<unknown>(() => undefined)],
    ['fails', () => Promise.reject(new Error('IndexedDB broke'))],
  ])('a store that %s never leaves the app on a blank screen: it renders by the restore timeout', async (_label, get) => {
    const store: KeyValueStore = { ...createMemoryStore(), get };
    const { qc, cache } = track(setUp({ store }));
    const started = Date.now();
    render(<AppQueryClientProvider client={qc} persisted={cache}><p>app</p></AppQueryClientProvider>);
    await screen.findByText('app', undefined, { timeout: 2_000 });
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('a gate that waits on isLoading mounts its children once across the restore (no double session bootstrap)', async () => {
    const store = createMemoryStore();
    await plant(store, [{ queryKey: ['workspace-host'], queryHash: 'x', state: state(HOST) }]);
    const { qc, cache } = track(setUp({ store }));
    const mounts = jest.fn();
    function Bootstrap() {
      useEffect(() => { mounts(); }, []);
      return <p>app</p>;
    }
    function Gate({ children }: { children: ReactNode }) {
      const { isLoading } = useQuery({ queryKey: ['workspace-host'], queryFn: async () => HOST });
      return isLoading ? null : <>{children}</>;
    }
    render(<AppQueryClientProvider client={qc} persisted={cache}><Gate><Bootstrap /></Gate></AppQueryClientProvider>);
    await screen.findByText('app');
    await waitFor(() => expect(qc.getQueryState(['workspace-host'])?.dataUpdateCount).toBeGreaterThan(0));
    expect(mounts).toHaveBeenCalledTimes(1);
  });

  it('derives the hash from the key: a planted hash never puts data under another key', async () => {
    const store = createMemoryStore();
    await plant(store, [{ queryKey: ['profile', 'preferences'], queryHash: '["payroll","runs"]', state: state({ theme: 'dark' }) }]);
    const { cache } = track(setUp({ store }));
    const client = await cache.persistOptions.persister.restoreClient();
    expect(client?.clientState.queries.map((q) => q.queryHash)).toEqual([hashKey(['profile', 'preferences'])]);
    const qc = new QueryClient();
    hydrate(qc, client!.clientState);
    expect(qc.getQueryCache().find({ queryKey: ['payroll', 'runs'] })).toBeUndefined();
    expect(qc.getQueryData(['profile', 'preferences'])).toEqual({ theme: 'dark' });
  });

  it('another tab signing out stops a pending and an in-flight write in this tab (shared stamp)', async () => {
    const note = memoryNote();
    const store = createMemoryStore();
    const tabA = track(setUp({ store, note }));
    const tabB = track(setUp({ store, note }));
    // Pending in B, then A signs out (or empties the store any other way): B's save is dropped.
    tabB.qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    await persistQueryClientSave({ queryClient: tabB.qc, ...tabB.cache.persistOptions });
    await tabA.cache.discard();
    await tabB.cache.flush();
    expect(await store.keys()).toEqual([]);
    // In flight in B: the store answers slowly, A empties it in the middle.
    let releaseGet: () => void = () => undefined;
    const slow: KeyValueStore = { ...store, get: async (key) => { await new Promise<void>((resolve) => { releaseGet = resolve; }); return store.get(key); } };
    const tabC = track(setUp({ store: slow, note }));
    tabC.qc.setQueryData(['profile', 'preferences'], { theme: 'light' });
    await persistQueryClientSave({ queryClient: tabC.qc, ...tabC.cache.persistOptions });
    const writing = tabC.cache.flush();
    await Promise.resolve();
    await tabA.cache.discard();
    releaseGet();
    await writing;
    expect(await store.keys()).toEqual([]);
  });

  it('does not restore a record saved in the future, and clamps an answer time to now', async () => {
    const store = createMemoryStore();
    await plant(store, [{ queryKey: ['profile', 'preferences'], queryHash: 'x', state: state({ theme: 'dark' }) }], Date.now() + 60 * 60_000);
    const { cache } = track(setUp({ store }));
    expect(await cache.persistOptions.persister.restoreClient()).toBeUndefined();
    const clamped = sanitizeClient({ timestamp: 0, buster: VERSION, clientState: { mutations: [], queries: [
      { queryKey: ['profile', 'preferences'], queryHash: 'x', state: state({ theme: 'dark' }, { dataUpdatedAt: 5_000 }) as never },
    ] } }, 1_000);
    expect(clamped.clientState.queries[0].state.dataUpdatedAt).toBe(1_000);
  });

  it('drops a restored entry whose kept fields have the wrong type', async () => {
    const store = createMemoryStore();
    await plant(store, [
      { queryKey: ['me'], queryHash: 'x', state: state({ id: A.userId, organisationId: A.organisationId, roles: [{ evil: true }], isPlatformAdmin: 'yes' }) },
      { queryKey: ['profile', 'preferences'], queryHash: 'y', state: state({ theme: { nested: 1 } }) },
      { queryKey: ['auth', 'capabilities'], queryHash: 'z', state: state({ canApprovePayroll: true }) },
    ]);
    const { cache } = track(setUp({ store }));
    const client = await cache.persistOptions.persister.restoreClient();
    expect(client?.clientState.queries.map((q) => q.queryKey)).toEqual([['auth', 'capabilities']]);
  });
});

describe('its two timers send no request (automatic-requests manifest: no-request)', () => {
  it('neither the restore timeout nor the write throttle fetches anything', async () => {
    const fetchSpy = jest.fn();
    const savedFetch = (globalThis as { fetch?: unknown }).fetch;
    (globalThis as { fetch?: unknown }).fetch = fetchSpy;
    const xhrOpen = jest.spyOn(XMLHttpRequest.prototype, 'open');
    try {
      // Restore timeout: a store that never answers.
      const never: KeyValueStore = { ...createMemoryStore(), get: () => new Promise(() => undefined) };
      const slow = track(setUp({ store: never }));
      expect(await slow.cache.persistOptions.persister.restoreClient()).toBeUndefined();
      // Write throttle: saves queued, then the window ends and the record is written.
      jest.useFakeTimers();
      const { store, qc, cache } = track(setUp());
      fillCache(qc);
      await persistQueryClientSave({ queryClient: qc, ...cache.persistOptions });
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      await cache.flush();
      expect(await savedRecord(store)).toBeDefined();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(xhrOpen).not.toHaveBeenCalled();
    } finally {
      xhrOpen.mockRestore();
      (globalThis as { fetch?: unknown }).fetch = savedFetch;
    }
  });
});

describe('liveSessionSource', () => {
  afterEach(() => markUnauthenticated());

  it('never takes the organisation from a restored /auth/me answer, only from one read in this page load', () => {
    const qc = new QueryClient();
    applyIdentityFromServer({ userId: 'user-a', sessionId: 's-1' });
    const source = liveSessionSource(qc);
    const restored = sanitizeClient({ timestamp: 1, buster: VERSION, clientState: { mutations: [], queries: [
      { queryKey: ['me'], queryHash: '["me"]', state: { data: { id: 'user-a', organisationId: 'org-old', roles: [] }, dataUpdateCount: 3, dataUpdatedAt: 1, error: null, errorUpdateCount: 0, errorUpdatedAt: 0, fetchFailureCount: 0, fetchFailureReason: null, fetchMeta: null, isInvalidated: false, status: 'success', fetchStatus: 'idle' } },
    ] } }, 2);
    hydrate(qc, restored.clientState);
    expect(qc.getQueryData(['me'])).toEqual({ id: 'user-a', organisationId: 'org-old', roles: [] });
    expect(source.getConfirmedOrganisationId()).toBeNull();
    qc.setQueryData(['me'], { id: 'user-a', organisationId: 'org-new', roles: [] });
    expect(source.getConfirmedOrganisationId()).toBe('org-new');
    qc.setQueryData(['me'], { id: 'user-b', organisationId: 'org-new', roles: [] });
    expect(source.getConfirmedOrganisationId()).toBeNull(); // someone else's answer
  });

  it("prefers the api layer's /auth/me answer when it is newer than the ['me'] query (organisation switch, M2 lag)", async () => {
    const qc = new QueryClient();
    applyIdentityFromServer({ userId: 'user-a', sessionId: 's-1' });
    let time = 1_000;
    const source = liveSessionSource(qc, () => time);
    const unsubscribe = source.subscribe(() => undefined);
    qc.setQueryData(['me'], { id: 'user-a', organisationId: 'org-1', roles: [] }, { updatedAt: 2_000 });
    expect(source.getConfirmedOrganisationId()).toBe('org-1');
    time = 3_000;
    const getSpy = jest.spyOn(axios, 'get').mockResolvedValue({ data: { id: 'user-a', sessionId: 's-2', organisationId: 'org-2', roles: [] } });
    try {
      await resolveIdentityViaCookie();
      await Promise.resolve();
      expect(source.getConfirmedOrganisationId()).toBe('org-2');
      time = 4_000;
      qc.setQueryData(['me'], { id: 'user-a', organisationId: 'org-2', roles: [] }, { updatedAt: 5_000 });
      expect(source.getConfirmedOrganisationId()).toBe('org-2');
    } finally {
      getSpy.mockRestore();
      unsubscribe();
    }
  });
});

describe('a session revoked while the only live connection is the realtime stream (review M3)', () => {
  const savedFetch = (globalThis as { fetch?: unknown }).fetch;
  let getSpy: jest.SpyInstance;
  beforeEach(() => {
    window.history.pushState({}, '', '/login'); // clearSessionAndRedirect does not navigate jsdom from here
  });
  afterEach(() => {
    getSpy?.mockRestore();
    (globalThis as { fetch?: unknown }).fetch = savedFetch;
    markUnauthenticated();
    localStorage.removeItem(EMPTIED_NOTE_KEY);
    window.history.pushState({}, '', '/');
  });

  async function savedForA() {
    // Signed in through the api layer's own /auth/me read, as on a real page load. This also replaces the api layer's
    // last /auth/me answer: the one an earlier test left (user-a in org-2, 'liveSessionSource' above) would otherwise be
    // first seen by this test's session source a millisecond after ['me'] was set, count as newer, save the record
    // under org-2, and the re-check's org-1 answer below would then empty it as an organisation switch (a timing flake).
    const bootSpy = jest.spyOn(axios, 'get').mockResolvedValue({ data: { id: 'user-a', sessionId: 's-1', organisationId: 'org-1', roles: [] } });
    try {
      expect(await resolveIdentityViaCookie()).toBe(true);
    } finally {
      bootSpy.mockRestore();
    }
    expect(getSessionStatus()).toBe('authenticated');
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createMemoryStore();
    const persisted = setUpPersistedQueryCache(qc, store)!;
    disposers.push(persisted);
    qc.setQueryData(['me'], { id: 'user-a', organisationId: 'org-1', roles: [] });
    qc.setQueryData(['profile', 'preferences'], { theme: 'dark' });
    await persistQueryClientSave({ queryClient: qc, ...persisted.persistOptions });
    await persisted.flush();
    expect(await store.keys()).not.toEqual([]);
    return { qc, store };
  }

  function streamRefused() {
    (globalThis as { fetch?: unknown }).fetch = jest.fn(async () => ({ ok: false, status: 401, headers: { get: () => null }, body: null }));
  }

  it('the stream is refused and /auth/me answers 401 → signed out and the saved record emptied', async () => {
    const { store } = await savedForA();
    streamRefused();
    getSpy = jest.spyOn(axios, 'get').mockRejectedValue(Object.assign(new axios.AxiosError('Unauthorized', '401'), { response: { status: 401, data: { message: 'Unauthorized' } } }));
    const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
    await waitFor(() => expect(getSessionStatus()).toBe('unauthenticated'));
    await waitFor(async () => expect(await store.keys()).toEqual([]));
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(String(getSpy.mock.calls[0][0])).toMatch(/\/auth\/me$/);
    handle.stop();
  });

  it('the stream is refused but /auth/me answers 200 → still signed in, nothing emptied', async () => {
    const { store } = await savedForA();
    streamRefused();
    getSpy = jest.spyOn(axios, 'get').mockResolvedValue({ data: { id: 'user-a', sessionId: 's-1', organisationId: 'org-1', roles: [] } });
    const handle = startRealtimeClient({ onEvent: jest.fn(), onStatusChange: jest.fn(), visibility: null });
    await waitFor(() => expect(getSpy).toHaveBeenCalledTimes(1));
    await settle();
    expect(getSessionStatus()).toBe('authenticated');
    expect(await store.keys()).not.toEqual([]);
    handle.stop();
  });
});

describe('without IndexedDB', () => {
  it('has no store, and the app runs on the memory cache alone', async () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, get: () => { throw new Error('SecurityError'); } });
    try {
      expect(isIndexedDbAvailable()).toBe(false);
      expect(openIndexedDbStore()).toBeNull();
      const qc = new QueryClient();
      expect(setUpPersistedQueryCache(qc, openIndexedDbStore())).toBeNull();
      function Hello() {
        const { data } = useQuery({ queryKey: ['workspace-host'], queryFn: async () => 'memory only' });
        return <p>{data ?? '...'}</p>;
      }
      render(
        <AppQueryClientProvider client={qc} persisted={null}>
          <Hello />
        </AppQueryClientProvider>,
      );
      await screen.findByText('memory only');
    } finally {
      if (saved) Object.defineProperty(globalThis, 'indexedDB', saved);
      else delete (globalThis as { indexedDB?: unknown }).indexedDB;
    }
  });
});

describe('readAppVersion', () => {
  it('is the built entry file name, or dev', () => {
    const doc = document.implementation.createHTMLDocument('x');
    expect(readAppVersion(doc)).toBe('dev');
    const script = doc.createElement('script');
    script.type = 'module';
    script.src = '/assets/index-Bx12abc.js';
    doc.head.appendChild(script);
    expect(readAppVersion(doc)).toBe('index-Bx12abc.js');
  });
});
