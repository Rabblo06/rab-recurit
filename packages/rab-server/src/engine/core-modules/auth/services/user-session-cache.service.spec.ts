import { createHash, createHmac, hkdfSync } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { derivePurposeKey, resolveAuthCacheMacKey, resolveUserSessionCacheKey } from '../../secret-encryption/keyring.util';
import type { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import {
  currentUserSessionCacheInvalidatorForTests,
  invalidateUserSessionCacheAfterCommit,
  registerUserSessionCacheInvalidator,
  unregisterUserSessionCacheInvalidator,
} from './user-session-cache-invalidation';
import {
  CachedSessionProjection,
  USER_SESSION_CACHE_INDEX_TTL_SECONDS,
  USER_SESSION_CACHE_MAX_TTL_SECONDS,
  UserSessionCacheService,
} from './user-session-cache.service';
import { runWithRequestContext, type RequestContextValue } from '../../../observability/request-context';
import { cacheDeleteBreakerOpen, resetCacheDeleteBreakerForTests } from '../../session-snapshot-cache/cache-delete-breaker';
import {
  awaitAllPendingCacheDeletes,
  awaitRequestCacheDeletes,
  pendingCacheDeleteCount,
  requestCacheDeletesOutcome,
} from '../../session-snapshot-cache/pending-cache-deletes';
import { resetSessionCacheGateForTests, sessionCacheGateOpen } from '../../session-snapshot-cache/session-cache-reconnect-clear';

/**
 * C1 session cache, unit level (no Redis, no database): an in-memory stand-in for the ioredis subset the service uses
 * (GET, SET EX, DEL, SMEMBERS, MULTI/EXEC with SET/SADD/EXPIRE/SREM/DEL), with TTLs and failure injection. The real Redis +
 * PostgreSQL proofs (every revoke path through the API, the race, the statement count) are
 * __tests__/integration/user-session-redis-cache.integration.spec.ts, which also runs as the restricted `crewflow` ACL user.
 */
const APP_SECRET = 'Zk3q8LmW1xT0vB7nR5cY2pH9dF4sJ6gA-unit-only';
/** The shared dedicated-HMAC test fixture (same value as auth-context-cache.key-separation.spec.ts). Test-only. */
const DEDICATED = 'p9Qw2Er7Ty1Ui8Op3As6Df0Gh5Jk4LzX';
/** A second, different app value for the same derivation. Test-only. */
const ALTERNATE_APP = 'another-secret-another-secret-xx';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_A2 = 'abababab-abab-4bab-8bab-abababababab';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

class FakeRedis {
  readonly strings = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();
  readonly ttls = new Map<string, number>();
  failNext: 'all' | 'exec' | 'smembers' | 'get' | null = null;
  down = false;
  /** The ioredis connection surface the H153 reconnect gate attaches to (events are emitted by the gate tests only). */
  status = 'ready';
  readonly listeners = new Map<string, Array<() => void>>();
  on(event: string, listener: () => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  removeListener(event: string, listener: () => void): this {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((l) => l !== listener));
    return this;
  }
  emit(event: string): void {
    for (const l of this.listeners.get(event) ?? []) l();
  }
  async scan(): Promise<[string, string[]]> {
    this.check('scan');
    return ['0', [...this.strings.keys(), ...this.sets.keys()].filter((k) => k.startsWith('crewflow:test:usersession:'))];
  }
  async unlink(...keys: string[]): Promise<number> {
    this.check('unlink');
    return this.delSync(keys);
  }

  private check(op: string): void {
    if (this.down) throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
    if (this.failNext === 'all' || this.failNext === op) {
      this.failNext = null;
      throw new Error(`NOPERM this user has no permissions to access 'crewflow:test:usersession:v1:tok:feed' key`);
    }
  }

  async get(key: string): Promise<string | null> {
    this.check('get');
    return this.strings.get(key) ?? null;
  }

  async del(...keys: string[]): Promise<number> {
    this.check('del');
    return this.delSync(keys);
  }

  async smembers(key: string): Promise<string[]> {
    this.check('smembers');
    return [...(this.sets.get(key) ?? [])];
  }

  private delSync(keys: string[]): number {
    let n = 0;
    for (const k of keys) {
      if (this.strings.delete(k) || this.sets.delete(k)) n++;
      this.ttls.delete(k);
    }
    return n;
  }

  multi() {
    const ops: Array<() => unknown> = [];
    const chain = {
      set: (k: string, v: string, _ex: 'EX', ttl: number) => (ops.push(() => (this.strings.set(k, v), this.ttls.set(k, ttl), 'OK')), chain),
      sadd: (k: string, m: string) => (ops.push(() => (this.sets.get(k) ?? this.sets.set(k, new Set()).get(k)!).add(m)), chain),
      expire: (k: string, ttl: number) => (ops.push(() => (this.ttls.set(k, ttl), 1)), chain),
      srem: (k: string, ...m: string[]) =>
        (ops.push(() => {
          const s = this.sets.get(k);
          m.forEach((x) => s?.delete(x));
          if (s && s.size === 0) this.sets.delete(k);
          return m.length;
        }),
        chain),
      del: (...k: string[]) => (ops.push(() => this.delSync(k)), chain),
      exec: async (): Promise<Array<[Error | null, unknown]>> => {
        this.check('exec');
        return ops.map((op) => [null, op()]);
      },
    };
    return chain;
  }
}

function make(values: Record<string, unknown> = {}) {
  const redis = new FakeRedis();
  const env = {
    get: (key: string) =>
      ({ NODE_ENV: 'test', APP_SECRET, APP_AUTH_CACHE_HMAC_KEY: undefined, USER_SESSION_CACHE_ENABLED: true, ...values })[key],
  };
  const service = new UserSessionCacheService(env as never, { client: redis } as unknown as AuthCacheRedisClientProvider);
  return { service, redis };
}

const projection = (over: Partial<CachedSessionProjection> = {}): CachedSessionProjection => ({
  sessionId: 'c0ffee00-0000-4000-8000-000000000001',
  userId: USER_A,
  organisationId: ORG_A,
  applicationTarget: 'manager_web',
  absoluteExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  ...over,
});
const hashOf = (cookie: string) => createHash('sha256').update(cookie).digest('hex');

type Sub = { afterTransactionCommit: (e: { queryRunner: unknown }) => unknown; afterTransactionRollback: (e: { queryRunner: unknown }) => unknown };
function fakeTransaction() {
  const subscribers: Sub[] = [];
  const runner = { isReleased: false, isTransactionActive: true };
  const manager = { queryRunner: runner, connection: { subscribers } } as never;
  return {
    manager,
    commit: () => {
      runner.isTransactionActive = false;
      subscribers.forEach((s) => s.afterTransactionCommit({ queryRunner: runner }));
    },
    rollback: () => {
      runner.isTransactionActive = false;
      subscribers.forEach((s) => s.afterTransactionRollback({ queryRunner: runner }));
    },
  };
}
const settle = () => new Promise((r) => setImmediate(r));
// H153: the reconnect gate is process-wide; every test starts from 'not attached'.
afterEach(() => resetSessionCacheGateForTests());

describe('UserSessionCacheService — C1 keys (owner H12: HKDF of the auth-context MAC key, its own label, HMAC names)', () => {
  it('the key-naming key is HKDF(auth-context MAC key, "crewflow/c1-session-cache/v1") and equals no other derived key', () => {
    const mac = resolveAuthCacheMacKey(APP_SECRET, undefined).key;
    const expected = Buffer.from(hkdfSync('sha256', mac, Buffer.alloc(0), 'crewflow/c1-session-cache/v1', 32));
    const key = resolveUserSessionCacheKey(APP_SECRET, undefined);
    expect(key.equals(expected)).toBe(true);
    const others = [mac, derivePurposeKey(APP_SECRET, 'jwt-access', 'derived-v1'), derivePurposeKey(APP_SECRET, 'auth-cache-hmac', 'derived-v1'), Buffer.from(APP_SECRET)];
    for (const other of others) expect(key.equals(other)).toBe(false);
    // Follows the dedicated APP_AUTH_CACHE_HMAC_KEY when set (no new secret of its own), and changes with it.
    expect(resolveUserSessionCacheKey(APP_SECRET, DEDICATED).equals(key)).toBe(false);
    expect(resolveUserSessionCacheKey(ALTERNATE_APP, DEDICATED).equals(resolveUserSessionCacheKey(APP_SECRET, DEDICATED))).toBe(true);
  });

  it('the entry key is an HMAC of the cookie hash, never the plain sha256 (the pre-C1 key), and contains no hash or id', () => {
    const { service } = make();
    const hash = hashOf('crewflow_sess_unit');
    const key = service.tokenEntryKey(hash);
    expect(key).toMatch(/^crewflow:test:usersession:v1:tok:[0-9a-f]{64}$/);
    expect(key).not.toContain(hash);
    expect(key).not.toBe(`crewflow:test:usersession:${hash}`);
    const digest = key.split(':').pop()!;
    expect(digest).not.toBe(createHash('sha256').update(hash).digest('hex'));
    expect(digest).toBe(createHmac('sha256', resolveUserSessionCacheKey(APP_SECRET, undefined)).update('tok').update('\n').update(hash).digest('hex'));
    for (const id of [USER_A, ORG_A]) {
      expect(service.indexKey({ kind: 'user', userId: id })).not.toContain(id);
      expect(service.indexKey({ kind: 'organisation', organisationId: id })).not.toContain(id);
    }
  });

  it('kinds are domain-separated: the same value never names two kinds, and tenants never share an index key', () => {
    const { service } = make();
    const v = ORG_A;
    const keys = [service.tokenEntryKey(v), service.indexKey({ kind: 'session', sessionId: v }), service.indexKey({ kind: 'user', userId: v }), service.indexKey({ kind: 'organisation', organisationId: v })];
    expect(new Set(keys.map((k) => k.split(':').pop())).size).toBe(4);
    expect(service.indexKey({ kind: 'organisation', organisationId: ORG_A })).not.toBe(service.indexKey({ kind: 'organisation', organisationId: ORG_B }));
    // Another environment never names the same key (NODE_ENV prefix).
    expect(make({ NODE_ENV: 'production' }).service.tokenEntryKey(v)).not.toBe(service.tokenEntryKey(v));
  });
});

describe('UserSessionCacheService — fill, read and TTLs', () => {
  it('set writes the entry with TTL <= 60 s and adds it to its session, user and organisation index sets with a longer TTL', async () => {
    const { service, redis } = make();
    const hash = hashOf('c-1');
    const p = projection();
    expect(await service.set(hash, p)).toBe(true);
    const entry = service.tokenEntryKey(hash);
    expect(JSON.parse(redis.strings.get(entry)!)).toEqual(p);
    expect(redis.ttls.get(entry)).toBe(USER_SESSION_CACHE_MAX_TTL_SECONDS);
    for (const index of [
      service.indexKey({ kind: 'session', sessionId: p.sessionId }),
      service.indexKey({ kind: 'user', userId: p.userId }),
      service.indexKey({ kind: 'organisation', organisationId: p.organisationId }),
    ]) {
      expect([...redis.sets.get(index)!]).toEqual([entry]);
      expect(redis.ttls.get(index)).toBe(USER_SESSION_CACHE_INDEX_TTL_SECONDS);
    }
    expect(USER_SESSION_CACHE_INDEX_TTL_SECONDS).toBeGreaterThan(USER_SESSION_CACHE_MAX_TTL_SECONDS);
    expect(await service.get(hash)).toEqual(p);
    // The raw cookie and its hash are nowhere in Redis.
    const dump = JSON.stringify([...redis.strings.entries(), ...[...redis.sets.entries()].map(([k, s]) => [k, [...s]])]);
    expect(dump).not.toContain(hash);
    expect(dump).not.toContain('c-1');
  });

  it('the TTL is capped at the session absolute expiry; an entry past it is a miss; a session about to end is not cached', async () => {
    const { service, redis } = make();
    const soon = projection({ absoluteExpiresAt: new Date(Date.now() + 20_500).toISOString() });
    await service.set(hashOf('soon'), soon);
    expect(redis.ttls.get(service.tokenEntryKey(hashOf('soon')))).toBe(20);
    expect(await service.set(hashOf('now'), projection({ absoluteExpiresAt: new Date(Date.now() + 500).toISOString() }))).toBe(false);
    redis.strings.set(service.tokenEntryKey(hashOf('old')), JSON.stringify(projection({ absoluteExpiresAt: new Date(Date.now() - 1).toISOString() })));
    expect(await service.get(hashOf('old'))).toBeNull();
  });

  it('a malformed or wrongly-shaped entry is a miss, never trusted', async () => {
    const { service, redis } = make();
    for (const raw of ['not json', '{}', JSON.stringify({ ...projection(), userId: 7 }), 'null']) {
      redis.strings.set(service.tokenEntryKey(hashOf('m')), raw);
      expect(await service.get(hashOf('m'))).toBeNull();
    }
  });

  it('flag off: no read and no write (the default; C1 switch-on is a later PR)', async () => {
    const { service, redis } = make({ USER_SESSION_CACHE_ENABLED: false });
    expect(await service.set(hashOf('x'), projection())).toBe(false);
    expect(redis.strings.size).toBe(0);
    redis.strings.set(service.tokenEntryKey(hashOf('x')), JSON.stringify(projection()));
    expect(await service.get(hashOf('x'))).toBeNull();
  });
});

describe('UserSessionCacheService — owner H19: the entry lasts at most 60 s, whatever the config says', () => {
  it('USER_SESSION_CACHE_TTL_SECONDS can shorten the TTL', async () => {
    const { service, redis } = make({ USER_SESSION_CACHE_TTL_SECONDS: 15 });
    expect(service.entryTtlSeconds()).toBe(15);
    expect(await service.set(hashOf('short'), projection())).toBe(true);
    expect(redis.ttls.get(service.tokenEntryKey(hashOf('short')))).toBe(15);
  });

  it.each([61, 600, 86_400, Number.MAX_SAFE_INTEGER])('a configured %p (validation bypassed) is clamped to the hard 60 s cap', async (configured) => {
    const { service, redis } = make({ USER_SESSION_CACHE_TTL_SECONDS: configured });
    expect(USER_SESSION_CACHE_MAX_TTL_SECONDS).toBe(60);
    expect(service.entryTtlSeconds()).toBe(60);
    expect(await service.set(hashOf('long'), projection())).toBe(true);
    expect(redis.ttls.get(service.tokenEntryKey(hashOf('long')))).toBe(60);
  });

  it.each([0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '60'])('a configured %p that is not a whole number >= 1 caches nothing (fail closed to PostgreSQL)', async (configured) => {
    const { service, redis } = make({ USER_SESSION_CACHE_TTL_SECONDS: configured });
    expect(service.entryTtlSeconds()).toBeNull();
    expect(await service.set(hashOf('bad'), projection())).toBe(false);
    expect(redis.strings.size).toBe(0);
  });

  it('the TTL never exceeds 60 s nor the time left in the session, together', async () => {
    const { service, redis } = make({ USER_SESSION_CACHE_TTL_SECONDS: 600 });
    await service.set(hashOf('ends-soon'), projection({ absoluteExpiresAt: new Date(Date.now() + 10_500).toISOString() }));
    expect(redis.ttls.get(service.tokenEntryKey(hashOf('ends-soon')))).toBe(10);
  });
});

describe('UserSessionCacheService — deletes (C2 (b) session id, H13 user and organisation indexes)', () => {
  async function seed() {
    const ctx = make();
    const { service } = ctx;
    const a1 = projection({ sessionId: 's-a1' });
    const a1b = projection({ sessionId: 's-a1' }); // a second cookie entry of the same session
    const a2 = projection({ sessionId: 's-a2' });
    const other = projection({ sessionId: 's-a3', userId: USER_A2 });
    const b = projection({ sessionId: 's-b1', userId: USER_B, organisationId: ORG_B });
    for (const [c, p] of [['a1', a1], ['a1b', a1b], ['a2', a2], ['other', other], ['b', b]] as const) await service.set(hashOf(c), p);
    const live = async () => {
      const out: string[] = [];
      for (const c of ['a1', 'a1b', 'a2', 'other', 'b']) if (await service.get(hashOf(c))) out.push(c);
      return out;
    };
    return { ...ctx, live };
  }

  it('a single-session revoke deletes exactly that session’s entries by session id (no cookie hash needed)', async () => {
    const { service, live } = await seed();
    expect(await service.invalidate({ kind: 'session', sessionId: 's-a1' }, 'logout')).toEqual({ ok: true, deleted: 2 });
    expect(await live()).toEqual(['a2', 'other', 'b']);
  });

  it('a user-wide revoke deletes every session of that user and nobody else’s', async () => {
    const { service, live } = await seed();
    expect((await service.invalidate({ kind: 'user', userId: USER_A }, 'password_reset')).deleted).toBe(3);
    expect(await live()).toEqual(['other', 'b']);
  });

  it('TENANT ISOLATION: organisation A’s revoke deletes all of A’s entries and never touches organisation B’s', async () => {
    const { service, live, redis } = await seed();
    expect((await service.invalidate({ kind: 'organisation', organisationId: ORG_A }, 'organisation_suspended')).deleted).toBe(4);
    expect(await live()).toEqual(['b']);
    expect(redis.sets.get(service.indexKey({ kind: 'organisation', organisationId: ORG_B }))?.size).toBe(1);
  });

  it('invalidateEntry (the guard’s L3 re-check) deletes one entry and its index memberships', async () => {
    const { service, redis, live } = await seed();
    expect(await service.invalidateEntry(hashOf('a1'), { sessionId: 's-a1', userId: USER_A, organisationId: ORG_A })).toBe(true);
    expect(await live()).toEqual(['a1b', 'a2', 'other', 'b']);
    expect(redis.sets.get(service.indexKey({ kind: 'session', sessionId: 's-a1' }))?.has(service.tokenEntryKey(hashOf('a1')))).toBe(false);
  });

  it('owner H19 "deletes the key, then re-checks": an entry a concurrent fill adds while the delete runs is deleted by the re-check pass', async () => {
    const { service, redis, live } = await seed();
    const late = projection({ sessionId: 's-a1' }); // the revoked session, filled again by a request that read it before the commit
    const lateKey = service.tokenEntryKey(hashOf('late'));
    const index = service.indexKey({ kind: 'session', sessionId: 's-a1' });
    const realMulti = redis.multi.bind(redis);
    let injected = false;
    redis.multi = (() => {
      const chain = realMulti();
      const exec = chain.exec;
      chain.exec = async () => {
        const results = await exec();
        if (!injected) {
          // Lands after the first pass read the index and deleted what it listed: a plain delete would miss it.
          injected = true;
          redis.strings.set(lateKey, JSON.stringify(late));
          (redis.sets.get(index) ?? redis.sets.set(index, new Set()).get(index)!).add(lateKey);
        }
        return results;
      };
      return chain;
    }) as never;
    expect(await service.invalidate({ kind: 'session', sessionId: 's-a1' }, 'logout')).toEqual({ ok: true, deleted: 3 });
    expect(redis.strings.has(lateKey)).toBe(false);
    expect(redis.sets.has(index)).toBe(false);
    expect(await live()).toEqual(['a2', 'other', 'b']);
  });

  it('the re-check is bounded: a fill that keeps landing is chased at most 3 passes, then left to PostgreSQL (the fill’s own liveness re-read)', async () => {
    const { service, redis } = make();
    let n = 0;
    const smembers = jest.spyOn(redis, 'smembers').mockImplementation(async (key: string) => {
      const member = service.tokenEntryKey(hashOf(`busy-${n++}`));
      redis.strings.set(member, JSON.stringify(projection()));
      (redis.sets.get(key) ?? redis.sets.set(key, new Set()).get(key)!).add(member);
      return [...redis.sets.get(key)!];
    });
    const result = await service.invalidate({ kind: 'user', userId: USER_A }, 'password_reset');
    expect(result).toEqual({ ok: true, deleted: 3 });
    expect(smembers).toHaveBeenCalledTimes(3);
  });

  it('deletes work with the flag OFF too (an entry from another replica, or from before a switch-off, still goes)', async () => {
    const { service, live, redis } = await seed();
    const off = new UserSessionCacheService(
      { get: (k: string) => ({ NODE_ENV: 'test', APP_SECRET, USER_SESSION_CACHE_ENABLED: false })[k as 'NODE_ENV'] } as never,
      { client: redis } as unknown as AuthCacheRedisClientProvider,
    );
    expect((await off.invalidate({ kind: 'user', userId: USER_A }, 'logout')).deleted).toBe(3);
    expect(await live()).toEqual(['other', 'b']);
  });

  it('a failed delete is logged (warn, no key, cookie, hash or id in the line) and reported, never thrown', async () => {
    const { service, redis } = await seed();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      redis.failNext = 'smembers';
      await expect(service.invalidate({ kind: 'user', userId: USER_A }, 'password_reset')).resolves.toEqual({ ok: false, deleted: 0 });
      redis.failNext = 'exec';
      await expect(service.invalidateEntry(hashOf('a2'), { sessionId: 's-a2', userId: USER_A, organisationId: ORG_A })).resolves.toBe(false);
      expect(warn).toHaveBeenCalledTimes(2);
      const lines = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(lines).toMatch(/user session cache delete failed \(user, after password_reset\)/);
      expect(lines).toMatch(/expire within 60 s and PostgreSQL still refuses the session/);
      for (const secret of [hashOf('a2'), USER_A, ORG_A, 's-a2', 'crewflow:test', APP_SECRET]) expect(lines).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('UserSessionCacheService — Redis down: fail closed to the uncached path, logged', () => {
  it('get is a miss, set reports not written, deletes report failure — none throws; GET/SET warnings are rate-limited', async () => {
    const { service, redis } = make();
    redis.down = true;
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      for (let i = 0; i < 5; i++) {
        expect(await service.get(hashOf('d'))).toBeNull();
        expect(await service.set(hashOf('d'), projection())).toBe(false);
      }
      expect((await service.invalidate({ kind: 'session', sessionId: 's' }, 'logout')).ok).toBe(false);
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.includes('GET failed'))).toHaveLength(1);
      expect(lines.filter((l) => l.includes('SET failed'))).toHaveLength(1);
      expect(lines.filter((l) => l.includes('delete failed'))).toHaveLength(1);
      expect(lines.join('\n')).toMatch(/uncached PostgreSQL path/);
    } finally {
      warn.mockRestore();
    }
  });

  it('a Redis command timeout or ACL refusal on GET is a miss (the request goes to PostgreSQL), never a hit', async () => {
    const { service, redis } = make();
    await service.set(hashOf('t'), projection());
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      jest.spyOn(redis, 'get').mockRejectedValueOnce(new Error('Command timed out'));
      expect(await service.get(hashOf('t'))).toBeNull();
      redis.failNext = 'get';
      expect(await service.get(hashOf('t'))).toBeNull();
      // Back up: the entry is served again.
      expect(await service.get(hashOf('t'))).not.toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('a MULTI that times out on the client (the SET may have applied without its SADDs) takes the entry out again too', async () => {
    const { service, redis } = make();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const realMulti = redis.multi.bind(redis);
    redis.multi = (() => {
      const chain = realMulti();
      chain.exec = async () => {
        redis.strings.set(service.tokenEntryKey(hashOf('timeout')), JSON.stringify(projection())); // applied server-side, unindexed
        throw new Error('Command timed out');
      };
      return chain;
    }) as never;
    try {
      expect(await service.set(hashOf('timeout'), projection())).toBe(false);
      expect(redis.strings.has(service.tokenEntryKey(hashOf('timeout')))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('a MULTI that fails after the SET may have landed takes the entry out again (never an unindexed entry)', async () => {
    const { service, redis } = make();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const realMulti = redis.multi.bind(redis);
    redis.multi = (() => {
      const chain = realMulti();
      const exec = chain.exec;
      chain.exec = async () => {
        const results = await exec();
        results[1] = [new Error('NOPERM'), null];
        return results;
      };
      return chain;
    }) as never;
    try {
      expect(await service.set(hashOf('half'), projection())).toBe(false);
      expect(redis.strings.has(service.tokenEntryKey(hashOf('half')))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('UserSessionCacheService — deletes run right AFTER the commit (never before, discarded on rollback)', () => {
  afterEach(() => {
    const current = currentUserSessionCacheInvalidatorForTests();
    if (current) unregisterUserSessionCacheInvalidator(current);
  });

  it('registered on module init: the process-wide hook reaches it; unregistered on destroy', () => {
    const { service } = make();
    service.onModuleInit();
    expect(currentUserSessionCacheInvalidatorForTests()).toBe(service);
    service.onModuleDestroy();
    expect(currentUserSessionCacheInvalidatorForTests()).toBeNull();
  });

  it('inside a transaction nothing is deleted until the outermost commit; then the target’s entries go', async () => {
    const { service, redis } = make();
    service.onModuleInit();
    await settle(); // H153 L-1: the gate opens once the first connection was cleared
    await service.set(hashOf('t'), projection({ sessionId: 's-t' }));
    const tx = fakeTransaction();
    invalidateUserSessionCacheAfterCommit(tx.manager, { kind: 'session', sessionId: 's-t' }, 'logout');
    await settle();
    expect(redis.strings.has(service.tokenEntryKey(hashOf('t')))).toBe(true); // not before the commit
    tx.commit();
    await settle();
    await settle();
    expect(redis.strings.has(service.tokenEntryKey(hashOf('t')))).toBe(false);
  });

  it('a rolled-back transaction deletes nothing (nothing was revoked)', async () => {
    const { service, redis } = make();
    service.onModuleInit();
    await settle(); // H153 L-1: the gate opens once the first connection was cleared
    await service.set(hashOf('r'), projection());
    const tx = fakeTransaction();
    invalidateUserSessionCacheAfterCommit(tx.manager, { kind: 'user', userId: USER_A }, 'password_changed');
    tx.rollback();
    await settle();
    expect(redis.strings.has(service.tokenEntryKey(hashOf('r')))).toBe(true);
  });

  it('with no open transaction (the change already committed) the delete starts at once', async () => {
    const { service, redis } = make();
    service.onModuleInit();
    await settle(); // H153 L-1: the gate opens once the first connection was cleared
    await service.set(hashOf('n'), projection());
    invalidateUserSessionCacheAfterCommit({ queryRunner: undefined } as never, { kind: 'organisation', organisationId: ORG_A }, 'organisation_suspended');
    await settle();
    expect(redis.strings.has(service.tokenEntryKey(hashOf('n')))).toBe(false);
  });

  it('a delete that cannot be scheduled is logged, never silent; the hook never throws into the revoke', () => {
    const { service } = make();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      registerUserSessionCacheInvalidator(service);
      const tx = fakeTransaction();
      for (let i = 0; i < 65; i++) invalidateUserSessionCacheAfterCommit(tx.manager, { kind: 'user', userId: USER_A }, 'logout');
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/could not be scheduled after commit \(user, after logout\)/);
      registerUserSessionCacheInvalidator({ afterCommit: () => { throw new Error('boom'); } });
      expect(() => invalidateUserSessionCacheAfterCommit(tx.manager, { kind: 'user', userId: USER_A }, 'logout')).not.toThrow();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('UserSessionCacheService — §7 (H47 Y3): deletes are tracked for the request, and a delete that fails opens the breaker', () => {
  beforeEach(() => resetCacheDeleteBreakerForTests());
  afterEach(async () => {
    const current = currentUserSessionCacheInvalidatorForTests();
    if (current) unregisterUserSessionCacheInvalidator(current);
    await awaitAllPendingCacheDeletes(200);
    resetCacheDeleteBreakerForTests();
  });

  it('the after-commit delete is tracked against the request it ran in, so that request can wait for it', async () => {
    const { service, redis } = make();
    service.onModuleInit();
    await settle(); // H153 L-1: the gate opens once the first connection was cleared
    await service.set(hashOf('w'), projection({ sessionId: 's-w' }));
    const value: RequestContextValue = { requestId: 'r', method: 'POST', routeTemplate: '/t', startedAt: 0, metrics: { sqlCount: 0, transactionCount: 0, stages: {} } };
    await runWithRequestContext(value, async () => {
      const tx = fakeTransaction();
      invalidateUserSessionCacheAfterCommit(tx.manager, { kind: 'session', sessionId: 's-w' }, 'logout');
      tx.commit();
      expect(pendingCacheDeleteCount()).toBe(1);
      await expect(awaitRequestCacheDeletes(1_000)).resolves.toBe(true);
    });
    expect(redis.strings.has(service.tokenEntryKey(hashOf('w')))).toBe(false);
    expect(cacheDeleteBreakerOpen()).toBe(false);
  });

  it('a failed delete (index read or MULTI) opens the breaker', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { service, redis } = make();
      redis.failNext = 'smembers';
      await service.invalidate({ kind: 'user', userId: USER_A }, 'password_reset');
      expect(cacheDeleteBreakerOpen()).toBe(true);
      resetCacheDeleteBreakerForTests();
      redis.failNext = 'exec';
      await service.invalidateEntry(hashOf('x'), { sessionId: 's-x', userId: USER_A, organisationId: ORG_A });
      expect(cacheDeleteBreakerOpen()).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('a delete that cannot be scheduled opens the breaker; a successful delete does not', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { service } = make();
      registerUserSessionCacheInvalidator(service);
      await service.invalidate({ kind: 'user', userId: USER_A }, 'logout');
      expect(cacheDeleteBreakerOpen()).toBe(false);
      const tx = fakeTransaction();
      for (let i = 0; i < 65; i++) invalidateUserSessionCacheAfterCommit(tx.manager, { kind: 'user', userId: USER_A }, 'logout');
      expect(cacheDeleteBreakerOpen()).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('UserSessionCacheService — owner H153: a failed delete is shown to sign-out; no cache use after a lost connection until cleared', () => {
  const context = (): RequestContextValue => ({ requestId: 'r', method: 'POST', routeTemplate: '/t', startedAt: 0, metrics: { sqlCount: 0, transactionCount: 0, stages: {} } });
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  beforeEach(() => {
    resetCacheDeleteBreakerForTests();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    const current = currentUserSessionCacheInvalidatorForTests();
    if (current) unregisterUserSessionCacheInvalidator(current);
    await awaitAllPendingCacheDeletes(200);
    resetCacheDeleteBreakerForTests();
    resetSessionCacheGateForTests();
    warn.mockRestore();
    log.mockRestore();
  });

  it("the after-commit delete that fails marks its request 'failed'; one that completes leaves it 'ok'", async () => {
    const { service, redis } = make();
    service.onModuleInit();
    await settle(); // H153 L-1: the gate opens once the first connection was cleared
    const run = (fail: boolean) =>
      runWithRequestContext(context(), async () => {
        if (fail) redis.failNext = 'smembers';
        const tx = fakeTransaction();
        invalidateUserSessionCacheAfterCommit(tx.manager, { kind: 'session', sessionId: 's-1' }, 'logout');
        tx.commit();
        return requestCacheDeletesOutcome(1_000);
      });
    await expect(run(false)).resolves.toBe('ok');
    await expect(run(true)).resolves.toBe('failed');
  });

  it('a delete that cannot be scheduled (too many in one transaction) marks the request failed', async () => {
    const { service } = make();
    service.onModuleInit();
    await settle(); // H153 L-1: the gate opens once the first connection was cleared
    const outcome = await runWithRequestContext(context(), async () => {
      const tx = fakeTransaction();
      for (let i = 0; i < 65; i++) invalidateUserSessionCacheAfterCommit(tx.manager, { kind: 'user', userId: USER_A }, 'logout');
      tx.commit();
      return requestCacheDeletesOutcome(1_000);
    });
    expect(outcome).toBe('failed');
  });

  it('after a lost connection: no read and no write until the session-cache keys are cleared on the new connection', async () => {
    const { service, redis } = make();
    service.onModuleInit();
    await settle(); // H153 L-1: the gate opens once the first connection was cleared
    const hash = hashOf('g');
    expect(await service.set(hash, projection())).toBe(true);
    redis.status = 'reconnecting';
    redis.emit('close');
    expect(sessionCacheGateOpen()).toBe(false);
    const get = jest.spyOn(redis, 'get');
    expect(await service.get(hash)).toBeNull(); // read from PostgreSQL instead
    expect(await service.set(hashOf('g2'), projection())).toBe(false);
    expect(get).not.toHaveBeenCalled();
    redis.status = 'ready';
    redis.emit('ready');
    await settle();
    expect(sessionCacheGateOpen()).toBe(true);
    expect(redis.strings.has(service.tokenEntryKey(hash))).toBe(false); // the entry from before the loss is gone
    expect(await service.set(hash, projection())).toBe(true);
    expect(await service.get(hash)).not.toBeNull();
  });

  it('flag off: nothing is attached (no Redis command, gate always open); destroy detaches', () => {
    const off = make({ USER_SESSION_CACHE_ENABLED: false });
    off.service.onModuleInit();
    expect(off.redis.listeners.size).toBe(0);
    off.service.onModuleDestroy();
    const on = make();
    on.service.onModuleInit();
    expect((on.redis.listeners.get('ready') ?? []).length).toBe(1);
    on.service.onModuleDestroy();
    expect((on.redis.listeners.get('ready') ?? []).length).toBe(0);
  });
});
