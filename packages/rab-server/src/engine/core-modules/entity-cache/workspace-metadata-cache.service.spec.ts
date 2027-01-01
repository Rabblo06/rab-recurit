import { Logger } from '@nestjs/common';

import { CoreEntityCacheService } from './core-entity-cache.service';
import { CachedResolvedSchema, WORKSPACE_ROUTING_EPOCH_ID, WORKSPACE_ROUTING_EPOCH_KIND, WorkspaceMetadataCacheService } from './workspace-metadata-cache.service';

/**
 * C2 (owner decision TO-5): the workspace routing cache's invalidation surface, on the real shared epoch mechanism
 * (CoreEntityCacheService) over an in-memory stand-in for Redis. The real-Redis, two-replica proof is
 * __tests__/integration/workspace-routing-every-replica.integration.spec.ts.
 */
class FakeRedis {
  readonly store = new Map<string, string>();
  readonly calls: string[] = [];
  failIncr = false;
  failAll = false;
  /** D-3 review LOW-1: a partial failure, only the GETs of keys this matches reject (the rest of Redis answers). */
  failGet: (key: string) => boolean = () => false;

  async get(key: string): Promise<string | null> {
    this.calls.push(`get ${key}`);
    if (this.failAll || this.failGet(key)) throw new Error('ECONNREFUSED');
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<'OK'> {
    this.calls.push(`set ${key}`);
    if (this.failAll) throw new Error('ECONNREFUSED');
    this.store.set(key, value);
    return 'OK';
  }

  async incr(key: string): Promise<number> {
    this.calls.push(`incr ${key}`);
    if (this.failAll || this.failIncr) throw new Error('ECONNREFUSED');
    const next = Number(this.store.get(key) ?? '0') + 1;
    this.store.set(key, String(next));
    return next;
  }
}

const WS_A = '00000000-0000-4000-8000-00000000000a';
const WS_B = '00000000-0000-4000-8000-00000000000b';
const resolution = (workspaceId: string, moduleVersion = 30): CachedResolvedSchema => ({
  schemaName: `workspace_${workspaceId.replace(/-/g, '')}`,
  schemaVersion: 1,
  moduleVersion,
});

function replica(redis: FakeRedis, enabled = true): WorkspaceMetadataCacheService {
  const values: Record<string, unknown> = { NODE_ENV: 'test', WORKSPACE_METADATA_CACHE_ENABLED: enabled, CORE_ENTITY_CACHE_ENABLED: false };
  const env = { get: (key: string) => values[key] };
  const core = new CoreEntityCacheService(env as never, { client: redis } as never);
  return new WorkspaceMetadataCacheService(env as never, core);
}

function counter(value: CachedResolvedSchema): { fetch: () => Promise<CachedResolvedSchema>; calls: () => number } {
  let n = 0;
  return {
    fetch: async () => {
      n += 1;
      return value;
    },
    calls: () => n,
  };
}

const dataKey = (workspaceId: string, epoch = '0') => `crewflow:test:entitycache:workspace_schema_resolution:${workspaceId}:v${epoch}`;
const routingEpochKey = `crewflow:test:entitycache:${WORKSPACE_ROUTING_EPOCH_KIND}:${WORKSPACE_ROUTING_EPOCH_ID}:epoch`;

describe('WorkspaceMetadataCacheService (C2 invalidation)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it('flag off: every resolve reads Postgres, Redis is never touched, invalidate / invalidateAll are no-ops', async () => {
    const redis = new FakeRedis();
    const cache = replica(redis, false);
    const f = counter(resolution(WS_A));
    await cache.resolveSchema(WS_A, f.fetch);
    await cache.resolveSchema(WS_A, f.fetch);
    await cache.invalidate(WS_A);
    await cache.invalidateAll();
    expect(f.calls()).toBe(2);
    expect(redis.calls).toEqual([]);
  });

  it('flag on: a warm resolve is a hit, and the routing stamp never reaches the caller', async () => {
    const cache = replica(new FakeRedis());
    const f = counter(resolution(WS_A));
    expect(await cache.resolveSchema(WS_A, f.fetch)).toEqual(resolution(WS_A));
    const second = await cache.resolveSchema(WS_A, f.fetch);
    expect(second).toEqual(resolution(WS_A));
    expect(Object.keys(second)).not.toContain('routingEpoch');
    expect(f.calls()).toBe(1);
  });

  it('invalidate(workspaceId) on one replica: the next resolve on ANOTHER replica (same Redis) reads Postgres', async () => {
    const redis = new FakeRedis();
    const a = replica(redis);
    const b = replica(redis);
    const f = counter(resolution(WS_A));
    await a.resolveSchema(WS_A, f.fetch);
    await b.resolveSchema(WS_A, f.fetch);
    expect(f.calls()).toBe(1); // b was served the entry a filled
    await a.invalidate(WS_A);
    await b.resolveSchema(WS_A, f.fetch);
    expect(f.calls()).toBe(2);
  });

  it('invalidateAll() (organisation suspension): every workspace on every replica reads Postgres on its next resolve', async () => {
    const redis = new FakeRedis();
    const a = replica(redis);
    const b = replica(redis);
    const fa = counter(resolution(WS_A));
    const fb = counter(resolution(WS_B));
    await a.resolveSchema(WS_A, fa.fetch);
    await a.resolveSchema(WS_B, fb.fetch);
    await b.invalidateAll();
    expect(redis.store.get(routingEpochKey)).toBe('1');
    await b.resolveSchema(WS_A, fa.fetch);
    await a.resolveSchema(WS_B, fb.fetch);
    expect([fa.calls(), fb.calls()]).toEqual([2, 2]);
    // ...and the refreshed value is cached again under the new routing epoch.
    await a.resolveSchema(WS_A, fa.fetch);
    expect(fa.calls()).toBe(2);
  });

  it('a cached value without the stamp (an older image) or with another stamp is never returned: Postgres decides', async () => {
    const stale = { schemaName: 'workspace_stale', schemaVersion: 1, moduleVersion: 30 };
    for (const planted of [stale, { ...stale, routingEpoch: '7' }]) {
      const redis = new FakeRedis();
      const cache = replica(redis);
      redis.store.set(dataKey(WS_A), JSON.stringify(planted));
      const f = counter(resolution(WS_A));
      expect(await cache.resolveSchema(WS_A, f.fetch)).toEqual(resolution(WS_A));
      expect(f.calls()).toBe(1);
    }
  });

  it('stamp mismatch while the INCR fails: the Postgres answer is returned (uncached), never the stale value', async () => {
    const redis = new FakeRedis();
    const cache = replica(redis);
    redis.store.set(dataKey(WS_A), JSON.stringify({ schemaName: 'workspace_stale', schemaVersion: 1, moduleVersion: 30, routingEpoch: '9' }));
    redis.failIncr = true;
    const f = counter(resolution(WS_A));
    expect(await cache.resolveSchema(WS_A, f.fetch)).toEqual(resolution(WS_A));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/INVALIDATE failed for workspace_schema_resolution/));
  });

  it('race: a fill that read the routing epoch BEFORE invalidateAll() is never served after it', async () => {
    const redis = new FakeRedis();
    const cache = replica(redis);
    let release!: (value: CachedResolvedSchema) => void;
    const slow = new Promise<CachedResolvedSchema>((resolve) => (release = resolve));
    const reader = cache.resolveSchema(WS_A, () => slow); // reads epoch 0, then waits in "Postgres"
    await new Promise((r) => setTimeout(r, 10));
    await cache.invalidateAll(); // the suspension commits and clears
    release({ schemaName: 'workspace_pre_suspension', schemaVersion: 1, moduleVersion: 30 });
    await reader; // writes its pre-clear value back, stamped with the OLD routing epoch
    const f = counter(resolution(WS_A));
    expect(await cache.resolveSchema(WS_A, f.fetch)).toEqual(resolution(WS_A));
    expect(f.calls()).toBe(1);
  });

  it('Redis down: resolve falls through to Postgres, invalidate / invalidateAll resolve and log, never throw', async () => {
    const redis = new FakeRedis();
    redis.failAll = true;
    const cache = replica(redis);
    const f = counter(resolution(WS_A));
    expect(await cache.resolveSchema(WS_A, f.fetch)).toEqual(resolution(WS_A));
    await expect(cache.invalidate(WS_A)).resolves.toBeUndefined();
    await expect(cache.invalidateAll()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/INVALIDATE failed for workspace_schema_resolution:/));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/INVALIDATE failed for workspace_schema_map:all/));
  });

  // D-3 review LOW-1: an unreadable epoch used to read as '0', so a partial failure served a v0 value an invalidation had made
  // stale. Now the cache is bypassed entirely: fetch is called and nothing is written back.
  it.each([
    ['the kind epoch (workspace_schema_resolution)', (k: string) => k.endsWith(`:workspace_schema_resolution:${WS_A}:epoch`)],
    ['the routing epoch (workspace_schema_map:all)', (k: string) => k === routingEpochKey],
  ])('LOW-1: the GET of %s rejects while a v0 value is readable: Postgres decides, and nothing is written', async (_label, failing) => {
    const redis = new FakeRedis();
    const cache = replica(redis);
    // A v0 value stamped with routing epoch '0' (what a fill before an invalidation left behind), plus a bumped kind epoch.
    const stale = { schemaName: 'workspace_stale', schemaVersion: 1, moduleVersion: 30, routingEpoch: '0' };
    redis.store.set(dataKey(WS_A, '0'), JSON.stringify(stale));
    redis.store.set(`crewflow:test:entitycache:workspace_schema_resolution:${WS_A}:epoch`, '1');
    redis.failGet = failing;
    const f = counter(resolution(WS_A));
    expect(await cache.resolveSchema(WS_A, f.fetch)).toEqual(resolution(WS_A));
    expect(f.calls()).toBe(1);
    expect(redis.calls.filter((c) => c.startsWith('set '))).toEqual([]);
    expect(redis.calls).not.toContain(`get ${dataKey(WS_A, '0')}`);
  });

  it('LOW-1: CoreEntityCacheService.getOrFetch with an unreadable epoch skips the cached read and the write-back', async () => {
    const redis = new FakeRedis();
    const env = { get: (key: string) => ({ NODE_ENV: 'test', CORE_ENTITY_CACHE_ENABLED: true })[key as 'NODE_ENV'] };
    const core = new CoreEntityCacheService(env as never, { client: redis } as never);
    redis.store.set('crewflow:test:entitycache:user:u1:v0', JSON.stringify({ id: 'u1', stale: true }));
    redis.failGet = (k) => k.endsWith(':epoch');
    let calls = 0;
    const value = await core.getOrFetch('user', 'u1', async () => {
      calls += 1;
      return { id: 'u1', stale: false };
    }, true);
    expect(value).toEqual({ id: 'u1', stale: false });
    expect(calls).toBe(1);
    expect(redis.calls.filter((c) => !c.endsWith(':epoch'))).toEqual([]);
    expect(await core.currentEpoch('user', 'u1', true)).toBe('0'); // the public helper keeps its '0' contract
    expect(await core.currentEpochOrNull('user', 'u1', true)).toBeNull();
  });

  it('a throwing shared mechanism is caught and logged (the state change that called it never fails)', async () => {
    const env = { get: (key: string) => (key === 'WORKSPACE_METADATA_CACHE_ENABLED' ? true : 'test') };
    const core = { invalidate: async () => Promise.reject(new TypeError('boom')) };
    const cache = new WorkspaceMetadataCacheService(env as never, core as never);
    await expect(cache.invalidate(WS_A)).resolves.toBeUndefined();
    await expect(cache.invalidateAll()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/workspace routing cache invalidation failed for .*: TypeError/));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/invalidation \(all workspaces\) failed: TypeError/));
  });

  it('a fetch refusal (WorkspaceRoutingError) propagates and caches nothing', async () => {
    const redis = new FakeRedis();
    const cache = replica(redis);
    const refusal = Object.assign(new Error('Workspace routing refused.'), { name: 'WorkspaceRoutingError', code: 'upgrading' });
    await expect(cache.resolveSchema(WS_A, async () => Promise.reject(refusal))).rejects.toBe(refusal);
    expect([...redis.store.keys()].some((k) => k.includes(':v'))).toBe(false);
  });
});
