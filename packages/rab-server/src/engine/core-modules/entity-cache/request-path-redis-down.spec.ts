import { AuthCacheRedisClientProvider } from '../auth/services/auth-cache-redis-client.provider';
import { AuthContextCacheService } from '../auth/services/auth-context-cache.service';
import { UserSessionCacheService } from '../auth/services/user-session-cache.service';
import type { EnvironmentService } from '../environment/environment.service';
import { CoreEntityCacheService } from './core-entity-cache.service';

/**
 * Step 6 (Redis set up properly), item 4: the request-path cache profile against a DEAD Redis. Every cache on the request
 * path answers correctly from its source of truth (the `fetch` callback stands in for PostgreSQL), and does so quickly: no
 * offline queue, one retry, short timeouts (redis-connection-profiles.ts REQUEST_PATH_CACHE_REDIS_OPTIONS). Nothing here
 * needs a running Redis or database: port 1 on loopback refuses every connection.
 */
const DEAD_REDIS = 'redis://127.0.0.1:1';

/** Each call must finish well inside this, Redis down or not (the profile's connect timeout is 500 ms, command 150 ms). */
const BOUND_MS = 1_500;

function envFor(values: Record<string, unknown>): EnvironmentService {
  return { get: (key: string) => values[key] } as unknown as EnvironmentService;
}

async function timed<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = Date.now();
  const value = await work();
  return { value, ms: Date.now() - started };
}

describe('request-path caches with Redis down (Step 6)', () => {
  jest.setTimeout(20_000);

  const env = envFor({
    REDIS_URL: DEAD_REDIS,
    NODE_ENV: 'test',
    APP_SECRET: 'k'.repeat(64),
    USER_SESSION_CACHE_ENABLED: true,
    AUTH_CONTEXT_CACHE_ENABLED: true,
    CORE_ENTITY_CACHE_ENABLED: true,
  });
  let provider: AuthCacheRedisClientProvider;

  beforeAll(() => {
    provider = new AuthCacheRedisClientProvider(env);
  });
  afterAll(async () => {
    await provider.onModuleDestroy();
  });

  it('CoreEntityCacheService.getOrFetch returns the database answer (hit and null alike), bounded', async () => {
    const cache = new CoreEntityCacheService(env, provider);
    const fetch = jest.fn(async () => ({ id: 'u-1', displayName: 'From PostgreSQL' }));
    for (let i = 0; i < 3; i++) {
      const { value, ms } = await timed(() => cache.getOrFetch('user', 'u-1', fetch));
      expect(value).toEqual({ id: 'u-1', displayName: 'From PostgreSQL' });
      expect(ms).toBeLessThan(BOUND_MS);
    }
    // Never served from a cache that is not there: the source of truth was asked every time.
    expect(fetch).toHaveBeenCalledTimes(3);
    const { value: missing } = await timed(() => cache.getOrFetch('user', 'u-2', async () => null));
    expect(missing).toBeNull();
    // invalidate never throws (its failure is bounded by the data TTL).
    await expect(cache.invalidate('user', 'u-1')).resolves.toBeUndefined();
  });

  it('UserSessionCacheService: get is a miss (null), set reports nothing written, deletes report failure — the session is read from PostgreSQL', async () => {
    const cache = new UserSessionCacheService(env, provider);
    const projection = { sessionId: 's', userId: 'u', organisationId: 'o', applicationTarget: 'console', absoluteExpiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    const read = await timed(() => cache.get('a'.repeat(64)));
    expect(read.value).toBeNull();
    expect(read.ms).toBeLessThan(BOUND_MS);
    const write = await timed(() => cache.set('a'.repeat(64), projection));
    expect(write.value).toBe(false);
    expect(write.ms).toBeLessThan(BOUND_MS);
    // C1 deletes: bounded, never thrown, reported as not done (and logged by the service).
    const removed = await timed(() => cache.invalidate({ kind: 'user', userId: 'u' }, 'logout'));
    expect(removed.value.ok).toBe(false);
    expect(removed.ms).toBeLessThan(BOUND_MS);
    const one = await timed(() => cache.invalidateEntry('a'.repeat(64), projection));
    expect(one.value).toBe(false);
    expect(one.ms).toBeLessThan(BOUND_MS);
  });

  it('AuthContextCacheService: get is a miss (null), never a stale grant, and set resolves', async () => {
    const cache = new AuthContextCacheService(env, provider);
    const read = await timed(() => cache.get('crewflow:test:authctx:org:sid:none:1'));
    expect(read.value).toBeNull();
    expect(read.ms).toBeLessThan(BOUND_MS);
    await expect(cache.set('crewflow:test:authctx:org:sid:none:1', {} as never, { userId: 'u', organisationId: 'org', sessionId: 'sid' })).resolves.toBeUndefined();
  });
});
