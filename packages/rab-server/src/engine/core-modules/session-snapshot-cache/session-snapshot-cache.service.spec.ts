import { Logger } from '@nestjs/common';

import type { AuthSecuritySnapshot } from '../tenant/auth-context.interface';
import { resetCacheDeleteBreakerForTests, tripCacheDeleteBreaker, cacheDeleteBreakerOpen } from './cache-delete-breaker';
import { bumpSessionSnapshotGenerations } from './session-snapshot-generations';
import { attachSessionCacheReconnectClear, resetSessionCacheGateForTests, type ReconnectClearClient } from './session-cache-reconnect-clear';
import { FILL_MAX_AGE_MS, SessionSnapshotCacheService, type SessionSnapshotEntry } from './session-snapshot-cache.service';

/**
 * Unit level (no Redis, no database): an in-memory stand-in for the ioredis subset the service uses. The Lua fence itself
 * runs against real Redis in session-snapshot-cache.integration.spec.ts; here `eval` applies the same rule in JavaScript.
 */
class FakeRedis {
  strings = new Map<string, { value: string; ttl: number | null }>();
  sets = new Map<string, Set<string>>();
  failNext: 'get' | 'mget' | 'eval' | 'exec' | null = null;
  evals = 0;

  private fail(op: FakeRedis['failNext']): void {
    if (this.failNext === op) {
      this.failNext = null;
      throw new Error(`fake ${op} failure crewflow:test:secret-key-name`);
    }
  }

  async get(key: string) {
    this.fail('get');
    return this.strings.get(key)?.value ?? null;
  }
  async set(key: string, value: string) {
    this.strings.set(key, { value, ttl: null });
    return 'OK';
  }
  async ttl(key: string) {
    return this.strings.get(key)?.ttl ?? -2;
  }
  async mget(...keys: string[]) {
    this.fail('mget');
    return keys.map((k) => this.strings.get(k)?.value ?? null);
  }
  async eval(_script: string, numKeys: number, ...rest: string[]) {
    this.fail('eval');
    this.evals++;
    const keys = rest.slice(0, numKeys);
    const args = rest.slice(numKeys);
    for (let i = 1; i <= 3; i++) if ((this.strings.get(keys[i]!)?.value ?? '') !== args[1 + i]) return 0;
    this.strings.set(keys[0]!, { value: args[0]!, ttl: Number(args[1]) });
    for (let i = 4; i <= 6; i++) {
      const set = this.sets.get(keys[i]!) ?? new Set<string>();
      set.add(keys[0]!);
      this.sets.set(keys[i]!, set);
    }
    return 1;
  }
  multi() {
    const ops: Array<() => unknown> = [];
    const tx = {
      del: (...keys: string[]) => (ops.push(() => keys.filter((k) => this.strings.delete(k)).length), tx),
      srem: (key: string, ...members: string[]) => (ops.push(() => members.filter((m) => this.sets.get(key)?.delete(m)).length), tx),
      incr: (key: string) =>
        (ops.push(() => {
          const next = Number(this.strings.get(key)?.value ?? '0') + 1;
          this.strings.set(key, { value: String(next), ttl: null });
          return next;
        }),
        tx),
      expire: (key: string, seconds: number) =>
        (ops.push(() => {
          const s = this.strings.get(key);
          if (s) s.ttl = seconds;
          return 1;
        }),
        tx),
      exec: async () => {
        this.fail('exec');
        return ops.map((op) => [null, op()] as [null, unknown]);
      },
    };
    return tx;
  }
}

const IDS = { sessionId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', organisationId: '33333333-3333-4333-8333-333333333333' };
const HASH = 'a'.repeat(64);

function make(opts: { enabled?: boolean; ttl?: number } = {}) {
  const config: Record<string, unknown> = {
    APP_SECRET: 'unit-test-app-secret-unit-test-app-secret',
    APP_AUTH_CACHE_HMAC_KEY: undefined,
    NODE_ENV: 'test',
    USER_SESSION_CACHE_ENABLED: true,
    USER_SESSION_SNAPSHOT_CACHE_ENABLED: opts.enabled ?? true,
  };
  const env = { get: (k: string) => config[k] };
  const redis = new FakeRedis();
  const userSessionCache = {
    entryTtlSeconds: () => opts.ttl ?? 60,
    indexKey: (t: { kind: string; sessionId?: string; userId?: string; organisationId?: string }) => `idx:${t.kind}:${t.sessionId ?? t.userId ?? t.organisationId}`,
  };
  const tenantContext = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => fn({})) };
  const sessionValidity = { assertActiveReadOnly: jest.fn(async () => undefined) };
  const service = new SessionSnapshotCacheService(
    env as never,
    { client: redis } as never,
    userSessionCache as never,
    tenantContext as never,
    sessionValidity as never,
  );
  return { service, redis, tenantContext, sessionValidity, config };
}

