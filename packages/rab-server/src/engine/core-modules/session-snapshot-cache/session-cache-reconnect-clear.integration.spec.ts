/**
 * Owner H153 (28 Dec 09:00), on the real Redis (CI's service Redis; in ci-worker's restricted-redis-acl job as the
 * RESTRICTED `crewflow` ACL user, which has SCAN and UNLINK but no FLUSHDB / FLUSHALL / KEYS): after a lost connection the
 * session-cache gate stays closed until the reconnect clear has removed the session-cache keys, and that clear leaves every
 * queue, lock and rate-limit key (and every other namespace and environment) alone.
 *
 * Runs under a unique per-run environment name, so it only ever reads or changes keys it wrote itself; never a broad pattern.
 */
import { randomBytes } from 'node:crypto';

import Redis from 'ioredis';

import {
  attachSessionCacheReconnectClear,
  resetSessionCacheGateForTests,
  sessionCacheGateOpen,
  sessionCacheGateState,
  type ReconnectClearClient,
} from './session-cache-reconnect-clear';

const REDIS_URL = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL;
const describeIfRedis = REDIS_URL ? describe : describe.skip;

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the reconnect clear');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describeIfRedis('session-cache reconnect clear (owner H153, real Redis)', () => {
  jest.setTimeout(30_000);
  const env = `h153${randomBytes(4).toString('hex')}`;
  const otherEnv = `${env}other`;
  const p = (rest: string, e = env) => `crewflow:${e}:${rest}`;
  const logger = { log: jest.fn(), warn: jest.fn() };
  let admin: Redis;
  let client: Redis;

  const sessionKeys = [
    p('usersession:v1:tok:aaaa'),
    p('usersession:v1:idx:session:bbbb'),
    p('usersession:v2:tok:cccc'),
    p('usersession:v2:bsid:dddd'),
  ];
  const survivors = (): Record<string, string> => ({
    // the F-1 generation counters stay (a counter must never go backwards)
    [p('usersession:v2:sgen:eeee')]: '4',
    [p('usersession:v2:ugen:ffff')]: '2',
    // queues, locks, leases and rate limits, inside and outside the session prefix
    [`bull:${env}-email:1`]: 'job',
    [`bull:${env}-email:meta`]: 'meta',
    [p('bull:crewflow-scan-offers:1')]: 'scan-job',
    [p('lock:clock-in:shift1')]: 'lock',
    [p('usersession:lock:planted')]: 'planted',
    [p('usersession:login-rate:planted')]: 'planted',
    [`rab:worker:${env}:lease:scan-offers`]: 'lease',
    [p('login-rate:email:digest')]: '3',
    [p('throttler:ip:digest')]: '7',
    [p('step-up:sidhash')]: 'stepup',
    [p('mfa-challenge:tokenhash')]: 'challenge',
    // other namespaces and the other environment
    [p('authctx:org1:sid:ws:1')]: 'ctx',
    [p('usersessions:x')]: 'not-the-namespace',
    [p('usersession:v1:tok:aaaa', otherEnv)]: 'other-env-session',
  });

  async function dropRunKeys(): Promise<void> {
    for (const pattern of [`crewflow:${env}:*`, `crewflow:${otherEnv}:*`, `bull:${env}-*`, `rab:worker:${env}:*`]) {
      let cursor = '0';
      do {
        const [next, keys] = await admin.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
        cursor = next;
        if (keys.length) await admin.unlink(...keys);
      } while (cursor !== '0');
    }
  }

  beforeAll(async () => {
    admin = new Redis(REDIS_URL as string, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await admin.connect();
  });
  afterAll(async () => {
    await dropRunKeys();
    admin.disconnect();
  });
  beforeEach(async () => {
    await dropRunKeys();
    client = new Redis(REDIS_URL as string, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => 50 });
    await client.connect();
  });
  afterEach(() => {
    resetSessionCacheGateForTests();
    client.disconnect();
  });

  it('a reconnect removes only the session-cache entries; queue, lock and rate-limit keys survive; the gate opens after', async () => {
    attachSessionCacheReconnectClear(client as unknown as ReconnectClearClient, { envName: env, logger });
    await waitFor(() => sessionCacheGateOpen()); // L-1: the first connection's own clear (nothing planted yet)
    const keep = survivors();
    for (const [k, v] of Object.entries(keep)) await admin.set(k, v, 'EX', 600);
    for (const k of sessionKeys) await admin.set(k, 'session', 'EX', 600);

    // The first connection's clear (above) already set lastClear: wait for the RECONNECT's own clear, a newer record.
    const firstClear = sessionCacheGateState().lastClear;
    expect(firstClear).toMatchObject({ ok: true, deletedKeys: 0 });
    const closedSeen = new Promise<boolean>((resolve) => client.once('close', () => resolve(sessionCacheGateOpen())));
    client.disconnect(true); // a lost connection, then ioredis reconnects
    expect(await closedSeen).toBe(false); // closed from the moment the connection was lost
    await waitFor(() => sessionCacheGateState().lastClear !== firstClear);

    expect(sessionCacheGateState().lastClear).toMatchObject({ ok: true, deletedKeys: sessionKeys.length });
    expect(sessionCacheGateOpen()).toBe(true);
    expect(await admin.exists(...sessionKeys)).toBe(0);
    for (const [k, v] of Object.entries(keep)) {
      expect(await admin.get(k)).toBe(v);
      expect(await admin.ttl(k)).toBeGreaterThan(0);
    }
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('a clear that cannot run (BULLMQ_PREFIX overlapping the namespace) keeps the cache off and deletes nothing', async () => {
    const keep = survivors();
    for (const [k, v] of Object.entries(keep)) await admin.set(k, v, 'EX', 600);
    for (const k of sessionKeys) await admin.set(k, 'session', 'EX', 600);
    attachSessionCacheReconnectClear(client as unknown as ReconnectClearClient, { envName: env, logger, bullmqPrefix: `crewflow:${env}:usersession`, retryMs: 60_000 });
    await waitFor(() => sessionCacheGateState().lastClear !== null); // the first connection's clear refuses at once

    expect(sessionCacheGateState().lastClear).toMatchObject({ ok: false });
    expect(sessionCacheGateOpen()).toBe(false);
    expect(await admin.exists(...sessionKeys)).toBe(sessionKeys.length);
    for (const [k, v] of Object.entries(keep)) expect(await admin.get(k)).toBe(v);
    const warned = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warned.some((l) => l.includes('bullmq_prefix_overlaps_session_cache'))).toBe(true); // review I-4: said at attach
    expect(warned.some((l) => l.includes('reconnect_clear_failed'))).toBe(true);
    for (const l of warned) expect(l).not.toContain(`crewflow:${env}`);
  });

  it('L-1: a process start (a fresh client) clears what a previous instance left, before the cache is used', async () => {
    const keep = survivors();
    for (const [k, v] of Object.entries(keep)) await admin.set(k, v, 'EX', 600);
    for (const k of sessionKeys) await admin.set(k, 'left-by-the-previous-instance', 'EX', 600);
    const fresh = new Redis(REDIS_URL as string, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => 50 });
    try {
      attachSessionCacheReconnectClear(fresh as unknown as ReconnectClearClient, { envName: env, logger });
      expect(sessionCacheGateOpen()).toBe(false); // closed before the first connection exists
      await fresh.connect();
      await waitFor(() => sessionCacheGateOpen());
      expect(sessionCacheGateState().lastClear).toMatchObject({ ok: true, deletedKeys: sessionKeys.length });
      expect(await admin.exists(...sessionKeys)).toBe(0);
      for (const [k, v] of Object.entries(keep)) expect(await admin.get(k)).toBe(v); // counters, queues, locks, limits stay
    } finally {
      resetSessionCacheGateForTests();
      fresh.disconnect();
    }
  });
});
