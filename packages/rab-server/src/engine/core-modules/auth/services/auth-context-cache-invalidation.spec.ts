import { Logger } from '@nestjs/common';

import type { EnvironmentService } from '../../environment/environment.service';
import type { SecurityAuditEvent, SecurityAuditSink } from '../../audit-sink/security-audit-sink';
import { cacheDeleteBreakerOpen, resetCacheDeleteBreakerForTests } from '../../session-snapshot-cache/cache-delete-breaker';
import { awaitAllPendingCacheDeletes } from '../../session-snapshot-cache/pending-cache-deletes';
import {
  attachSessionCacheReconnectClear,
  type ReconnectClearClient,
  resetSessionCacheGateForTests,
  sessionCacheEpoch,
  sessionCacheGateOpen,
} from '../../session-snapshot-cache/session-cache-reconnect-clear';
import type { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import {
  AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE,
  AUTH_CONTEXT_CACHE_FAILURE_REPORT_INTERVAL_MS,
  AUTH_CONTEXT_CACHE_NOT_CLEARED,
  AuthContextCacheNotClearedException,
  clearAuthContextCacheAfterWrite,
  currentAuthContextCacheInvalidatorForTests,
  describeAuthContextCacheTarget,
  invalidateAuthContextCache,
  registerAuthContextCacheInvalidator,
  setAuthContextCacheReportSinkForTests,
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

/** The security audit sink, recording what it is given (accepts, like a working stdout sink). */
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

const VERSIONS = {
  sessionVersion: 1,
  userVersion: 1,
  rolePermissionVersion: 1,
  workspaceMembershipVersion: 1,
  platformAdminVersion: 0,
  organisationVersion: 1,
  permissionOverrideFingerprint: '0-0',
  roleWideCatalogueFingerprint: '0-0',
  roleAssignmentFingerprint: '1-abc',
};

describe('clearAuthContextCacheAfterWrite (L2, surfaced like H153; owner Q2 condition not met, so the 503 stays)', () => {
  let sink: ReturnType<typeof recordingSink>;
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    sink = recordingSink();
    setAuthContextCacheReportSinkForTests(sink);
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    const current = currentAuthContextCacheInvalidatorForTests();
    if (current) unregisterAuthContextCacheInvalidator(current);
    await awaitAllPendingCacheDeletes(200);
    resetCacheDeleteBreakerForTests();
    resetSessionCacheGateForTests();
    setAuthContextCacheReportSinkForTests(null);
    jest.restoreAllMocks();
  });

  function quietServiceWarnings(service: AuthContextCacheService): void {
    jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
  }

  it('the registered service deletes the target, and a success resolves (nothing reported)', async () => {
    const { service } = build();
    service.onModuleInit();
    await service.set('k-a1', DATA, A);
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'user-a' }], 'account_suspended')).resolves.toBeUndefined();
    expect(await service.get('k-a1')).toBeNull();
    expect(sink.events).toHaveLength(0);
    expect(errorLog).not.toHaveBeenCalled();
    service.onModuleDestroy();
    expect(currentAuthContextCacheInvalidatorForTests()).toBeNull();
  });

  it('a failed delete throws 503 AUTH_CONTEXT_CACHE_NOT_CLEARED (the change is saved, the caller is told)', async () => {
    const { service, redis } = build();
    service.onModuleInit();
    quietServiceWarnings(service);
    await service.set('k-a1', DATA, A);
    redis.failNext = 'smembers';
    const error = await clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'user-a' }], 'account_suspended').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthContextCacheNotClearedException);
    expect((error as AuthContextCacheNotClearedException).getStatus()).toBe(503);
    expect((error as AuthContextCacheNotClearedException).getResponse()).toEqual(
      expect.objectContaining({ code: AUTH_CONTEXT_CACHE_NOT_CLEARED, message: expect.stringMatching(/already in effect.*No action is needed/) }),
    );
    expect(cacheDeleteBreakerOpen()).toBe(true);
  });

  it('a failed delete is logged (error level) with the target kind and a hashed id, never the id in clear, and sent as a critical event', async () => {
    const { service, redis } = build();
    service.onModuleInit();
    quietServiceWarnings(service);
    redis.failNext = 'smembers';
    await clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'user-secret-id' }], 'account_suspended').catch(() => undefined);
    const hashed = describeAuthContextCacheTarget({ kind: 'user', userId: 'user-secret-id' });
    const lines = errorLog.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes(hashed) && l.includes('account_suspended'))).toBe(true);
    expect(lines.join(' ')).not.toContain('user-secret-id');
    // A signal, never called an alert (no alert rule exists yet).
    expect(lines.join(' ')).not.toMatch(/\bALERT\b/);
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
    expect(JSON.stringify(sink.events)).not.toContain('user-secret-id');
  });

  it('the report names the emitting process when the caller gives one (the containment CLI); a writer failure is never rate-limited', async () => {
    registerAuthContextCacheInvalidator({ isEnabled: () => true, invalidate: async () => ({ ok: false, deleted: 0 }) });
    for (let i = 0; i < 2; i++) {
      await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'u' }], 'containment_suspend', { processLabel: 'cli:containment' })).rejects.toBeInstanceOf(
        AuthContextCacheNotClearedException,
      );
    }
    expect(sink.events.map((e) => e.process)).toEqual(['cli:containment', 'cli:containment']);
  });

  it.each([false, 'throw'] as const)('a sink that does not record the report (%s) is said on an error line; the 503 still comes', async (accept) => {
    setAuthContextCacheReportSinkForTests(recordingSink(accept));
    registerAuthContextCacheInvalidator({ isEnabled: () => true, invalidate: async () => ({ ok: false, deleted: 0 }) });
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'u' }], 'x')).rejects.toBeInstanceOf(AuthContextCacheNotClearedException);
    const lines = errorLog.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.startsWith('auth-context cache delete failure NOT recorded in the security audit sink'))).toBe(true);
  });

  it('an invalidator that throws is a failed delete, never a silent success', async () => {
    registerAuthContextCacheInvalidator({ isEnabled: () => true, invalidate: async () => Promise.reject(new Error('boom')) });
    expect(await invalidateAuthContextCache({ kind: 'user', userId: 'u' }, 'x')).toEqual({ ok: false });
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'u' }], 'x')).rejects.toBeInstanceOf(AuthContextCacheNotClearedException);
  });

  it('cache off, or no cache in this process: nothing to delete, resolves, nothing reported', async () => {
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'u' }], 'x')).resolves.toBeUndefined();
    const invalidate = jest.fn();
    registerAuthContextCacheInvalidator({ isEnabled: () => false, invalidate });
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: 'u' }], 'x')).resolves.toBeUndefined();
    expect(invalidate).not.toHaveBeenCalled();
    expect(sink.events).toHaveLength(0);
  });

  it('ABUSE: after a failed delete (503), the suspended user is never answered from the warm entry (the key moved; the breaker is a second guard)', async () => {
    const { service, redis } = build();
    service.onModuleInit();
    quietServiceWarnings(service);
    const keyFor = (userState: string) =>
      service.buildKey({ sid: A.sessionId, organisationId: A.organisationId, workspaceId: null, versions: { ...VERSIONS, userState } });
    const activeKey = keyFor('active-false-true');
    await service.set(activeKey, DATA, A);
    expect(await service.get(activeKey)).toEqual(DATA);

    // The suspension committed (status is in readVector's userState); its delete fails.
    redis.failNext = 'smembers';
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: A.userId }], 'account_suspended')).rejects.toBeInstanceOf(
      AuthContextCacheNotClearedException,
    );
    expect(redis.strings.has(activeKey)).toBe(true); // the old entry IS still in Redis

    const suspendedKey = keyFor('suspended-false-true');
    expect(suspendedKey).not.toBe(activeKey);
    expect(await service.get(suspendedKey)).toBeNull();
    expect(cacheDeleteBreakerOpen()).toBe(true);
    expect(await service.get(activeKey)).toBeNull();
  });
});