const SECURITY: AuthSecuritySnapshot = {
  userId: IDS.userId,
  organisationId: IDS.organisationId,
  workspaceId: '44444444-4444-4444-8444-444444444444',
  accountStatus: 'active',
  mustResetPassword: false,
  roles: ['manager'],
  isPlatformAdmin: false,
  maintenanceModeEnabled: false,
  organisationSuspended: false,
  effectivePermissions: new Set(['shift:read', 'shift:publish']),
};

const NOW = () => Date.now();
const deadlines = (idleInMs = 30 * 60_000, absoluteInMs = 8 * 3_600_000) => ({ dbNowMs: NOW(), idleExpiresAtMs: NOW() + idleInMs, absoluteExpiresAtMs: NOW() + absoluteInMs });
const cookie = { kind: 'cookie' as const, hash: HASH };
const bearer = { kind: 'bearer' as const, sessionId: IDS.sessionId };

async function stored(service: SessionSnapshotCacheService, credential: typeof cookie | typeof bearer = cookie, d = deadlines()) {
  const ticket = (await service.readGenerations(IDS))!;
  expect(await service.fill(ticket, credential, { applicationTarget: 'manager_web', security: SECURITY }, d)).toBe('stored');
}

describe('SessionSnapshotCacheService (recruit §7 PR B)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    resetCacheDeleteBreakerForTests();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    resetCacheDeleteBreakerForTests();
  });

  it('flag off: inactive; nothing is read or stored, no Redis command at all', async () => {
    const { service, redis } = make({ enabled: false });
    const get = jest.spyOn(redis, 'get');
    const mget = jest.spyOn(redis, 'mget');
    expect(service.isActive()).toBe(false);
    expect(await service.get(cookie)).toBeNull();
    expect(await service.readGenerations(IDS)).toBeNull();
    expect(get).not.toHaveBeenCalled();
    expect(mget).not.toHaveBeenCalled();
  });

  it('a stored entry is a hit with the same snapshot; the key names carry no id, cookie hash or session id', async () => {
    const { service, redis } = make();
    await stored(service);
    const hit = await service.get(cookie);
    expect(hit).not.toBeNull();
    expect(hit!.security).toEqual(SECURITY);
    for (const key of redis.strings.keys()) {
      expect(key).not.toContain(HASH);
      for (const id of Object.values(IDS)) expect(key).not.toContain(id);
    }
    const raw = redis.strings.get(service.entryKey(cookie))!.value;
    expect(raw).not.toContain(HASH);
  });

  it('TTL: min(60 s, configured, idle − now, absolute − now) from the database clock; a deadline under 1 s is not cached', () => {
    const { service } = make();
    expect(service.ttlSeconds(deadlines())).toBe(60);
    expect(service.ttlSeconds(deadlines(12_500))).toBe(12);
    expect(service.ttlSeconds(deadlines(30 * 60_000, 7_900))).toBe(7);
    expect(service.ttlSeconds(deadlines(900))).toBeNull();
    expect(service.ttlSeconds(deadlines(-5_000))).toBeNull();
    expect(make({ ttl: 20 }).service.ttlSeconds(deadlines())).toBe(20);
    // The database clock decides, not this process's: a database 'now' 40 s before the idle deadline gives 40 s.
    const db = { dbNowMs: 1_000_000, idleExpiresAtMs: 1_040_000, absoluteExpiresAtMs: 9_000_000 };
    expect(service.ttlSeconds(db)).toBe(40);
  });

  it('integrity: an edited value, a moved value or an unsealed value is a miss', async () => {
    const { service, redis } = make();
    await stored(service);
    const key = service.entryKey(cookie);
    const sealed = JSON.parse(redis.strings.get(key)!.value) as { d: string; m: string };
    const edited: SessionSnapshotEntry = { ...(JSON.parse(sealed.d) as SessionSnapshotEntry), isPlatformAdmin: true, roles: ['org_admin'] };
    redis.strings.set(key, { value: JSON.stringify({ d: JSON.stringify(edited), m: sealed.m }), ttl: 60 });
    expect(await service.get(cookie)).toBeNull();

    const other = { kind: 'cookie' as const, hash: 'b'.repeat(64) };
    redis.strings.set(service.entryKey(other), { value: JSON.stringify(sealed), ttl: 60 });
    expect(await service.get(other)).toBeNull();

    redis.strings.set(key, { value: JSON.stringify({ d: sealed.d, m: '0'.repeat(64) }), ttl: 60 });
    expect(await service.get(cookie)).toBeNull();
    redis.strings.set(key, { value: 'not json', ttl: 60 });
    expect(await service.get(cookie)).toBeNull();
  });

  it('credential binding: a cookie entry is never read as Bearer (even planted under the Bearer key); Bearer must match the token', async () => {
    const { service, redis } = make();
    await stored(service, cookie);
    const cookieValue = JSON.parse(JSON.parse(redis.strings.get(service.entryKey(cookie))!.value).d) as SessionSnapshotEntry;
    const bearerKey = service.entryKey(bearer);
    redis.strings.set(bearerKey, { value: service.sealForKey(bearerKey, cookieValue), ttl: 60 });
    expect(await service.get(bearer)).toBeNull();

    await stored(service, bearer);
    const expectOk = { sessionId: IDS.sessionId, userId: IDS.userId, organisationId: IDS.organisationId, applicationTarget: 'manager_web' };
    expect(await service.get(bearer, expectOk)).not.toBeNull();
    expect(await service.get(bearer, { ...expectOk, organisationId: '55555555-5555-4555-8555-555555555555' })).toBeNull();
    expect(await service.get(bearer, { ...expectOk, userId: '66666666-6666-4666-8666-666666666666' })).toBeNull();
    expect(await service.get(bearer, { ...expectOk, applicationTarget: 'staff_mobile' })).toBeNull();
  });

  it('a deadline already past on this clock is a miss, whatever Redis still holds', async () => {
    const { service } = make();
    await stored(service, cookie, { dbNowMs: NOW() - 10_000, idleExpiresAtMs: NOW() - 1, absoluteExpiresAtMs: NOW() + 3_600_000 });
    expect(await service.get(cookie)).toBeNull();
  });

  it('F-1: an invalidation of the session, user or organisation between the ticket and the store fences the fill', async () => {
    for (const target of [
      { kind: 'session' as const, sessionId: IDS.sessionId },
      { kind: 'user' as const, userId: IDS.userId },
      { kind: 'organisation' as const, organisationId: IDS.organisationId },
    ]) {
      const { service, redis } = make();
      service.onModuleInit();
      try {
        const ticket = (await service.readGenerations(IDS))!;
        await bumpSessionSnapshotGenerations(target);
        expect(await service.fill(ticket, cookie, { applicationTarget: 'manager_web', security: SECURITY }, deadlines())).toBe('fenced');
        expect(redis.strings.has(service.entryKey(cookie))).toBe(false);
      } finally {
        service.onModuleDestroy();
      }
    }
  });

  it('L1(c): a generation that moved after the store (another process bumped it and its delete failed) makes the entry a miss', async () => {
    for (const index of [0, 1, 2]) {
      const { service, redis } = make();
      await stored(service);
      expect(await service.get(cookie)).not.toBeNull();
      // Another process (a CLI command, the worker) ran INCR, then its DEL failed: only the counter moved.
      const key = service.generationKeys(IDS)[index]!;
      redis.strings.set(key, { value: String(Number(redis.strings.get(key)?.value ?? '0') + 1), ttl: 86_400 });
      expect(redis.strings.has(service.entryKey(cookie))).toBe(true);
      expect(await service.get(cookie)).toBeNull();
    }
  });

  it('L1(c): the generations cannot be read on a hit → a miss; an entry sealed without generations is a miss', async () => {
    const { service, redis } = make();
    await stored(service);
    redis.failNext = 'mget';
    expect(await service.get(cookie)).toBeNull();
    expect(await service.get(cookie)).not.toBeNull();
    const key = service.entryKey(cookie);
    const { gens: _gens, ...withoutGens } = JSON.parse(JSON.parse(redis.strings.get(key)!.value).d) as SessionSnapshotEntry;
    redis.strings.set(key, { value: service.sealForKey(key, withoutGens as SessionSnapshotEntry), ttl: 60 });
    expect(await service.get(cookie)).toBeNull();
  });

  it('F-1: a stale ticket, a ticket for another identity, or no TTL stores nothing', async () => {
    const { service, redis } = make();
    const ticket = (await service.readGenerations(IDS))!;
    expect(await service.fill({ ...ticket, readAtMs: Date.now() - FILL_MAX_AGE_MS - 1 }, cookie, { applicationTarget: 'manager_web', security: SECURITY }, deadlines())).toBe('skipped');
    expect(await service.fill({ ...ticket, userId: 'someone-else' }, cookie, { applicationTarget: 'manager_web', security: SECURITY }, deadlines())).toBe('skipped');
    expect(await service.fill(ticket, cookie, { applicationTarget: 'manager_web', security: SECURITY }, deadlines(500))).toBe('skipped');
    expect(redis.evals).toBe(0);
  });

  it('the generation bump is registered only while the flag is on; a failed bump opens the breaker', async () => {
    const off = make({ enabled: false });
    off.service.onModuleInit();
    await bumpSessionSnapshotGenerations({ kind: 'user', userId: IDS.userId });
    expect(off.redis.strings.size).toBe(0);
    off.service.onModuleDestroy();

    const on = make();
    on.service.onModuleInit();
    try {
      await bumpSessionSnapshotGenerations({ kind: 'user', userId: IDS.userId });
      const [, userGen] = on.service.generationKeys(IDS);
      expect(on.redis.strings.get(userGen)?.value).toBe('1');
      expect(await on.redis.ttl(userGen)).toBe(86_400);
      on.redis.failNext = 'exec';
      await bumpSessionSnapshotGenerations({ kind: 'user', userId: IDS.userId });
      expect(cacheDeleteBreakerOpen()).toBe(true);
    } finally {
      on.service.onModuleDestroy();
    }
  });

  it('breaker open: no read, no generations, no store', async () => {
    const { service } = make();
    await stored(service);
    const ticket = (await service.readGenerations(IDS))!;
    tripCacheDeleteBreaker('test');
    expect(service.isActive()).toBe(false);
    expect(await service.get(cookie)).toBeNull();
    expect(await service.readGenerations(IDS)).toBeNull();
    expect(await service.fill(ticket, cookie, { applicationTarget: 'manager_web', security: SECURITY }, deadlines())).toBe('skipped');
  });

  it('Redis errors are misses; a failed store is "uncertain" (the caller re-checks) and the entry is dropped; logs carry no key', async () => {
    const { service, redis } = make();
    redis.failNext = 'get';
    expect(await service.get(cookie)).toBeNull();
    redis.failNext = 'mget';
    expect(await service.readGenerations(IDS)).toBeNull();
    const ticket = (await service.readGenerations(IDS))!;
    redis.failNext = 'eval';
    expect(await service.fill(ticket, cookie, { applicationTarget: 'manager_web', security: SECURITY }, deadlines())).toBe('uncertain');
    expect(redis.strings.has(service.entryKey(cookie))).toBe(false);
    for (const [message] of warn.mock.calls) expect(String(message)).not.toMatch(/crewflow:/);
  });

  it("the re-check runs assertActiveReadOnly in the session's own tenant, with workspaceId null (H106)", async () => {
    const { service, tenantContext, sessionValidity } = make();
    await service.recheckAfterFill(IDS);
    expect(tenantContext.runInTenantContext).toHaveBeenCalledWith({ organisationId: IDS.organisationId, workspaceId: null, userId: IDS.userId, role: '' }, expect.any(Function));
    expect(sessionValidity.assertActiveReadOnly).toHaveBeenCalledWith({}, { sid: IDS.sessionId, userId: IDS.userId, organisationId: IDS.organisationId });
  });

  it('drop deletes the entry and its index memberships', async () => {
    const { service, redis } = make();
    await stored(service);
    const key = service.entryKey(cookie);
    expect(redis.sets.get(`idx:user:${IDS.userId}`)?.has(key)).toBe(true);
    expect(await service.drop(cookie, IDS)).toBe(true);
    expect(redis.strings.has(key)).toBe(false);
    expect(redis.sets.get(`idx:user:${IDS.userId}`)?.has(key)).toBe(false);
    expect(cacheDeleteBreakerOpen()).toBe(false);
  });

  it('review-552 L-2: a drop whose MULTI fails trips the breaker, so the entry PostgreSQL refused is never served', async () => {
    const { service, redis } = make();
    await stored(service);
    const key = service.entryKey(cookie);
    redis.failNext = 'exec';
    expect(await service.drop(cookie, IDS)).toBe(false);
    expect(redis.strings.has(key)).toBe(true); // the entry is still in Redis ...
    expect(cacheDeleteBreakerOpen()).toBe(true); // ... but this process no longer reads it
    const get = jest.spyOn(redis, 'get');
    expect(await service.get(cookie)).toBeNull();
    expect(get).not.toHaveBeenCalled();
    for (const [message] of warn.mock.calls) expect(String(message)).not.toMatch(/crewflow:/);
  });

  it('review-552 L-2: a drop whose MULTI reports a per-command error also trips the breaker', async () => {
    const { service, redis } = make();
    await stored(service);
    const multi = redis.multi.bind(redis);
    jest.spyOn(redis, 'multi').mockImplementation(() => {
      const tx = multi();
      tx.exec = async () => [[new Error('fake DEL error'), null]] as never;
      return tx;
    });
    expect(await service.drop(cookie, IDS)).toBe(false);
    expect(cacheDeleteBreakerOpen()).toBe(true);
    expect(await service.get(cookie)).toBeNull();
  });

  describe('owner H153: after a lost Redis connection, no hit and no store until the reconnect clear finished', () => {
    const events = new Map<string, Array<() => void>>();
    const conn = {
      status: 'ready',
      on: (e: string, l: () => void) => events.set(e, [...(events.get(e) ?? []), l]),
      removeListener: (e: string, l: () => void) => events.set(e, (events.get(e) ?? []).filter((x) => x !== l)),
      scan: async () => ['0', []] as [string, string[]],
      unlink: async () => 0,
    } as unknown as ReconnectClearClient & { status: string };
    const emit = (e: string) => (events.get(e) ?? []).forEach((l) => l());
    let release: (() => void) | null = null;
    beforeEach(() => {
      events.clear();
      conn.status = 'ready';
      attachSessionCacheReconnectClear(conn, {
        envName: 'test',
        logger: { log: () => undefined, warn: () => undefined },
        clear: () => new Promise((resolve) => (release = () => resolve({ scannedKeys: 0, deletedKeys: 0, skippedKeys: 0 }))),
      });
    });
    // L-1: attached to a connected client the gate starts closed and clears at once; open it for each test.
    beforeEach(async () => {
      release!();
      await new Promise((r) => setImmediate(r));
    });

    it('L-1: from process start nothing is read or stored until the first clear finished', async () => {
      resetSessionCacheGateForTests();
      attachSessionCacheReconnectClear(conn, {
        envName: 'test',
        logger: { log: () => undefined, warn: () => undefined },
        clear: () => new Promise((resolve) => (release = () => resolve({ scannedKeys: 0, deletedKeys: 0, skippedKeys: 0 }))),
      });
      const { service, redis } = make();
      const mget = jest.spyOn(redis, 'mget');
      expect(service.isActive()).toBe(false);
      expect(await service.readGenerations(IDS)).toBeNull();
      expect(mget).not.toHaveBeenCalled();
      release!();
      await new Promise((r) => setImmediate(r));
      expect(service.isActive()).toBe(true);
    });
    afterEach(() => resetSessionCacheGateForTests());

    it('gate closed: inactive, no read, no generations', async () => {
      const { service, redis } = make();
      await stored(service);
      emit('close');
      const get = jest.spyOn(redis, 'get');
      expect(service.isActive()).toBe(false);
      expect(await service.get(cookie)).toBeNull();
      expect(await service.readGenerations(IDS)).toBeNull();
      expect(get).not.toHaveBeenCalled();
      emit('ready');
      expect(service.isActive()).toBe(false); // still clearing
      release!();
      await new Promise((r) => setImmediate(r));
      expect(service.isActive()).toBe(true);
    });

    it('a fill whose ticket was read before a lost connection stores nothing, even after the clear', async () => {
      const { service, redis } = make();
      const ticket = (await service.readGenerations(IDS))!;
      emit('close');
      emit('ready');
      release!();
      await new Promise((r) => setImmediate(r));
      expect(service.isActive()).toBe(true);
      expect(await service.fill(ticket, cookie, { applicationTarget: 'manager_web', security: SECURITY }, deadlines())).toBe('skipped');
      expect(redis.strings.has(service.entryKey(cookie))).toBe(false);
    });

    it('a hit whose read straddles a lost connection is a miss', async () => {
      const { service, redis } = make();
      await stored(service);
      const realMget = redis.mget.bind(redis);
      jest.spyOn(redis, 'mget').mockImplementationOnce(async (...keys: string[]) => {
        emit('close'); // lost between the entry read and the generation read
        emit('ready');
        release!();
        return realMget(...keys);
      });
      expect(await service.get(cookie)).toBeNull();
    });
  });
});

