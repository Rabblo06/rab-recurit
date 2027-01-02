import { Logger } from '@nestjs/common';

import type { EnvironmentService } from '../../environment/environment.service';
import type { SecurityAuditEvent, SecurityAuditSink } from '../../audit-sink/security-audit-sink';
import { cacheDeleteBreakerOpen, resetCacheDeleteBreakerForTests } from '../../session-snapshot-cache/cache-delete-breaker';
import { awaitAllPendingCacheDeletes } from '../../session-snapshot-cache/pending-cache-deletes';
import {
  attachSessionCacheReconnectClear,
  type ReconnectClearClient,
  resetSessionCacheGateForTests,
  sessionCacheGateOpen,
} from '../../session-snapshot-cache/session-cache-reconnect-clear';
import type { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import {
  AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE,
  clearAuthContextCacheAfterWrite,
  currentAuthContextCacheInvalidatorForTests,
  describeAuthContextCacheTarget,
  invalidateAuthContextCache,
  registerAuthContextCacheInvalidator,
  setAuthContextCacheAlertSinkForTests,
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

/** The external security audit sink, recording what it is given (accepts, like a working stdout shipper). */
function recordingSink(accept: boolean | 'throw' = true): SecurityAuditSink & { events: SecurityAuditEvent[] } {
  const events: SecurityAuditEvent[] = [];
  return {
    mode: 'stdout',
    events,
    emit: async (event: SecurityAuditEvent) => {
      events.push(event);
      if (accept === 'throw') throw new Error('sink down');
      return accept;
    },
  };
}

describe('clearAuthContextCacheAfterWrite (L2; owner Q2: success + a logged warning that raises an alert)', () => {
  let sink: ReturnType<typeof recordingSink>;
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    sink = recordingSink();
    setAuthContextCacheAlertSinkForTests(sink);
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    const current = currentAuthContextCacheInvalidatorForTests();
    if (current) unregisterAuthContextCacheInvalidator(current);
    await awaitAllPendingCacheDeletes(200);
    resetCacheDeleteBreakerForTests();
    resetSessionCacheGateForTests();
    setAuthContextCacheAlertSinkForTests(null);
    errorLog.mockRestore();
  });

  function quietServiceWarnings(service: AuthContextCacheService): void {
    jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
  }

  it('the registered service deletes the target; a success resolves ok and raises no alert', async () => {
    const { service } = build();
    service.onModuleInit();
    await service.set('k-a1', DATA, A);
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'user-a' }], 'account_suspended')).resolves.toEqual({ ok: true, failed: [] });
    expect(await service.get('k-a1')).toBeNull();
    expect(sink.events).toHaveLength(0);
    expect(errorLog).not.toHaveBeenCalled();
    service.onModuleDestroy();
    expect(currentAuthContextCacheInvalidatorForTests()).toBeNull();
  });

  it('a failed delete never fails the write: it resolves ok: false with the failed target, and never throws', async () => {
    const { service, redis } = build();
    service.onModuleInit();
    quietServiceWarnings(service);
    await service.set('k-a1', DATA, A);
    redis.failNext = 'smembers';
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'user-a' }], 'account_suspended')).resolves.toEqual({
      ok: false,
      failed: [{ kind: 'user', userId: 'user-a' }],
    });
  });

  it('a failed delete RAISES THE ALERT: one critical auth.context_cache.delete_failed event to the security audit sink and an ALERT error line', async () => {
    const { service, redis } = build();
    service.onModuleInit();
    quietServiceWarnings(service);
    redis.failNext = 'smembers';
    await clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'user-secret-id' }], 'account_suspended');
    const hashed = describeAuthContextCacheTarget({ kind: 'user', userId: 'user-secret-id' });
    expect(sink.events).toEqual([
      {
        type: AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE,
        severity: 'critical',
        process: 'api',
        organisationId: null,
        actorUserId: null,
        detail: { reason: 'account_suspended', targets: [hashed], count: 1 },
      },
    ]);
    expect(AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE).toBe('auth.context_cache.delete_failed');
    const lines = errorLog.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.startsWith('ALERT auth-context cache delete failed after account_suspended') && l.includes(hashed))).toBe(true);
    // Never the id in clear, on the line or in the event.
    expect(lines.join(' ')).not.toContain('user-secret-id');
    expect(JSON.stringify(sink.events)).not.toContain('user-secret-id');
  });

  it('the alert names the emitting process when the caller gives one (the containment CLI)', async () => {
    registerAuthContextCacheInvalidator({ isEnabled: () => true, invalidate: async () => ({ ok: false, deleted: 0 }) });
    await clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'u' }], 'containment_suspend', { processLabel: 'cli:containment' });
    expect(sink.events.map((e) => e.process)).toEqual(['cli:containment']);
  });

  it.each([false, 'throw'] as const)('a sink that does not record the alert (%s) is said on an ALERT line; the write still succeeds', async (accept) => {
    setAuthContextCacheAlertSinkForTests(recordingSink(accept));
    registerAuthContextCacheInvalidator({ isEnabled: () => true, invalidate: async () => ({ ok: false, deleted: 0 }) });
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'u' }], 'x')).resolves.toEqual({ ok: false, failed: [{ kind: 'user', userId: 'u' }] });
    const lines = errorLog.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.startsWith('ALERT auth-context cache delete failed: NOT recorded in the external audit sink'))).toBe(true);
  });

  it('an invalidator that throws is a failed delete that raises the alert, never a silent success', async () => {
    registerAuthContextCacheInvalidator({ isEnabled: () => true, invalidate: async () => Promise.reject(new Error('boom')) });
    expect(await invalidateAuthContextCache({ kind: 'user', userId: 'u' }, 'x')).toEqual({ ok: false });
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'u' }], 'x')).resolves.toEqual({ ok: false, failed: [{ kind: 'user', userId: 'u' }] });
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]!.severity).toBe('critical');
  });

  it('cache off, or no cache in this process: nothing to delete, resolves ok, no alert', async () => {
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'u' }], 'x')).resolves.toEqual({ ok: true, failed: [] });
    const invalidate = jest.fn();
    registerAuthContextCacheInvalidator({ isEnabled: () => false, invalidate });
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'u' }], 'x')).resolves.toEqual({ ok: true, failed: [] });
    expect(invalidate).not.toHaveBeenCalled();
    expect(sink.events).toHaveLength(0);
  });

  it('ABUSE: a suspended user is never answered from the warm entry when the delete FAILED (the key moved; the breaker is a second guard)', async () => {
    const { service, redis } = build();
    service.onModuleInit();
    quietServiceWarnings(service);
    const versions = {
      sessionVersion: 1,
      userVersion: 1,
      rolePermissionVersion: 1,
      workspaceMembershipVersion: 1,
      platformAdminVersion: 0,
      organisationVersion: 1,
      permissionOverrideFingerprint: '0-0',
      roleWideCatalogueFingerprint: '0-0',
    };
    const keyFor = (userState: string) =>
      service.buildKey({
        sid: A.sessionId,
        organisationId: A.organisationId,
        workspaceId: null,
        versions: { ...versions, userState, roleAssignmentFingerprint: '1-abc' },
      });
    const activeKey = keyFor('active-false-true');
    await service.set(activeKey, DATA, A);
    expect(await service.get(activeKey)).toEqual(DATA);

    // The suspension committed (status is in readVector's userState); its delete fails.
    redis.failNext = 'smembers';
    const result = await clearAuthContextCacheAfterWrite([{ kind: 'user', userId: A.userId }], 'account_suspended');
    expect(result.ok).toBe(false);
    expect(sink.events).toHaveLength(1);
    expect(redis.strings.has(activeKey)).toBe(true); // the old entry IS still in Redis

    // The next request computes its key from the committed status: a different key, so a miss (PostgreSQL decides).
    const suspendedKey = keyFor('suspended-false-true');
    expect(suspendedKey).not.toBe(activeKey);
    expect(await service.get(suspendedKey)).toBeNull();
    // Even a request that still computed the old key is served nothing while the breaker is open (this process, 60 s).
    expect(cacheDeleteBreakerOpen()).toBe(true);
    expect(await service.get(activeKey)).toBeNull();
  });
});