describe('invalidateAuthContextCache (the after-commit chain) reports a failure, rate-limited (review of #643, Low 2)', () => {
  let sink: ReturnType<typeof recordingSink>;
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    sink = recordingSink();
    setAuthContextCacheReportSinkForTests(sink);
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    const current = currentAuthContextCacheInvalidatorForTests();
    if (current) unregisterAuthContextCacheInvalidator(current);
    setAuthContextCacheReportSinkForTests(null);
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('a failure is reported (error line + critical event, hashed id); more within the interval are counted onto the next report', async () => {
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate'] });
    registerAuthContextCacheInvalidator({ isEnabled: () => true, invalidate: async () => ({ ok: false, deleted: 0 }) });
    expect(await invalidateAuthContextCache({ kind: 'user', userId: 'chain-secret' }, 'user_security_version')).toEqual({ ok: false });
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({
      type: AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE,
      severity: 'critical',
      detail: { reason: 'user_security_version', targets: [describeAuthContextCacheTarget({ kind: 'user', userId: 'chain-secret' })], count: 1 },
    });
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(String(errorLog.mock.calls[0]![0])).not.toContain('chain-secret');

    // Two more inside the interval: no new report (rate-limited), each still ok: false.
    jest.setSystemTime(1_000_000 + AUTH_CONTEXT_CACHE_FAILURE_REPORT_INTERVAL_MS - 1);
    expect(await invalidateAuthContextCache({ kind: 'user', userId: 'u2' }, 'x')).toEqual({ ok: false });
    expect(await invalidateAuthContextCache({ kind: 'user', userId: 'u3' }, 'x')).toEqual({ ok: false });
    expect(sink.events).toHaveLength(1);

    // After the interval: reported again, carrying the two held back.
    jest.setSystemTime(1_000_000 + AUTH_CONTEXT_CACHE_FAILURE_REPORT_INTERVAL_MS);
    expect(await invalidateAuthContextCache({ kind: 'user', userId: 'u4' }, 'x')).toEqual({ ok: false });
    expect(sink.events).toHaveLength(2);
    expect(sink.events[1]!.detail).toMatchObject({ heldBack: 2 });
    expect(String(errorLog.mock.calls.at(-1)![0])).toContain('+2 earlier failure(s)');
  });

  it('a success reports nothing', async () => {
    registerAuthContextCacheInvalidator({ isEnabled: () => true, invalidate: async () => ({ ok: true, deleted: 1 }) });
    expect(await invalidateAuthContextCache({ kind: 'user', userId: 'u' }, 'x')).toEqual({ ok: true });
    expect(sink.events).toHaveLength(0);
    expect(errorLog).not.toHaveBeenCalled();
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

  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const noClear = async () => ({ scannedKeys: 0, deletedKeys: 0, skippedKeys: 0 });

  it('review of #643 (Low 3): the key carries the reconnect generation; get / set given a generation refuse once it has moved', async () => {
    const { service, redis } = build();
    const connection = fakeConnection('ready');
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    attachSessionCacheReconnectClear(connection, { envName: 'test', logger, clear: noClear } as never);
    await flush();
    expect(sessionCacheGateOpen()).toBe(true);
    const epoch = sessionCacheEpoch();
    const key = service.buildKey({ sid: A.sessionId, organisationId: A.organisationId, workspaceId: null, versions: { ...VERSIONS, userState: 'active-false-true' }, reconnectEpoch: epoch });
    expect(key.endsWith(`:g${epoch}`)).toBe(true);

    // A fill that captured the generation, then the connection dropped and came back before it stored: refused.
    connection.emit('close');
    connection.emit('ready');
    await flush();
    expect(sessionCacheGateOpen()).toBe(true);
    expect(sessionCacheEpoch()).not.toBe(epoch);
    await service.set(key, DATA, A, epoch);
    expect(redis.strings.has(key)).toBe(false);
    // With the current generation the same write lands (the refusal is the generation, not the gate).
    await service.set(key, DATA, A, sessionCacheEpoch());
    expect(redis.strings.has(key)).toBe(true);
    expect(await service.get(key, epoch)).toBeNull();
  });

  it('review of #643 (Low 3) ABUSE: disconnect, fail a delete, reconnect: no pre-outage entry is readable on the request path', async () => {
    const { service, redis } = build();
    service.onModuleInit();
    jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    setAuthContextCacheReportSinkForTests(recordingSink());
    const connection = fakeConnection('ready');
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    attachSessionCacheReconnectClear(connection, { envName: 'test', logger, clear: noClear } as never);
    await flush();

    // What the request path does: capture the generation, build the key, fill.
    const vector = { ...VERSIONS, userState: 'active-false-true' };
    const before = sessionCacheEpoch();
    const preOutageKey = service.buildKey({ sid: A.sessionId, organisationId: A.organisationId, workspaceId: null, versions: vector, reconnectEpoch: before });
    await service.set(preOutageKey, DATA, A, before);
    expect(await service.get(preOutageKey, before)).toEqual(DATA);

    // The connection drops; a delete attempted meanwhile fails (503); the connection comes back and the gate reopens.
    connection.emit('close');
    redis.failNext = 'smembers';
    await expect(clearAuthContextCacheAfterWrite([{ kind: 'user', userId: A.userId }], 'account_suspended')).rejects.toBeInstanceOf(
      AuthContextCacheNotClearedException,
    );
    connection.emit('ready');
    await flush();
    expect(sessionCacheGateOpen()).toBe(true);
    resetCacheDeleteBreakerForTests(); // so the breaker is not what protects below
    setAuthContextCacheReportSinkForTests(null);

    expect(redis.strings.has(preOutageKey)).toBe(true); // still in Redis (the scoped clear is usersession-only)
    // Even for an UNCHANGED vector, the next request's key differs, so the pre-outage entry is never read.
    const now = sessionCacheEpoch();
    const nextKey = service.buildKey({ sid: A.sessionId, organisationId: A.organisationId, workspaceId: null, versions: vector, reconnectEpoch: now });
    expect(nextKey).not.toBe(preOutageKey);
    expect(await service.get(nextKey, now)).toBeNull();
    // And a request that had built the old key before the outage is refused too.
    expect(await service.get(preOutageKey, before)).toBeNull();
    service.onModuleDestroy();
  });
});
