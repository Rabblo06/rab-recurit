import { AddressInfo, connect, createServer } from 'node:net';
import * as http from 'node:http';
import { request } from 'node:http';

import {
  BOOT_REFUSAL_ALERT_AFTER,
  BOOT_REFUSAL_CAP_SECONDS,
  BOOT_REFUSAL_COUNT_TTL_SECONDS,
  BOOT_REFUSAL_NO_COUNT_SECONDS,
  bootRefusalBaseSeconds,
  bootRefusalDelaySeconds,
  bootRefusalHealthBody,
  bootRefusalHealthPort,
  bootRefusalKey,
  BootRefusalRedisClient,
  clearBootRefusals,
  defaultHealthResponder,
  recordBootRefusal,
  startBootRefusalHealthResponder,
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

describe('owner item 8b: alert after more than 3 back-offs (log line + /healthz detail), reset by a successful start', () => {

  async function refusals(n: number, redis = fakeRedis(), env: Record<string, string> = ENV) {
    const lines: string[] = [];
    const started: Array<{ port: number; body: Record<string, unknown>; retryInSeconds: number }> = [];
    const events: string[] = [];
    const healthResponder = async (port: number, body: Record<string, unknown>, retryInSeconds: number) => {
      started.push({ port, body, retryInSeconds });
      events.push(`start ${port}`);
      return { close: async () => void events.push('close') };
    };
    for (let i = 0; i < n; i++) {
      lines.length = 0;
      await waitAfterBootRefusal({ env, redisFactory: redis.factory, sleep: async (ms) => void events.push(`sleep ${ms}`), log: (l) => lines.push(l), healthResponder });
    }
    return { lines, started, events, redis };
  }

  it('refusals 1-3: the wait line only, no alert and no responder', async () => {
    expect(BOOT_REFUSAL_ALERT_AFTER).toBe(3);
    const r = await refusals(3);
    expect(r.lines).toEqual([expect.stringMatching(/^rab-server: start refused \(3 in a row\); waiting 60s/)]);
    expect(r.started).toEqual([]);
  });

  it('refusal 4 (more than 3): one ALERT line and a 503 /healthz responder for exactly the wait, then closed', async () => {
    const r = await refusals(4);
    expect(r.lines).toHaveLength(2);
    expect(r.lines[0]).toMatch(/^rab-server: start refused \(4 in a row\); waiting 120s/);
    expect(r.lines[1]).toMatch(/^rab-server: ALERT start refused 4 times in a row \(more than 3\): the API is not running\. GET \/healthz answers 503/);
    expect(r.started).toEqual([{ port: 3000, body: bootRefusalHealthBody(4, 120), retryInSeconds: 120 }]);
    // Responder up before the sleep, closed after it (never left listening when the process exits).
    expect(r.events.slice(-3)).toEqual(['start 3000', 'sleep 120000', 'close']);
  });

  it('a successful start resets it: the next refusal is 1 in a row again, no alert', async () => {
    const r = await refusals(5);
    expect(r.started).toHaveLength(2); // refusals 4 and 5
    await clearBootRefusals({ env: ENV, redisFactory: r.redis.factory });
    const after = await refusals(1, r.redis);
    expect(after.lines).toEqual([expect.stringMatching(/start refused \(1 in a row\); waiting 15s/)]);
    expect(after.started).toEqual([]);
  });

  it('Redis cannot count: no count, so no alert (the fixed 5-minute wait still applies)', async () => {
    const r = await refusals(5, fakeRedis({ failConnect: true }));
    expect(r.lines).toHaveLength(1);
    expect(r.started).toEqual([]);
  });

  it('PORT decides where the responder listens; an unusable PORT = the alert line without a responder', async () => {
    expect(bootRefusalHealthPort({})).toBe(3000);
    expect(bootRefusalHealthPort({ PORT: ' 8080 ' })).toBe(8080);
    for (const bad of ['0', '65536', 'http', '80a', '-1']) expect(bootRefusalHealthPort({ PORT: bad })).toBeNull();
    const r = await refusals(4, fakeRedis(), { ...ENV, PORT: 'nope' });
    expect(r.lines[1]).toMatch(/ALERT start refused 4 times in a row.*Fix the reason logged above\.$/);
    expect(r.lines[1]).not.toMatch(/healthz/);
    expect(r.started).toEqual([]);
  });

  it('the body is counts and seconds only (never the reason, a URL or an environment value)', () => {
    const body = bootRefusalHealthBody(6, 480);
    expect(body).toEqual({
      status: 'error',
      info: {},
      error: { startup: { status: 'down', reason: 'start-refused-repeatedly', consecutiveRefusals: 6, retryInSeconds: 480 } },
      details: { startup: { status: 'down', reason: 'start-refused-repeatedly', consecutiveRefusals: 6, retryInSeconds: 480 } },
    });
  });

  async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  function call(port: number, method: string, path: string): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('the real responder: EVERY request -> 503 + Retry-After (never 2xx, never 4xx); only GET /healthz and /readyz carry the body', async () => {
    const port = await freePort();
    const body = bootRefusalHealthBody(4, 120);
    const responder = await defaultHealthResponder(port, body, 120);
    try {
      const healthz = await call(port, 'GET', '/healthz?probe=1');
      expect(healthz.status).toBe(503);
      expect(JSON.parse(healthz.body)).toEqual(body);
      expect(healthz.headers['cache-control']).toBe('no-store');
      expect(healthz.headers['retry-after']).toBe('120');
      expect(JSON.parse((await call(port, 'GET', '/readyz')).body)).toEqual(body);
      const head = await call(port, 'HEAD', '/healthz');
      expect([head.status, head.body, head.headers['retry-after']]).toEqual([503, '', '120']);
      // Security review M1: every other route is "down, retry" (503), never a 404 the clients read as "not yours / gone".
      for (const [method, path] of [['POST', '/healthz'], ['GET', '/'], ['GET', '/rest/v1/auth/me'], ['DELETE', '/rest/v1/offers/x'], ['GET', '/healthz/../x']]) {
        const other = await call(port, method, path);
        expect([other.status, other.body, other.headers['retry-after']]).toEqual([503, '', '120']);
      }
    } finally {
      await responder.close();
    }
    await expect(call(port, 'GET', '/healthz')).rejects.toThrow(); // closed: nothing listens any more
  });

  it('review L1: a silent, a partial-header and a trickling (slow-loris) socket are all closed within ~6 s; errors after the listen never escape', async () => {
    const port = await freePort();
    const responder = await defaultHealthResponder(port, bootRefusalHealthBody(4, 120), 120);
    try {
      // `trickle` (slow-loris): one byte every 500 ms, nine of them (the last at ~4.5 s), then nothing. The socket timeout
      // (5 s idle) cannot fire before ~9.5 s, so only the headers timeout (5 s from the connection, checked every second)
      // can close it, at ~5-6 s:
      // always node:http's 408 path below. The drip stops before that close, so no byte is in flight when it happens (a
      // byte arriving after the server's last read would turn the close into a reset, which may discard the unread 408).
      const closedWithin = (payload: string | null, trickle = false) =>
        new Promise<{ ms: number; received: string }>((resolve, reject) => {
          const started = Date.now();
          let received = '';
          let next = 0;
          let drip: NodeJS.Timeout | undefined;
          const socket = connect(port, '127.0.0.1', () => {
            if (payload === null) return;
            if (!trickle) {
              socket.write(payload);
              return;
            }
            drip = setInterval(() => {
              if (next < 9 && !socket.destroyed) socket.write(payload[next++]);
              else clearInterval(drip);
            }, 500);
          });
          // BUG-012: the client MUST read. Two server mechanisms race to close an idle or partial socket at ~5 s: the socket
          // timeout (a bare destroy, so a FIN only) and node:http's headers timeout (an `HTTP/1.1 408` response, then the
          // close). A client that never reads keeps the 408 unread in its buffer, so it never sees the FIN ('end'), never
          // ends its own side and never emits 'close', although the server closed the connection at ~5 s: a "socket still
          // open after 9 s" that measured the test client, not the responder.
          socket.on('data', (chunk: Buffer) => (received += chunk.toString('latin1')));
          socket.on('error', () => undefined);
          socket.on('close', () => {
            clearInterval(drip);
            resolve({ ms: Date.now() - started, received });
          });
          setTimeout(() => {
            clearInterval(drip);
            socket.destroy();
            reject(new Error('socket still open after 9 s'));
          }, 9_000).unref();
        });
      const [silent, partial, trickling] = await Promise.all([
        closedWithin(null),
        closedWithin('GET /healthz HTTP/1.1\r\nHost: x\r\n'),
        closedWithin('GET /healthz HTTP/1.1\r\nHost: x\r\n', true),
      ]);
      expect(silent.ms).toBeLessThan(7_000);
      expect(partial.ms).toBeLessThan(7_000);
      expect(trickling.ms).toBeLessThan(7_000);
      // Whichever mechanism closed it: nothing at all, or node:http's 408. Never the 503 (no request was ever complete).
      expect(silent.received).toMatch(/^(|HTTP\/1\.1 408 [^\r\n]*\r\n[\s\S]*)$/);
      expect(partial.received).toMatch(/^(|HTTP\/1\.1 408 [^\r\n]*\r\n[\s\S]*)$/);
      // The trickling socket: the headers timeout alone, so always the 408 (the branch that flaked as BUG-012; with the
      // old non-reading client this socket is "still open after 9 s" every time).
      expect(trickling.received).toMatch(/^HTTP\/1\.1 408 /);
    } finally {
      await responder.close();
    }
  }, 15_000);

  it('review L1: server errors after the listen are swallowed (twice), so they can never end the wait early', async () => {
    let captured: http.Server | undefined;
    const factory = ((...args: unknown[]) => {
      captured = (http.createServer as (...a: unknown[]) => http.Server)(...args);
      return captured;
    }) as typeof http.createServer;
    const responder = await startBootRefusalHealthResponder(await freePort(), bootRefusalHealthBody(4, 120), 120, factory);
    expect(captured).toBeDefined();
    expect(() => {
      captured!.emit('error', new Error('EMFILE'));
      captured!.emit('error', new Error('EMFILE again'));
    }).not.toThrow();
    await expect(responder.close()).resolves.toBeUndefined();
  });

  it('a port already in use: no responder, never a throw (the wait goes on)', async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, resolve));
    const { port } = holder.address() as AddressInfo;
    try {
      const responder = await defaultHealthResponder(port, bootRefusalHealthBody(4, 120), 120);
      await expect(responder.close()).resolves.toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });
});