describe('AUTH_CONTEXT honours the H153 reconnect gate (owner Q2: "the H153 reconnect clear applies")', () => {
  afterEach(() => {
    resetSessionCacheGateForTests();
    resetCacheDeleteBreakerForTests();
  });

  /** A Redis connection surface the gate attaches to; `status` says whether it is already connected. */
  function fakeConnection(status: string): ReconnectClearClient & { emit: (event: string) => void } {
    const listeners = new Map<string, Array<() => void>>();
    return {
      status,
      on: (event: string, fn: () => void) => (listeners.set(event, [...(listeners.get(event) ?? []), fn]), undefined),
      removeListener: (event: string, fn: () => void) => (listeners.set(event, (listeners.get(event) ?? []).filter((f) => f !== fn)), undefined),
      scan: async () => ['0', []] as [string, string[]],
      unlink: async () => 0,
      emit: (event: string) => (listeners.get(event) ?? []).forEach((fn) => fn()),
    } as unknown as ReconnectClearClient & { emit: (event: string) => void };
  }

  it('while the gate is closed (a lost connection, no clear yet) no entry is read or written; PostgreSQL serves', async () => {
    const { service, redis } = build();
    await service.set('k-a1', DATA, A);
    expect(await service.get('k-a1')).toEqual(DATA);
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    attachSessionCacheReconnectClear(fakeConnection('connecting'), { envName: 'test', logger } as never);
    expect(sessionCacheGateOpen()).toBe(false);
    expect(await service.get('k-a1')).toBeNull();
    await service.set('k-a2', DATA, A2);
    expect(redis.strings.has('k-a2')).toBe(false);
  });

  it('with the session cache emergency-off, this service attaches the gate itself (so it still applies)', async () => {
    const redis = new FakeRedis();
    const connection = fakeConnection('connecting');
    Object.assign(redis, { status: connection.status, on: connection.on, removeListener: connection.removeListener, scan: connection.scan, unlink: connection.unlink });
    const values: Record<string, unknown> = {
      APP_SECRET: 'Zk3q8LmW1xT0vB7nR5cY2pH9dF4sJ6gA',
      AUTH_CONTEXT_CACHE_ENABLED: true,
      USER_SESSION_CACHE_ENABLED: false,
      NODE_ENV: 'test',
    };
    const service = new AuthContextCacheService({ get: (k: string) => values[k] } as unknown as EnvironmentService, {
      client: redis,
    } as unknown as AuthCacheRedisClientProvider);
    service.onModuleInit();
    expect(sessionCacheGateOpen()).toBe(false);
    expect(await service.get('anything')).toBeNull();
    service.onModuleDestroy();
    expect(sessionCacheGateOpen()).toBe(true);
  });
});
