import { EventEmitter } from 'node:events';

// Spec only (specs are outside the census): the operator's usersession flush, to pin the reconnect clear to it key for key.
import { CacheFlushError, deleteCacheNamespace } from '../../../database/typeorm/scripts/migrate/entity-cache-flush';
import {
  attachSessionCacheReconnectClear,
  clearSessionCacheKeys,
  isSessionGenerationKey,
  resetSessionCacheGateForTests,
  sessionCacheClearRefused,
  sessionCacheEpoch,
  sessionCacheGateOpen,
  sessionCacheGateState,
  type ReconnectClearClient,
} from './session-cache-reconnect-clear';

/**
 * Owner H153 (28 Dec 09:00): "when Redis reconnects, clear only the session-cache keys … before using the cache again. Read
 * from Postgres until that finishes." Unit level: a fake client that emits the ioredis connection events. The real scoped
 * SCAN + UNLINK on the restricted Redis user is session-cache-reconnect-clear.integration.spec.ts.
 */
class FakeClient extends EventEmitter implements ReconnectClearClient {
  status = 'connecting'; // a freshly constructed ioredis client (the AuthCacheRedisClientProvider's, at module init)
  scan = jest.fn(async () => ['0', []] as [string, string[]]);
  unlink = jest.fn(async () => 0);
  lose(): void {
    this.status = 'reconnecting';
    this.emit('close');
    this.emit('reconnecting');
  }
  back(): void {
    this.status = 'ready';
    this.emit('ready');
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setImmediate(r));
const RESULT = { scannedKeys: 3, deletedKeys: 2, skippedKeys: 1 };

describe('session-cache reconnect clear (owner H153)', () => {
  const logger = { log: jest.fn(), warn: jest.fn() };
  afterEach(() => {
    resetSessionCacheGateForTests();
    jest.useRealTimers();
    logger.log.mockReset();
    logger.warn.mockReset();
  });

  it('not attached (both session caches off): always open, no Redis command', () => {
    expect(sessionCacheGateOpen()).toBe(true);
    expect(sessionCacheGateState().attached).toBe(false);
  });

  it('L-1: closed from process start; the FIRST connection is cleared too, and only then is the cache used', async () => {
    const client = new FakeClient();
    const pending = deferred<typeof RESULT>();
    const clear = jest.fn(() => pending.promise);
    attachSessionCacheReconnectClear(client, { envName: 'test', logger, clear });
    expect(sessionCacheGateOpen()).toBe(false); // a restart within 60 s of a failed delete must not serve the old entry
    expect(clear).not.toHaveBeenCalled(); // not connected yet
    client.back(); // the first 'ready'
    expect(clear).toHaveBeenCalledTimes(1);
    expect(sessionCacheGateOpen()).toBe(false); // PostgreSQL until the clear finished
    client.emit('ready'); // a duplicate 'ready' while clearing starts no second clear
    expect(clear).toHaveBeenCalledTimes(1);
    pending.resolve(RESULT);
    await flush();
    expect(sessionCacheGateOpen()).toBe(true);
    const before = sessionCacheEpoch();
    client.lose();
    expect(sessionCacheGateOpen()).toBe(false);
    expect(sessionCacheEpoch()).not.toBe(before);
  });

  it('L-1: attached to a client that is already connected: closed, and the clear starts at once', async () => {
    const client = new FakeClient();
    client.status = 'ready';
    const clear = jest.fn(async () => RESULT);
    attachSessionCacheReconnectClear(client, { envName: 'test', logger, clear });
    expect(sessionCacheGateOpen()).toBe(false);
    expect(clear).toHaveBeenCalledTimes(1);
    await flush();
    expect(sessionCacheGateOpen()).toBe(true);
  });

  it('reconnect: stays closed while the clear runs (requests read PostgreSQL), opens only once it finished', async () => {
    const client = new FakeClient();
    const pending = deferred<typeof RESULT>();
    const clear = jest.fn(() => pending.promise);
    attachSessionCacheReconnectClear(client, { envName: 'test', logger, clear });
    client.lose();
    client.back();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(sessionCacheGateState().state).toBe('clearing');
    expect(sessionCacheGateOpen()).toBe(false);
    pending.resolve(RESULT);
    await flush();
    expect(sessionCacheGateOpen()).toBe(true);
    expect(sessionCacheGateState().lastClear).toMatchObject({ ok: true, deletedKeys: 2 });
    expect(logger.log.mock.calls[0]![0]).toContain('2 key(s) removed of 3 scanned, 1 left alone');
  });

  it('a failed clear keeps the cache off (fail closed), logs no Redis message, and is retried while connected', async () => {
    jest.useFakeTimers();
    const client = new FakeClient();
    const clear = jest
      .fn<Promise<typeof RESULT>, [ReconnectClearClient]>()
      .mockRejectedValueOnce(new Error('NOPERM crewflow:test:usersession:v1:tok:secret'))
      .mockResolvedValueOnce(RESULT);
    attachSessionCacheReconnectClear(client, { envName: 'test', logger, clear, retryMs: 1_000 });
    client.lose();
    client.back();
    await jest.advanceTimersByTimeAsync(0);
    expect(sessionCacheGateOpen()).toBe(false);
    expect(sessionCacheGateState().lastClear).toMatchObject({ ok: false });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toContain('reconnect_clear_failed');
    expect(logger.warn.mock.calls[0]![0]).not.toContain('usersession');
    expect(logger.warn.mock.calls[0]![0]).not.toContain('NOPERM');
    await jest.advanceTimersByTimeAsync(1_000);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(sessionCacheGateOpen()).toBe(true);
  });

  it('no retry while disconnected; the next ready starts a fresh clear', async () => {
    jest.useFakeTimers();
    const client = new FakeClient();
    const clear = jest.fn<Promise<typeof RESULT>, [ReconnectClearClient]>().mockRejectedValueOnce(new Error('x')).mockResolvedValue(RESULT);
    attachSessionCacheReconnectClear(client, { envName: 'test', logger, clear, retryMs: 1_000 });
    client.lose();
    client.back();
    await jest.advanceTimersByTimeAsync(0);
    client.lose();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(clear).toHaveBeenCalledTimes(1);
    client.back();
    await jest.advanceTimersByTimeAsync(0);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(sessionCacheGateOpen()).toBe(true);
  });

  it('a clear overtaken by a newer disconnect never opens the gate', async () => {
    const client = new FakeClient();
    const first = deferred<typeof RESULT>();
    const clear = jest.fn<Promise<typeof RESULT>, [ReconnectClearClient]>().mockReturnValueOnce(first.promise);
    attachSessionCacheReconnectClear(client, { envName: 'test', logger, clear });
    client.lose();
    client.back();
    client.lose(); // lost again while the first clear is still running
    first.resolve(RESULT);
    await flush();
    expect(sessionCacheGateOpen()).toBe(false);
    expect(logger.log).not.toHaveBeenCalled();
  });

  it('attached while the connection is already lost (a start while Redis is down): closed until a clear', async () => {
    const client = new FakeClient();
    client.status = 'reconnecting';
    const clear = jest.fn(async () => RESULT);
    attachSessionCacheReconnectClear(client, { envName: 'test', logger, clear });
    expect(sessionCacheGateOpen()).toBe(false);
    client.back();
    await flush();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(sessionCacheGateOpen()).toBe(true);
  });

  it('detach removes every listener and reopens (nothing attached = today\'s behaviour)', async () => {
    const client = new FakeClient();
    const detach = attachSessionCacheReconnectClear(client, { envName: 'test', logger, clear: async () => RESULT });
    client.lose();
    expect(sessionCacheGateOpen()).toBe(false);
    detach();
    expect(sessionCacheGateOpen()).toBe(true);
    for (const event of ['close', 'reconnecting', 'end', 'ready']) expect(client.listenerCount(event)).toBe(0);
  });

  it('the default clear is the scoped usersession SCAN (never FLUSHDB/FLUSHALL, never a wider pattern) and keeps the generation counters', async () => {
    const client = new FakeClient();
    client.scan.mockResolvedValueOnce([
      '0',
      [
        'crewflow:test:usersession:v1:tok:aaa',
        'crewflow:test:usersession:v2:tok:bbb',
        'crewflow:test:usersession:v2:bsid:ccc',
        'crewflow:test:usersession:v2:sgen:ddd',
        'crewflow:test:usersession:v2:ugen:eee',
        'crewflow:test:usersession:v2:ogen:fff',
      ],
    ]);
    client.unlink.mockResolvedValueOnce(3);
    attachSessionCacheReconnectClear(client, { envName: 'test', logger, bullmqPrefix: 'bull' });
    client.lose();
    client.back();
    await flush();
    expect(client.scan).toHaveBeenCalledWith('0', 'MATCH', 'crewflow:test:usersession:*', 'COUNT', 500);
    expect(client.unlink).toHaveBeenCalledWith('crewflow:test:usersession:v1:tok:aaa', 'crewflow:test:usersession:v2:tok:bbb', 'crewflow:test:usersession:v2:bsid:ccc');
    expect(sessionCacheGateOpen()).toBe(true);
    expect(isSessionGenerationKey('crewflow:test:usersession:v2:tok:x')).toBe(false);
    expect(isSessionGenerationKey('crewflow:test:usersession:v2:ugen:x')).toBe(true);
  });

  it('review I-4: an overlapping BULLMQ_PREFIX is warned about once at boot (the cache stays off); the line holds no key or prefix', async () => {
    const client = new FakeClient();
    attachSessionCacheReconnectClear(client, { envName: 'test', logger, bullmqPrefix: 'crewflow:test:usersession' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const line = String(logger.warn.mock.calls[0]![0]);
    expect(line).toContain('bullmq_prefix_overlaps_session_cache');
    expect(line).not.toMatch(/crewflow:|redis:\/\//);
    client.back();
    await flush();
    expect(sessionCacheGateOpen()).toBe(false); // every clear refuses: fail closed
    expect(client.scan).not.toHaveBeenCalled();

    resetSessionCacheGateForTests();
    logger.warn.mockReset();
    attachSessionCacheReconnectClear(new FakeClient(), { envName: 'test', logger, bullmqPrefix: 'crewflow:test:bull' });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(sessionCacheClearRefused('test', undefined)).toBe(false);
    expect(sessionCacheClearRefused('test', 'crewflow:test')).toBe(true);
    expect(sessionCacheClearRefused('Bad Env!', undefined)).toBe(true);
  });
  it('V1f-46 D: clearSessionCacheKeys deletes exactly what the operator usersession flush deletes, and refuses the same overlaps', async () => {
    const keys = [
      'crewflow:test:usersession:v1:tok:aaa',
      'crewflow:test:usersession:v1:sid:bbb',
      'crewflow:test:usersession:v2:tok:ccc',
      'crewflow:test:usersession:v2:bsid:ddd',
      'crewflow:test:usersession:v2:sgen:eee',
      'crewflow:test:usersession:v2:ugen:fff',
      'crewflow:test:usersession:v2:ogen:ggg',
      'crewflow:test:usersession:lock:hhh',
      'crewflow:test:usersession:login-rate:iii',
      'crewflow:test:usersession:x-limiter:jjj',
      'crewflow:test:usersessionx:v1:tok:kkk',
      'crewflow:test:authctx:v1:lll',
      'crewflow:prod:usersession:v1:tok:mmm',
      'bull:crewflow:test:usersession:nnn',
      'rab:usersession:ooo',
    ];
    const fake = () => ({
      scan: jest.fn(async () => ['0', keys] as [string, string[]]),
      unlink: jest.fn(async (...doomed: string[]) => doomed.length),
    });
    for (const options of [{}, { bullmqPrefix: 'bull' }, { bullmqPrefix: 'crewflow:test:bull' }, { batchSize: 2, scanCount: 50 }]) {
      const ours = fake();
      const operator = fake();
      const a = await clearSessionCacheKeys(ours, 'test', options);
      const b = await deleteCacheNamespace(operator as never, 'usersession', 'test', options);
      expect(a).toEqual(b);
      expect(ours.scan.mock.calls).toEqual(operator.scan.mock.calls);
      expect(ours.unlink.mock.calls).toEqual(operator.unlink.mock.calls);
    }
    expect((await clearSessionCacheKeys(fake(), 'test')).deletedKeys).toBe(4); // v1 tok/sid, v2 tok/bsid only
    for (const bullmqPrefix of ['crewflow:test:usersession', 'crewflow:test', 'crewflow:test:usersession:v1']) {
      const ours = fake();
      await expect(clearSessionCacheKeys(ours, 'test', { bullmqPrefix })).rejects.toBeInstanceOf(CacheFlushError);
      await expect(deleteCacheNamespace(fake() as never, 'usersession', 'test', { bullmqPrefix })).rejects.toBeInstanceOf(CacheFlushError);
      expect(ours.scan).not.toHaveBeenCalled();
      expect(ours.unlink).not.toHaveBeenCalled();
    }
    await expect(clearSessionCacheKeys(fake(), 'Bad Env!')).rejects.toBeInstanceOf(CacheFlushError);
    await expect(clearSessionCacheKeys(fake(), '*')).rejects.toBeInstanceOf(CacheFlushError);
  });
});

