/**
 * Step 6 (Redis set up properly), item 5: `cache:flush <namespace>` deletes ONE allow-listed cache namespace by SCAN + UNLINK,
 * in batches, and can never reach BullMQ or any other key, whatever the argument. Pure parts always run; the real-Redis
 * part runs when TEST_REDIS_URL / REDIS_URL is set (CI's service Redis), under a unique per-run environment name so it only
 * ever reads or changes keys it wrote itself.
 */
import { randomBytes } from 'node:crypto';

import Redis from 'ioredis';

import { CacheFlushCommand, CacheFlushRunDeps, runAuditedCacheFlush } from '../../../../command/cache-flush.command';
import { CacheFlushResult, runCacheFlush } from '../cache-flush';
import {
  assertFlushableNamespace,
  bullmqKeyPrefixes,
  CacheFlushError,
  cacheNamespacePrefix,
  deleteCacheNamespace,
  FLUSHABLE_CACHE_NAMESPACES,
  isFlushableKey,
  isProtectedRedisKey,
  isSessionGenerationKey,
} from './entity-cache-flush';

describe('cache:flush namespace allow-list (pure)', () => {
  it.each(['*', 'bull', 'bull:*', 'crewflow:*', 'usersession*', 'usersession:*', 'a:b', 'login-rate', 'mfa-challenge', 'step-up', 'ai', 'rt', 'throttler', '', ' usersession', 'USERSESSION', '__proto__', 'constructor', 'toString'])(
    'refuses %p',
    (value) => {
      expect(() => assertFlushableNamespace(value)).toThrow(CacheFlushError);
    },
  );

  it('accepts the four namespaces and their engine:* aliases', () => {
    expect(['entitycache', 'usersession', 'authctx', 'metadata'].map(assertFlushableNamespace)).toEqual(['entitycache', 'usersession', 'authctx', 'metadata']);
    expect(['engine:core-entity', 'engine:auth-session', 'engine:auth-context', 'engine:metadata'].map(assertFlushableNamespace)).toEqual([
      'entitycache',
      'usersession',
      'authctx',
      'metadata',
    ]);
  });

  it('a refusal never echoes a value that is not a short plain token', () => {
    const crafted = `bull:*\nFLUSHALL ${'x'.repeat(50)}`;
    try {
      assertFlushableNamespace(crafted);
      throw new Error('not refused');
    } catch (error) {
      expect((error as Error).message).not.toContain('FLUSHALL');
      expect((error as Error).message).toContain('(the given value)');
    }
  });

  it('prefixes are built from constants and a validated NODE_ENV, never from the argument', () => {
    expect(cacheNamespacePrefix('usersession', 'production')).toBe('crewflow:production:usersession:');
    expect(cacheNamespacePrefix('metadata', 'test')).toBe('crewflow:test:metadata:v1:');
    expect(() => cacheNamespacePrefix('usersession', 'prod*')).toThrow();
    expect(bullmqKeyPrefixes('production', undefined)).toEqual(['bull:', 'crewflow:production:bull:']);
    expect(bullmqKeyPrefixes('production', ' custom:q ')).toEqual(['bull:', 'custom:q:']);
  });

  it('isFlushableKey: only keys under the namespace prefix, and never a BullMQ key', () => {
    const prefix = 'crewflow:test:usersession:';
    const queues = bullmqKeyPrefixes('test', undefined);
    expect(isFlushableKey('crewflow:test:usersession:abc', prefix, queues)).toBe(true);
    expect(isFlushableKey('crewflow:test:authctx:abc', prefix, queues)).toBe(false);
    expect(isFlushableKey('bull:rab-email:1', prefix, queues)).toBe(false);
    expect(isFlushableKey('crewflow:test:bull:crewflow-scan:1', prefix, queues)).toBe(false);
    // A key under the prefix that also matches a (misconfigured) queue prefix is still never deleted.
    expect(isFlushableKey('crewflow:test:usersession:q:1', prefix, ['crewflow:test:usersession:q:'])).toBe(false);
  });

  it('deleteCacheNamespace refuses entitycache and a BULLMQ_PREFIX that overlaps the namespace, before any SCAN', async () => {
    const redis = { scan: jest.fn(), unlink: jest.fn() };
    await expect(deleteCacheNamespace(redis as never, 'entitycache', 'test')).rejects.toThrow(/epoch bump/);
    for (const bullmqPrefix of ['crewflow:test:usersession', 'crewflow:test:usersession:jobs', 'crewflow:test']) {
      await expect(deleteCacheNamespace(redis as never, 'usersession', 'test', { bullmqPrefix })).rejects.toThrow(/BULLMQ_PREFIX overlaps/);
    }
    expect(redis.scan).not.toHaveBeenCalled();
    expect(redis.unlink).not.toHaveBeenCalled();
  });

  it('review-552-H153 L-3: every usersession delete keeps the F-1 generation counters (no ABA on the fill fence)', async () => {
    const keys = ['tok:a', 'v1:tok:b', 'v1:idx:user:c', 'v2:tok:d', 'v2:bsid:e', 'v2:sgen:f', 'v2:ugen:g', 'v2:ogen:h'].map((k) => `crewflow:test:usersession:${k}`);
    const redis = { scan: jest.fn(async () => ['0', keys] as [string, string[]]), unlink: jest.fn(async (...k: string[]) => k.length) };
    const result = await deleteCacheNamespace(redis as never, 'usersession', 'test');
    expect(redis.unlink).toHaveBeenCalledWith(...keys.slice(0, 5));
    expect(result).toEqual({ scannedKeys: 8, deletedKeys: 5, skippedKeys: 3 });
    expect(keys.filter(isSessionGenerationKey)).toHaveLength(3);
    // Only the usersession namespace has counters; a key shaped like one elsewhere is an ordinary cache key.
    const other = { scan: jest.fn(async () => ['0', ['crewflow:test:authctx:v2:sgen:x']] as [string, string[]]), unlink: jest.fn(async () => 1) };
    await deleteCacheNamespace(other as never, 'authctx', 'test');
    expect(other.unlink).toHaveBeenCalledWith('crewflow:test:authctx:v2:sgen:x');
  });

  it('runCacheFlush refuses a crafted namespace or an overlapping BULLMQ_PREFIX before connecting to Redis', async () => {
    // Port 1 on loopback: any connection attempt would fail with a connection error, not the refusal asserted here.
    const env = { NODE_ENV: 'test', REDIS_URL: 'redis://127.0.0.1:1' };
    const log = jest.fn();
    for (const ns of ['*', 'bull', 'usersession*']) {
      await expect(runCacheFlush(ns, env, log)).rejects.toThrow(/is not flushable/);
    }
    await expect(runCacheFlush('usersession', { ...env, BULLMQ_PREFIX: 'crewflow:test:usersession' }, log)).rejects.toThrow(/BULLMQ_PREFIX overlaps/);
    await expect(runCacheFlush('usersession', { NODE_ENV: 'test' }, log)).rejects.toThrow(/REDIS_URL is required/);
    expect(log).not.toHaveBeenCalled();
  });

  it('an unreachable Redis is reported without its host (error code only)', async () => {
    const error = (await runCacheFlush('usersession', { NODE_ENV: 'test', REDIS_URL: 'redis://127.0.0.1:1' }, jest.fn()).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(CacheFlushError);
    expect(error.message).toMatch(/^cache:flush could not complete against Redis( \([A-Z_]+\))?; details not shown\.$/);
    expect(error.message).not.toContain('127.0.0.1');
  });

  it('the nest-commander command takes exactly one namespace and refuses a crafted one', async () => {
    const command = new CacheFlushCommand({} as never, {} as never, {} as never);
    await expect(command.run([])).rejects.toThrow(/exactly one namespace/);
    await expect(command.run(['usersession', 'authctx'])).rejects.toThrow(/exactly one namespace/);
    await expect(command.run(['*'])).rejects.toThrow(/is not flushable/);
  });

  // Owner decision 6: every BullMQ / lock / rate-limit key family is protected, whatever the namespace.
  it.each([
    'bull:rab-email:1',
    'crewflow:production:bull:crewflow-scan-offers:repeat',
    'rab:worker:heartbeat',
    'rab:worker:lease:scan-offers',
    'crewflow:production:login-rate:email:digest',
    'crewflow:production:invite-rate:org1',
    'crewflow:production:expensive-rate:u1',
    'crewflow:production:password-reset-email:digest',
    'crewflow:production:mfa-challenge:hash',
    'crewflow:production:step-up:sid',
    'crewflow:production:ai:budget:org1',
    'crewflow:production:rt:user:u1',
    'crewflow:production:usersession:lock:abc',
    'crewflow:production:usersession:clock-rate:abc',
    'crewflow:production:authctx:scan-lease:abc',
  ])('isProtectedRedisKey(%p) is true, so no flush can delete it', (key) => {
    expect(isProtectedRedisKey(key)).toBe(true);
    for (const ns of ['usersession', 'authctx', 'metadata'] as const) {
      expect(isFlushableKey(key, cacheNamespacePrefix(ns, 'production'), bullmqKeyPrefixes('production', undefined))).toBe(false);
    }
  });

  it.each([
    `crewflow:production:usersession:${'a'.repeat(64)}`,
    // C1: the HMAC-named entry and its session / user / organisation index sets are real cache keys too.
    ...['tok', 'sid', 'user', 'org'].map((kind) => `crewflow:production:usersession:v1:${kind}:${'b'.repeat(64)}`),
    'crewflow:production:authctx:2b0c7d8e-1111-4222-8333-944445555666:abc123:none:1.2.3.4.5.6',
    'crewflow:production:metadata:v1:2b0c7d8e-1111-4222-8333-944445555666:ws:7.1700000000000',
  ])('a real cache key is not protected: %p', (key) => {
    expect(isProtectedRedisKey(key)).toBe(false);
  });

  it('the standalone script keeps its Phase B scope: only entitycache, refused before connecting', async () => {
    const env = { NODE_ENV: 'test', REDIS_URL: 'redis://127.0.0.1:1' };
    for (const ns of ['usersession', 'authctx', 'metadata']) {
      await expect(runCacheFlush(ns, env, jest.fn(), ['entitycache'])).rejects.toThrow(/not flushable here .*audited CLI/);
    }
  });
});

describe('cache:flush CLI audit (owner decision 6)', () => {
  const ORG = '2b0c7d8e-1111-4222-8333-944445555666';
  const ACTOR = '9b0c7d8e-1111-4222-8333-944445555666';
  const RESULT: CacheFlushResult = { namespace: 'usersession', env: 'test', scannedKeys: 12, deletedKeys: 12, skippedKeys: 0, bumpedEntities: 0 };
  const env = { NODE_ENV: 'test', REDIS_URL: 'redis://127.0.0.1:1' };

  function deps(overrides: Partial<CacheFlushRunDeps> = {}) {
    const calls: string[] = [];
    const audits: Array<{ actor: string; org: string; metadata: Record<string, unknown> }> = [];
    const d: CacheFlushRunDeps = {
      resolveActor: jest.fn(async () => {
        calls.push('resolveActor');
        return ACTOR;
      }),
      assertActorInOrganisation: jest.fn(async () => {
        calls.push('assertActorInOrganisation');
      }),
      flush: jest.fn(async () => {
        calls.push('flush');
        return RESULT;
      }),
      recordAudit: jest.fn(async (actor: string, org: string, metadata: Record<string, unknown>) => {
        calls.push('recordAudit');
        audits.push({ actor, org, metadata });
      }),
      log: jest.fn(),
      ...overrides,
    };
    return { d, calls, audits };
  }

  it('checks the actor, flushes, then writes ONE audit row with who, the namespace and the key counts', async () => {
    const { d, calls, audits } = deps();
    await expect(runAuditedCacheFlush('engine:auth-session', { actorEmail: 'admin@example.com', organisation: ORG, environment: 'test' }, env, d)).resolves.toEqual(RESULT);
    expect(calls).toEqual(['resolveActor', 'assertActorInOrganisation', 'flush', 'recordAudit']);
    expect(audits).toEqual([
      { actor: ACTOR, org: ORG, metadata: { namespace: 'usersession', env: 'test', via: 'cli', outcome: 'flushed', scannedKeys: 12, deletedKeys: 12, skippedKeys: 0, bumpedEntities: 0 } },
    ]);
    expect(JSON.stringify(audits)).not.toContain('redis://');
  });

  it.each([
    ['a crafted namespace', '*', { actorEmail: 'a@x.io', organisation: ORG, environment: 'test' }, /is not flushable/],
    ['no actor', 'usersession', { organisation: ORG, environment: 'test' }, /--actor-email/],
    ['no organisation', 'usersession', { actorEmail: 'a@x.io' }, /--organisation/],
    ['no --environment (owner decision R4)', 'usersession', { actorEmail: 'a@x.io', organisation: ORG }, /--environment <name>/],
    ['an --environment that is not NODE_ENV (R4)', 'usersession', { actorEmail: 'a@x.io', organisation: ORG, environment: 'production' }, /does not match this process's NODE_ENV/],
    ['an --environment differing only in case (R4)', 'usersession', { actorEmail: 'a@x.io', organisation: ORG, environment: 'Test' }, /does not match/],
  ])('refuses %s before anything is contacted', async (_label, ns, options, message) => {
    const { d, calls } = deps();
    await expect(runAuditedCacheFlush(ns, options, env, d)).rejects.toThrow(message);
    expect(calls).toEqual([]);
  });

  it('refuses an actor who is not an active platform admin, and an organisation that is not theirs, BEFORE the flush', async () => {
    const notAdmin = deps({ resolveActor: jest.fn(async () => null) });
    await expect(runAuditedCacheFlush('usersession', { actorEmail: 'a@x.io', organisation: ORG, environment: 'test' }, env, notAdmin.d)).rejects.toThrow(/not an active platform admin/);
    expect(notAdmin.d.flush).not.toHaveBeenCalled();
    expect(notAdmin.d.recordAudit).not.toHaveBeenCalled();

    const otherOrg = deps({ assertActorInOrganisation: jest.fn(async () => Promise.reject(new Error('other_organisation'))) });
    await expect(runAuditedCacheFlush('usersession', { actorEmail: 'a@x.io', organisation: ORG, environment: 'test' }, env, otherOrg.d)).rejects.toThrow(/not the actor's own organisation/);
    expect(otherOrg.d.flush).not.toHaveBeenCalled();
    expect(otherOrg.d.recordAudit).not.toHaveBeenCalled();
  });

  it('a failed flush is still recorded (outcome failed) and then reported', async () => {
    const { d, audits } = deps({ flush: jest.fn(async () => Promise.reject(new CacheFlushError('cache:flush could not complete against Redis; details not shown.'))) });
    await expect(runAuditedCacheFlush('authctx', { actorEmail: 'a@x.io', organisation: ORG, environment: 'test' }, env, d)).rejects.toThrow(/could not complete/);
    expect(audits).toEqual([{ actor: ACTOR, org: ORG, metadata: { namespace: 'authctx', env: 'test', via: 'cli', outcome: 'failed' } }]);
  });

  it('a run whose audit row cannot be written fails loudly (non-zero), naming what was flushed', async () => {
    const { d } = deps({ recordAudit: jest.fn(async () => Promise.reject(new Error('db down'))) });
    await expect(runAuditedCacheFlush('usersession', { actorEmail: 'a@x.io', organisation: ORG, environment: 'test' }, env, d)).rejects.toThrow(/audit row could not be written/);
  });

  it('every namespace of the allow-list goes through the same audited path', async () => {
    for (const ns of FLUSHABLE_CACHE_NAMESPACES) {
      const { d, audits } = deps();
      await runAuditedCacheFlush(ns, { actorEmail: 'a@x.io', organisation: ORG, environment: 'test' }, env, d);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.metadata.namespace).toBe(ns);
    }
  });
});

const REDIS_URL = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL;
const describeIfRedis = REDIS_URL ? describe : describe.skip;

describeIfRedis('cache:flush namespace delete (real Redis)', () => {
  jest.setTimeout(30_000);
  const env = `s6flush${randomBytes(4).toString('hex')}`;
  const otherEnv = `${env}other`;
  const p = (rest: string, e = env) => `crewflow:${e}:${rest}`;
  // Unique BullMQ-style keys for this run (the legacy `bull:` prefix is shared; the queue name carries the run id).
  const bullKeys = [`bull:${env}-email:1`, `bull:${env}-email:wait`, `bull:${env}-email:meta`];
  let redis: Redis;

  const survivors = (): Record<string, string> => ({
    [p('authctx:org1:sid:ws:1.2.3')]: 'ctx',
    [p('metadata:v1:org1:snapshot')]: 'meta',
    [p('entitycache:user:u1:epoch')]: '3',
    [p('login-rate:email:digest')]: '3',
    [p('mfa-challenge:tokenhash')]: 'challenge',
    [p('step-up:sidhash')]: 'stepup',
    [p('ai:budget:org1')]: '5000',
    [p('rt:user:u1')]: 'rt',
    [p('bull:crewflow-scan-offers:1')]: 'scan-job',
    [p('bull:crewflow-scan-offers:repeat')]: 'scheduler',
    [p('usersession:abc', otherEnv)]: 'other-env-session',
    [`rab:worker:${env}:heartbeat`]: '1',
    ...Object.fromEntries(bullKeys.map((k) => [k, 'job'])),
  });

  async function dropRunKeys(): Promise<void> {
    const patterns = [`crewflow:${env}:*`, `crewflow:${otherEnv}:*`, `bull:${env}-*`, `rab:worker:${env}:*`];
    for (const pattern of patterns) {
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
        cursor = next;
        if (keys.length) await redis.unlink(...keys);
      } while (cursor !== '0');
    }
  }

  beforeAll(async () => {
    redis = new Redis(REDIS_URL as string, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await redis.connect();
  });
  afterAll(async () => {
    await dropRunKeys();
    redis.disconnect();
  });
  beforeEach(dropRunKeys);

  it('deletes every key of the one namespace in batches and nothing else (BullMQ, other namespaces, other env)', async () => {
    const keep = survivors();
    for (const [k, v] of Object.entries(keep)) await redis.set(k, v, 'EX', 600);
    const doomed = Array.from({ length: 1_203 }, (_, i) => p(`usersession:${i.toString(16).padStart(64, '0')}`));
    for (let i = 0; i < doomed.length; i += 400) {
      const pipeline = redis.pipeline();
      for (const k of doomed.slice(i, i + 400)) pipeline.set(k, 'session', 'EX', 600);
      await pipeline.exec();
    }
    const unlink = jest.spyOn(redis, 'unlink');

    const result = await deleteCacheNamespace(redis, 'usersession', env, { scanCount: 200, batchSize: 100 });

    expect(result.deletedKeys).toBe(doomed.length);
    expect(result.skippedKeys).toBe(0);
    expect(await redis.exists(...doomed)).toBe(0);
    for (const call of unlink.mock.calls) expect(call.length).toBeLessThanOrEqual(100);
    unlink.mockRestore();
    for (const [k, v] of Object.entries(keep)) {
      expect(await redis.get(k)).toBe(v);
      expect(await redis.ttl(k)).toBeGreaterThan(0);
    }
  });

  it('no namespace flush touches a BullMQ, lock, lease or rate-limit key, even one planted under the namespace prefix', async () => {
    const keep = {
      ...survivors(),
      [p('invite-rate:org1')]: '2',
      [p('expensive-rate:u1')]: '2',
      [p('password-reset-email:digest')]: '1',
      [`rab:worker:${env}:lease:scan-offers`]: 'lease',
      [p('usersession:lock:planted')]: 'planted',
      [p('authctx:clock-rate:planted')]: 'planted',
      [p('metadata:v1:scan-lease:planted')]: 'planted',
    };
    for (const [k, v] of Object.entries(keep)) await redis.set(k, v, 'EX', 600);
    for (const ns of ['usersession', 'authctx', 'metadata'] as const) {
      await deleteCacheNamespace(redis, ns, env, { scanCount: 50, batchSize: 10 });
    }
    for (const [k, v] of Object.entries(keep)) {
      if (k.includes(':authctx:org1:') || k.includes(':metadata:v1:org1:')) continue; // ordinary cache keys: deleted
      expect(await redis.get(k)).toBe(v);
    }
  });

  it('runCacheFlush logs counts only (never a key or the URL) and leaves BullMQ keys intact', async () => {
    const keep = survivors();
    for (const [k, v] of Object.entries(keep)) await redis.set(k, v, 'EX', 600);
    await redis.set(p('authctx:org9:sid:ws:9'), 'ctx', 'EX', 600);
    const lines: string[] = [];

    await runCacheFlush('engine:auth-context', { NODE_ENV: env, REDIS_URL: REDIS_URL as string }, (l) => lines.push(l));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^\\[cache-flush\\] namespace=authctx env=${env}: 2 key\\(s\\) deleted from 2 scanned \\(0 left alone\\)$`));
    expect(lines[0]).not.toContain('redis://');
    expect(lines[0]).not.toContain('org9');
    expect(await redis.exists(p('authctx:org9:sid:ws:9'), p('authctx:org1:sid:ws:1.2.3'))).toBe(0);
    for (const k of [...bullKeys, p('bull:crewflow-scan-offers:1'), p('bull:crewflow-scan-offers:repeat'), p('usersession:abc', otherEnv)]) {
      expect(await redis.exists(k)).toBe(1);
    }
  });

  it('review-552-H153 L-3: cache:flush usersession keeps the generation counters with their values and TTLs', async () => {
    const counters = { [p('usersession:v2:sgen:aa')]: '3', [p('usersession:v2:ugen:bb')]: '7', [p('usersession:v2:ogen:cc')]: '1' };
    const entries = [p('usersession:v1:tok:dd'), p('usersession:v2:tok:ee'), p('usersession:v2:bsid:ff')];
    for (const [k, v] of Object.entries(counters)) await redis.set(k, v, 'EX', 600);
    for (const k of entries) await redis.set(k, 'entry', 'EX', 600);
    const lines: string[] = [];

    await runCacheFlush('usersession', { NODE_ENV: env, REDIS_URL: REDIS_URL as string }, (l) => lines.push(l));

    expect(await redis.exists(...entries)).toBe(0);
    for (const [k, v] of Object.entries(counters)) {
      expect(await redis.get(k)).toBe(v);
      expect(await redis.ttl(k)).toBeGreaterThan(0);
    }
    expect(lines[0]).toMatch(/3 key\(s\) deleted from 6 scanned \(3 left alone\)/);
  });
});
