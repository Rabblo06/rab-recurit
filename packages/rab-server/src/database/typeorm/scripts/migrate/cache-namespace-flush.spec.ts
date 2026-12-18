/**
 * Step 6 (Redis set up properly), item 5: `cache:flush <namespace>` deletes ONE allow-listed cache namespace by SCAN + UNLINK,
 * in batches, and can never reach BullMQ or any other key, whatever the argument. Pure parts always run; the real-Redis
 * part runs when TEST_REDIS_URL / REDIS_URL is set (CI's service Redis), under a unique per-run environment name so it only
 * ever reads or changes keys it wrote itself.
 */
import { randomBytes } from 'node:crypto';

import Redis from 'ioredis';

import { CacheFlushCommand } from '../../../../command/cache-flush.command';
import { runCacheFlush } from '../cache-flush';
import {
  assertFlushableNamespace,
  bullmqKeyPrefixes,
  CacheFlushError,
  cacheNamespacePrefix,
  deleteCacheNamespace,
  isFlushableKey,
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
    const command = new CacheFlushCommand();
    await expect(command.run([])).rejects.toThrow(/exactly one namespace/);
    await expect(command.run(['usersession', 'authctx'])).rejects.toThrow(/exactly one namespace/);
    await expect(command.run(['*'])).rejects.toThrow(/is not flushable/);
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
});
