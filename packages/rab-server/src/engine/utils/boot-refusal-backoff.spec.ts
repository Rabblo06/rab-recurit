import {
  BOOT_REFUSAL_CAP_SECONDS,
  BOOT_REFUSAL_COUNT_TTL_SECONDS,
  BOOT_REFUSAL_NO_COUNT_SECONDS,
  bootRefusalBaseSeconds,
  bootRefusalDelaySeconds,
  bootRefusalKey,
  BootRefusalRedisClient,
  clearBootRefusals,
  recordBootRefusal,
  waitAfterBootRefusal,
} from './boot-refusal-backoff';

/**
 * Perf step 7: the API's growing wait before a refused start exits (so a restart policy cannot restart it every few
 * seconds against the database). Pure ladder + a fake Redis; the real-PostgreSQL connection count is
 * boot-refusal-connections.integration.spec.ts.
 */
function fakeRedis(options: { failConnect?: boolean; hangConnect?: boolean; failIncr?: boolean } = {}) {
  const store = new Map<string, number>();
  const ttl = new Map<string, number>();
  const calls: string[] = [];
  const urls: string[] = [];
  let disconnects = 0;
  const factory = (url: string): BootRefusalRedisClient => {
    urls.push(url);
    return {
      connect: () => {
        calls.push('connect');
        if (options.hangConnect) return new Promise(() => undefined);
        return options.failConnect ? Promise.reject(new Error('ECONNREFUSED redis://user:secret@host')) : Promise.resolve();
      },
      incr: async (key) => {
        calls.push(`incr ${key}`);
        if (options.failIncr) throw new Error('READONLY');
        const n = (store.get(key) ?? 0) + 1;
        store.set(key, n);
        return n;
      },
      expire: async (key, seconds) => (calls.push(`expire ${key} ${seconds}`), ttl.set(key, seconds), 1),
      del: async (key) => (calls.push(`del ${key}`), store.delete(key) ? 1 : 0),
      disconnect: () => void disconnects++,
    };
  };
  return { factory, store, ttl, calls, urls, disconnects: () => disconnects };
}

const ENV = { NODE_ENV: 'production', REDIS_URL: 'redis://redis:6379' };

