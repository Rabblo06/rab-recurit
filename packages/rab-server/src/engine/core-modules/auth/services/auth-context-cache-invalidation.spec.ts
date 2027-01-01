import { Logger } from '@nestjs/common';

import type { EnvironmentService } from '../../environment/environment.service';
import { cacheDeleteBreakerOpen, resetCacheDeleteBreakerForTests } from '../../session-snapshot-cache/cache-delete-breaker';
import { awaitAllPendingCacheDeletes } from '../../session-snapshot-cache/pending-cache-deletes';
import type { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import {
  AUTH_CONTEXT_CACHE_NOT_CLEARED,
  AuthContextCacheNotClearedException,
  assertAuthContextCacheInvalidated,
  currentAuthContextCacheInvalidatorForTests,
  describeAuthContextCacheTarget,
  invalidateAuthContextCache,
  registerAuthContextCacheInvalidator,
  unregisterAuthContextCacheInvalidator,
} from './auth-context-cache-invalidation';
import { AUTH_CONTEXT_CACHE_TTL_SECONDS, AuthContextCacheService, type CachedSnapshotData } from './auth-context-cache.service';

/** A small in-memory Redis: strings and sorted sets, MULTI applied in order, optional failure injection. */
class FakeRedis {
  readonly strings = new Map<string, { value: string; ttl: number }>();
  /** Sorted sets: member -> score. */
  readonly sets = new Map<string, Map<string, number>>();
  failNext: 'smembers' | 'exec' | null = null;
  /** Called between passes, to add a concurrent fill. */
  onSmembers: (() => void) | null = null;

  async get(key: string): Promise<string | null> {
    return this.strings.get(key)?.value ?? null;
  }
  async del(...keys: string[]): Promise<number> {
    let n = 0;
    for (const k of keys) if (this.strings.delete(k)) n++;
    return n;
  }
  async zrange(key: string, _start: number, _stop: number): Promise<string[]> {
    if (this.failNext === 'smembers') {
      this.failNext = null;
      throw new Error('Command timed out crewflow:test:authctx:idx:user:secret');
    }
    const members = [...(this.sets.get(key)?.keys() ?? [])];
    const hook = this.onSmembers;
    this.onSmembers = null;
    hook?.();
    return members;
  }
  multi() {
    const ops: Array<() => unknown> = [];
    const tx = {
      set: (k: string, v: string, _ex: string, ttl: number) => (ops.push(() => (this.strings.set(k, { value: v, ttl }), 'OK')), tx),
      zadd: (k: string, score: number, m: string) => (ops.push(() => (this.sets.set(k, new Map([...(this.sets.get(k) ?? []), [m, score]])), 1)), tx),
      zremrangebyscore: (k: string, _min: string, max: string) =>
        (ops.push(() => {
          const bound = Number(max.replace('(', ''));
          const set = this.sets.get(k);
          let n = 0;
          for (const [m, score] of set ?? []) if (score < bound && set!.delete(m)) n++;
          return n;
        }),
        tx),
      expire: () => (ops.push(() => 1), tx),
      del: (...keys: string[]) => (ops.push(() => keys.filter((k) => this.strings.delete(k)).length), tx),
      zrem: (k: string, ...members: string[]) => (ops.push(() => members.filter((m) => this.sets.get(k)?.delete(m)).length), tx),
      exec: async () => {
        if (this.failNext === 'exec') {
          this.failNext = null;
          return null;
        }
        return ops.map((op) => [null, op()] as [null, unknown]);
      },
    };
    return tx;
  }
}

const DATA: CachedSnapshotData = {
  accountStatus: 'active' as CachedSnapshotData['accountStatus'],
  mustResetPassword: false,
  roles: ['manager'],
  isPlatformAdmin: false,
  maintenanceModeEnabled: false,
  organisationSuspended: false,
  effectivePermissions: ['schedule.view'],
};

function build(enabled = true) {
  const redis = new FakeRedis();
  const values: Record<string, unknown> = { APP_SECRET: 'Zk3q8LmW1xT0vB7nR5cY2pH9dF4sJ6gA', AUTH_CONTEXT_CACHE_ENABLED: enabled, NODE_ENV: 'test' };
  const env = { get: (k: string) => values[k] } as unknown as EnvironmentService;
  const service = new AuthContextCacheService(env, { client: redis } as unknown as AuthCacheRedisClientProvider);
  return { service, redis };
}

const A = { userId: 'user-a', organisationId: 'org-1', sessionId: 'sid-a1' };
const A2 = { userId: 'user-a', organisationId: 'org-1', sessionId: 'sid-a2' };
const B = { userId: 'user-b', organisationId: 'org-1', sessionId: 'sid-b1' };

describe('AuthContextCacheService index sets and invalidate (L2)', () => {
  afterEach(async () => {
    await awaitAllPendingCacheDeletes(200);
    resetCacheDeleteBreakerForTests();
  });

  it('an entry is written with a 60 s TTL and listed under its user, organisation and session', async () => {
    const { service, redis } = build();
    await service.set('k-a1', DATA, A);
    expect(redis.strings.get('k-a1')?.ttl).toBe(AUTH_CONTEXT_CACHE_TTL_SECONDS);
    expect(AUTH_CONTEXT_CACHE_TTL_SECONDS).toBe(60);
    for (const target of [{ kind: 'user', userId: A.userId }, { kind: 'organisation', organisationId: A.organisationId }, { kind: 'session', sessionId: A.sessionId }] as const) {
      expect(redis.sets.get(service.indexKey(target))?.has('k-a1')).toBe(true);
    }
    expect(await service.get('k-a1')).toEqual(DATA);
  });

  it('a user target deletes every session of that user and nobody else', async () => {
    const { service, redis } = build();
    await service.set('k-a1', DATA, A);
    await service.set('k-a2', DATA, A2);
    await service.set('k-b1', DATA, B);
    expect(await service.invalidate({ kind: 'user', userId: 'user-a' }, 'account_suspended')).toEqual({ ok: true, deleted: 2 });
    expect(await service.get('k-a1')).toBeNull();
    expect(await service.get('k-a2')).toBeNull();
    expect(await service.get('k-b1')).toEqual(DATA);
    expect(redis.sets.get(service.indexKey({ kind: 'user', userId: 'user-a' }))?.size ?? 0).toBe(0);
  });

  it('an organisation target (a role edit) deletes every holder in it; a session target only that session', async () => {
    const { service } = build();
    await service.set('k-a1', DATA, A);
    await service.set('k-a2', DATA, A2);
    await service.set('k-b1', DATA, B);
    expect(await service.invalidate({ kind: 'session', sessionId: 'sid-a2' }, 'logout')).toEqual({ ok: true, deleted: 1 });
    expect(await service.get('k-a1')).toEqual(DATA);
    expect(await service.invalidate({ kind: 'organisation', organisationId: 'org-1' }, 'role_permission_changed')).toEqual({ ok: true, deleted: 2 });
    expect(await service.get('k-a1')).toBeNull();
    expect(await service.get('k-b1')).toBeNull();
  });

  it('re-reads the index: a fill that lands during the delete is deleted too (H19)', async () => {
    const { service, redis } = build();
    await service.set('k-a1', DATA, A);
    redis.onSmembers = () => void service.set('k-a2', DATA, A2);
    const result = await service.invalidate({ kind: 'user', userId: 'user-a' }, 'account_suspended');
    expect(result.ok).toBe(true);
    expect(await service.get('k-a2')).toBeNull();
  });

  it('a failed delete is ok: false, trips the breaker, and no hit is served while it is open; the log carries no key', async () => {
    const { service, redis } = build();
    const warn = jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    await service.set('k-a1', DATA, A);
    redis.failNext = 'smembers';
    expect(await service.invalidate({ kind: 'user', userId: 'user-a' }, 'account_suspended')).toEqual({ ok: false, deleted: 0 });
    expect(cacheDeleteBreakerOpen()).toBe(true);
    expect(redis.strings.has('k-a1')).toBe(true); // still in Redis ...
    expect(await service.get('k-a1')).toBeNull(); // ... but never served while the breaker is open
    expect(warn.mock.calls.flat().join(' ')).not.toMatch(/secret|crewflow:/);
  });

  it('the organisation index stays bounded: members filled more than 120 s ago are pruned on each add (review L)', async () => {
    const { service, redis } = build();
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      for (let i = 0; i < 50; i++) await service.set(`old-${i}`, DATA, { userId: `u-${i}`, organisationId: 'org-1', sessionId: `s-${i}` });
      expect(redis.sets.get(service.indexKey({ kind: 'organisation', organisationId: 'org-1' }))?.size).toBe(50);
      now.mockReturnValue(1_000_000 + 121_000);
      await service.set('fresh', DATA, A);
      expect([...redis.sets.get(service.indexKey({ kind: 'organisation', organisationId: 'org-1' }))!.keys()]).toEqual(['fresh']);
      // A member inside the 120 s horizon (a live entry, or clock skew up to 60 s) is never pruned.
      now.mockReturnValue(1_000_000 + 121_000 + 119_000);
      await service.set('fresh-2', DATA, A2);
      expect(redis.sets.get(service.indexKey({ kind: 'organisation', organisationId: 'org-1' }))?.size).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it('a MULTI that did not complete writes no entry (never an entry without its indexes)', async () => {
    const { service, redis } = build();
    redis.failNext = 'exec';
    await service.set('k-a1', DATA, A);
    expect(redis.strings.has('k-a1')).toBe(false);
  });

  it('cache off: get, set and invalidate touch nothing', async () => {
    const { service, redis } = build(false);
    await service.set('k-a1', DATA, A);
    expect(redis.strings.size).toBe(0);
    expect(await service.invalidate({ kind: 'user', userId: 'user-a' }, 'x')).toEqual({ ok: true, deleted: 0 });
  });
});

describe('assertAuthContextCacheInvalidated (L2, surfaced like H153)', () => {
  afterEach(async () => {
    const current = currentAuthContextCacheInvalidatorForTests();
    if (current) unregisterAuthContextCacheInvalidator(current);
    await awaitAllPendingCacheDeletes(200);
    resetCacheDeleteBreakerForTests();
  });

  it('the registered service deletes the target, and a success resolves', async () => {
    const { service } = build();
    service.onModuleInit();
    await service.set('k-a1', DATA, A);
    await expect(assertAuthContextCacheInvalidated([{ kind: 'user', userId: 'user-a' }], 'account_suspended')).resolves.toBeUndefined();
    expect(await service.get('k-a1')).toBeNull();
    service.onModuleDestroy();
    expect(currentAuthContextCacheInvalidatorForTests()).toBeNull();
  });

  it('a failed delete throws 503 AUTH_CONTEXT_CACHE_NOT_CLEARED (the change is saved, the caller is told)', async () => {
    const { service, redis } = build();
    service.onModuleInit();
    jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    await service.set('k-a1', DATA, A);
    redis.failNext = 'smembers';
    const error = await assertAuthContextCacheInvalidated([{ kind: 'user', userId: 'user-a' }], 'account_suspended').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthContextCacheNotClearedException);
    expect((error as AuthContextCacheNotClearedException).getStatus()).toBe(503);
    expect((error as AuthContextCacheNotClearedException).getResponse()).toEqual(
      expect.objectContaining({ code: AUTH_CONTEXT_CACHE_NOT_CLEARED, message: expect.stringMatching(/already in effect.*No action is needed/) }),
    );
  });

  it('a failed delete is logged at warn with the target kind and a hashed id, never the id in clear', async () => {
    const { service, redis } = build();
    service.onModuleInit();
    jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    redis.failNext = 'smembers';
    await assertAuthContextCacheInvalidated([{ kind: 'user', userId: 'user-secret-id' }], 'account_suspended').catch(() => undefined);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes(describeAuthContextCacheTarget({ kind: 'user', userId: 'user-secret-id' })) && l.includes('account_suspended'))).toBe(true);
    expect(lines.join(' ')).not.toContain('user-secret-id');
    warn.mockRestore();
  });

  it('an invalidator that throws is a failed delete, never a silent success', async () => {
    registerAuthContextCacheInvalidator({ isEnabled: () => true, invalidate: async () => Promise.reject(new Error('boom')) });
    expect(await invalidateAuthContextCache({ kind: 'user', userId: 'u' }, 'x')).toEqual({ ok: false });
    await expect(assertAuthContextCacheInvalidated([{ kind: 'user', userId: 'u' }], 'x')).rejects.toBeInstanceOf(AuthContextCacheNotClearedException);
  });

  it('cache off, or no cache in this process: nothing to delete, resolves', async () => {
    await expect(assertAuthContextCacheInvalidated([{ kind: 'user', userId: 'u' }], 'x')).resolves.toBeUndefined();
    const invalidate = jest.fn();
    registerAuthContextCacheInvalidator({ isEnabled: () => false, invalidate });
    await expect(assertAuthContextCacheInvalidated([{ kind: 'user', userId: 'u' }], 'x')).resolves.toBeUndefined();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