describe('perf step 7: boot refusal back-off', () => {
  it('ladder: 15, 30, 60, 120, 240, 480, 960, then the 30-minute cap', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 50, 1000].map((n) => bootRefusalDelaySeconds(n, 15))).toEqual([15, 30, 60, 120, 240, 480, 960, 1800, 1800, 1800, 1800]);
    expect(BOOT_REFUSAL_CAP_SECONDS).toBe(1800);
    expect(bootRefusalDelaySeconds(1, 0)).toBe(0); // 0 = no wait, as before
    expect(bootRefusalDelaySeconds(0, 15)).toBe(15);
    expect(bootRefusalDelaySeconds(Number.NaN, 15)).toBe(15);
    expect(bootRefusalDelaySeconds(3, 300)).toBe(1200);
    expect(bootRefusalDelaySeconds(5, 300)).toBe(1800);
  });

  it('base: CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS (unset 15; 0-300; anything else the default, never a throw)', () => {
    expect(bootRefusalBaseSeconds({})).toBe(15);
    expect(bootRefusalBaseSeconds({ CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: ' ' })).toBe(15);
    expect(bootRefusalBaseSeconds({ CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '0' })).toBe(0);
    expect(bootRefusalBaseSeconds({ CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '60' })).toBe(60);
    expect(bootRefusalBaseSeconds({ CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '300' })).toBe(300);
    for (const bad of ['301', '-1', '5s', '1e2', '1.5']) expect(bootRefusalBaseSeconds({ CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: bad })).toBe(15);
  });

  it('the count is per deployment (the scan prefix) and per process', () => {
    expect(bootRefusalKey({ NODE_ENV: 'production' }, 'api')).toBe('crewflow:production:bull:boot-refusal:api');
    expect(bootRefusalKey({ NODE_ENV: 'production', BULLMQ_PREFIX: 'crewflow:qa:bull' }, 'api')).toBe('crewflow:qa:bull:boot-refusal:api');
    expect(bootRefusalKey({}, 'api')).toBe('crewflow:development:bull:boot-refusal:api');
  });

  it('consecutive refusals grow (counted in Redis with a TTL); a successful start resets the ladder', async () => {
    const redis = fakeRedis();
    const delays: number[] = [];
    for (let i = 0; i < 9; i++) delays.push((await recordBootRefusal({ env: ENV, redisFactory: redis.factory })).delaySeconds);
    expect(delays).toEqual([15, 30, 60, 120, 240, 480, 960, 1800, 1800]);
    expect(redis.ttl.get('crewflow:production:bull:boot-refusal:api')).toBe(BOOT_REFUSAL_COUNT_TTL_SECONDS);
    expect(redis.disconnects()).toBe(9); // one short-lived client per refusal, always closed
    await clearBootRefusals({ env: ENV, redisFactory: redis.factory });
    expect(redis.store.size).toBe(0);
    expect(await recordBootRefusal({ env: ENV, redisFactory: redis.factory })).toEqual({ delaySeconds: 15, count: 1 });
  });

  it('fails toward waiting: Redis down, hung, read-only or unconfigured -> the fixed 5 minutes, never the short base', async () => {
    for (const options of [{ failConnect: true }, { hangConnect: true }, { failIncr: true }]) {
      const redis = fakeRedis(options);
      expect(await recordBootRefusal({ env: ENV, redisFactory: redis.factory, timeoutMs: 20 })).toEqual({ delaySeconds: BOOT_REFUSAL_NO_COUNT_SECONDS, count: null });
      expect(redis.disconnects()).toBe(1);
    }
    expect(BOOT_REFUSAL_NO_COUNT_SECONDS).toBe(300);
    const none = fakeRedis();
    expect(await recordBootRefusal({ env: { NODE_ENV: 'production' }, redisFactory: none.factory })).toEqual({ delaySeconds: 300, count: null });
    expect(none.urls).toEqual([]);
    // A larger base than 5 min is kept.
    expect((await recordBootRefusal({ env: { CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '300' }, redisFactory: none.factory })).delaySeconds).toBe(300);
  });

  it('base 0: no wait and no Redis at all (the old opt-out stays)', async () => {
    const redis = fakeRedis();
    const slept: number[] = [];
    expect(await waitAfterBootRefusal({ env: { ...ENV, CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '0' }, redisFactory: redis.factory, sleep: async (ms) => void slept.push(ms), log: () => undefined })).toBe(0);
    expect(redis.calls).toEqual([]);
    expect(slept).toEqual([]);
  });

  it('waitAfterBootRefusal sleeps the delay and logs only the delay and the count (never a URL, a key or an error text)', async () => {
    const redis = fakeRedis({ failConnect: true });
    const lines: string[] = [];
    const slept: number[] = [];
    const env = { ...ENV, REDIS_URL: 'redis://user:secret-pw@redis:6379' };
    await waitAfterBootRefusal({ env, redisFactory: redis.factory, sleep: async (ms) => void slept.push(ms), log: (l) => lines.push(l), timeoutMs: 20 });
    expect(slept).toEqual([300_000]);
    const ok = fakeRedis();
    await waitAfterBootRefusal({ env, redisFactory: ok.factory, sleep: async (ms) => void slept.push(ms), log: (l) => lines.push(l), label: 'api-prestart' });
    expect(slept).toEqual([300_000, 15_000]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^api-prestart: start refused \(1 in a row\); waiting 15s before exiting/);
    for (const line of lines) expect(line).not.toMatch(/secret|redis:\/\/|ECONNREFUSED|boot-refusal:/);
  });

  it('clearBootRefusals never throws (Redis down, or no REDIS_URL)', async () => {
    await expect(clearBootRefusals({ env: ENV, redisFactory: fakeRedis({ failConnect: true }).factory, timeoutMs: 20 })).resolves.toBeUndefined();
    await expect(clearBootRefusals({ env: ENV, redisFactory: fakeRedis({ hangConnect: true }).factory, timeoutMs: 20 })).resolves.toBeUndefined();
    await expect(clearBootRefusals({ env: {} })).resolves.toBeUndefined();
  });
});
