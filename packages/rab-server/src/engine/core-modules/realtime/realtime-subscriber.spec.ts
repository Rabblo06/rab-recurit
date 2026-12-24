import { EventEmitter } from 'node:events';
import type Redis from 'ioredis';

import {
  REALTIME_LIVENESS_PROBE_INTERVAL_MS,
  REALTIME_LIVENESS_PROBE_TIMEOUT_MS,
  RealtimeLinkDownError,
  RealtimeLinkLossReason,
  RealtimeSubscriber,
} from './realtime-subscriber';

/**
 * R1 — the subscriber's link-state handling, against a fake ioredis connection the test drives event by event
 * (`ready` / `close` / `end` / `error`, and each SUBSCRIBE / PING reply). The same behaviour against a real Redis, with a
 * server-side CLIENT KILL, is realtime-gateway.redis-link-loss.spec.ts (and, through the whole app, realtime-redis-link-loss.integration.spec.ts).
 */
interface Deferred {
  resolve: () => void;
  reject: (error: Error) => void;
}

class FakeConnection extends EventEmitter {
  options: Record<string, unknown> = {};
  readonly subscribeCalls: string[] = [];
  readonly unsubscribeCalls: string[] = [];
  readonly pendingSubscribes: Deferred[] = [];
  pingCalls = 0;
  pingBehaviour: 'answer' | 'hang' = 'answer';
  disconnectCalls: Array<boolean | undefined> = [];
  /** When false, each SUBSCRIBE waits for the test to settle it (`pendingSubscribes`). */
  autoAnswerSubscribe = true;

  subscribe(channel: string): Promise<number> {
    this.subscribeCalls.push(channel);
    if (this.autoAnswerSubscribe) return Promise.resolve(1);
    return new Promise<number>((resolve, reject) => this.pendingSubscribes.push({ resolve: () => resolve(1), reject }));
  }

  unsubscribe(channel: string): Promise<number> {
    this.unsubscribeCalls.push(channel);
    return Promise.resolve(0);
  }

  ping(): Promise<string> {
    this.pingCalls += 1;
    return this.pingBehaviour === 'answer' ? Promise.resolve('PONG') : new Promise<string>(() => undefined);
  }

  quit(): Promise<string> {
    return Promise.resolve('OK');
  }

  disconnect(reconnect?: boolean): void {
    this.disconnectCalls.push(reconnect);
  }

  /** What the redis server delivers on a subscribed channel. */
  message(channel: string, payload: unknown): void {
    this.emit('message', channel, JSON.stringify(payload));
  }
}

function setup(opts: { probeIntervalMs?: number; probeTimeoutMs?: number } = {}) {
  const connection = new FakeConnection();
  const base = {
    duplicate: (options: Record<string, unknown>) => {
      connection.options = options;
      return connection;
    },
  } as unknown as Redis;
  const logger = { log: jest.fn(), warn: jest.fn() };
  const subscriber = new RealtimeSubscriber(base, { logger, livenessProbeIntervalMs: opts.probeIntervalMs, livenessProbeTimeoutMs: opts.probeTimeoutMs });
  return { connection, logger, subscriber };
}

function envelope(eventId: string) {
  return { version: 1, eventId, type: 'offer.sent', organisationId: 'o-1', workspaceId: null, targetUserId: 'u-1', entityId: 'e-1', occurredAt: '2026-12-22T00:00:00.000Z' };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('RealtimeSubscriber — R1 Redis link loss fails closed', () => {
  const opened: RealtimeSubscriber[] = [];
  const make = (opts: Parameters<typeof setup>[0] = {}) => {
    const made = setup(opts);
    opened.push(made.subscriber);
    return made;
  };

  afterEach(async () => {
    while (opened.length) await opened.pop()!.close();
    jest.useRealTimers();
  });

  it('subscribes on a dedicated duplicate that queues while connecting and never re-attaches old channels by itself', () => {
    const { connection } = make();
    expect(connection.options).toMatchObject({ enableOfflineQueue: true, maxRetriesPerRequest: null, enableReadyCheck: true, autoResubscribe: false });
    expect(connection.options.commandTimeout).toBeUndefined();
  });

  it('the link is up only after `ready`', () => {
    const { connection, subscriber } = make();
    expect(subscriber.linkUp).toBe(false);
    connection.emit('ready');
    expect(subscriber.linkUp).toBe(true);
    expect(subscriber.linkGeneration).toBe(0);
  });

  it('subscribing before the first `ready` still queues as before (the worker suites subscribe at once after construction)', async () => {
    const { connection, subscriber } = make();
    await expect(subscriber.subscribe('ch', () => undefined)).resolves.toBeUndefined();
    expect(connection.subscribeCalls).toEqual(['ch']);
  });

  it('a `close` before the link was ever up is not a loss: no listener fires, the generation stays', () => {
    const { connection, subscriber } = make();
    const lost = jest.fn();
    subscriber.onceLinkLost(lost);
    connection.emit('close');
    expect(lost).not.toHaveBeenCalled();
    expect(subscriber.linkGeneration).toBe(0);
  });

  it.each<[string, RealtimeLinkLossReason]>([
    ['close', 'connection_closed'],
    ['end', 'connection_ended'],
  ])('on `%s` while up: link down, next generation, every listener once, every handler dropped, one warning with counts', async (event, reason) => {
    const { connection, logger, subscriber } = make();
    connection.emit('ready');
    const received: string[] = [];
    await subscriber.subscribe('ch-a', (e) => received.push(e.eventId));
    await subscriber.subscribe('ch-b', () => undefined);
    const lostA = jest.fn();
    const lostB = jest.fn();
    subscriber.onceLinkLost(lostA);
    subscriber.onceLinkLost(lostB);

    connection.emit(event);
    connection.emit('close'); // a second signal of the same outage changes nothing
    expect(subscriber.linkUp).toBe(false);
    expect(subscriber.linkGeneration).toBe(1);
    expect(lostA).toHaveBeenCalledTimes(1);
    expect(lostA).toHaveBeenCalledWith(reason);
    expect(lostB).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toContain(`(${reason}); dropped 2 channel subscription(s) and closing 2 open stream(s)`);

    // Even if the server delivered on that channel after a reconnect, the old handler is gone.
    connection.emit('ready');
    connection.message('ch-a', envelope('after-recovery'));
    expect(received).toEqual([]);
  });

  it('while the link is down `subscribe` refuses at once and sends no SUBSCRIBE', async () => {
    const { connection, subscriber } = make();
    connection.emit('ready');
    connection.emit('close');
    await expect(subscriber.subscribe('ch', () => undefined)).rejects.toBeInstanceOf(RealtimeLinkDownError);
    expect(connection.subscribeCalls).toEqual([]);
  });

  it('recovery: `ready` brings the link back (logged once), and a NEW subscription receives events again', async () => {
    const { connection, logger, subscriber } = make();
    connection.emit('ready');
    connection.emit('close');
    connection.emit('ready');
    expect(subscriber.linkUp).toBe(true);
    expect(logger.log).toHaveBeenCalledTimes(1);
    expect(logger.log.mock.calls[0]![0]).toMatch(/Redis link restored after \d+ ms/);

    const received: string[] = [];
    await subscriber.subscribe('ch', (e) => received.push(e.eventId));
    connection.message('ch', envelope('fresh'));
    expect(received).toEqual(['fresh']);
  });

  it('a listener fires on ONE loss only; the next outage needs a new registration, and a removed listener never fires', () => {
    const { connection, subscriber } = make();
    connection.emit('ready');
    const once = jest.fn();
    const removed = jest.fn();
    subscriber.onceLinkLost(once);
    subscriber.onceLinkLost(removed)();
    connection.emit('close');
    connection.emit('ready');
    connection.emit('close');
    expect(once).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
    expect(subscriber.linkGeneration).toBe(2);
  });

  it('a listener that throws does not stop the others from closing their streams', () => {
    const { connection, subscriber } = make();
    connection.emit('ready');
    const second = jest.fn();
    subscriber.onceLinkLost(() => {
      throw new Error('boom');
    });
    subscriber.onceLinkLost(second);
    connection.emit('close');
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('a SUBSCRIBE still unanswered when the link drops rejects with RealtimeLinkDownError, and the channel ioredis re-sent is unsubscribed', async () => {
    const { connection, subscriber } = make();
    connection.emit('ready');
    connection.autoAnswerSubscribe = false;
    const pending = subscriber.subscribe('ch', () => undefined);
    connection.emit('close');
    connection.emit('ready');
    connection.pendingSubscribes[0]!.resolve(); // ioredis re-sent it after the reconnect and Redis confirmed it
    await expect(pending).rejects.toBeInstanceOf(RealtimeLinkDownError);
    expect(connection.unsubscribeCalls).toEqual(['ch']);
  });

  it('a refused SUBSCRIBE leaves no channel entry behind: the next handler sends its own SUBSCRIBE instead of joining a dead one', async () => {
    const { connection, subscriber } = make();
    connection.emit('ready');
    connection.autoAnswerSubscribe = false;
    const first = subscriber.subscribe('ch', () => undefined);
    const joiner = subscriber.subscribe('ch', () => undefined);
    connection.pendingSubscribes[0]!.reject(new Error('NOPERM this user has no permissions to access the channel'));
    await expect(first).rejects.toThrow('NOPERM');
    await expect(joiner).rejects.toThrow('NOPERM');

    connection.autoAnswerSubscribe = true;
    const received: string[] = [];
    await subscriber.subscribe('ch', (e) => received.push(e.eventId));
    expect(connection.subscribeCalls).toEqual(['ch', 'ch']);
    connection.message('ch', envelope('ok'));
    expect(received).toEqual(['ok']);
  });

  it('a second handler on a channel whose SUBSCRIBE is still in flight waits for the same confirmation', async () => {
    const { connection, subscriber } = make();
    connection.emit('ready');
    connection.autoAnswerSubscribe = false;
    void subscriber.subscribe('ch', () => undefined);
    let joined = false;
    const joiner = subscriber.subscribe('ch', () => undefined).then(() => (joined = true));
    await flush();
    expect(joined).toBe(false);
    expect(connection.subscribeCalls).toEqual(['ch']); // one SUBSCRIBE per channel, as before
    connection.pendingSubscribes[0]!.resolve();
    await joiner;
    expect(joined).toBe(true);
  });

  it('the last handler leaving a channel unsubscribes it; a handler of an older generation removes nothing of a newer one', async () => {
    const { connection, subscriber } = make();
    connection.emit('ready');
    const oldHandler = jest.fn();
    await subscriber.subscribe('ch', oldHandler);
    connection.emit('close');
    connection.emit('ready');
    const newHandler = jest.fn();
    await subscriber.subscribe('ch', newHandler);
    await subscriber.unsubscribe('ch', oldHandler); // the stream closed on the loss tears down late
    expect(connection.unsubscribeCalls).toEqual([]);
    connection.message('ch', envelope('e'));
    expect(newHandler).toHaveBeenCalledTimes(1);
    expect(oldHandler).not.toHaveBeenCalled();
    await subscriber.unsubscribe('ch', newHandler);
    expect(connection.unsubscribeCalls).toEqual(['ch']);
  });

  describe('liveness probe (a half-open link that never closes)', () => {
    it('sends no PING while no channel is subscribed (REALTIME_ENABLED=false, or no open stream)', () => {
      jest.useFakeTimers();
      const { connection } = make();
      connection.emit('ready');
      jest.advanceTimersByTime(REALTIME_LIVENESS_PROBE_INTERVAL_MS * 4);
      expect(connection.pingCalls).toBe(0);
    });

    it('a PING that is answered keeps the link up', async () => {
      jest.useFakeTimers();
      const { connection, subscriber } = make();
      connection.emit('ready');
      await subscriber.subscribe('ch', () => undefined);
      jest.advanceTimersByTime(REALTIME_LIVENESS_PROBE_INTERVAL_MS);
      await flush();
      expect(connection.pingCalls).toBe(1);
      expect(subscriber.linkUp).toBe(true);
      expect(connection.disconnectCalls).toEqual([]);
    });

    it('a PING with no answer within the timeout is a loss (listeners fire) and forces a fresh connection', async () => {
      jest.useFakeTimers();
      const { connection, subscriber } = make();
      connection.emit('ready');
      await subscriber.subscribe('ch', () => undefined);
      const lost = jest.fn();
      subscriber.onceLinkLost(lost);
      connection.pingBehaviour = 'hang';
      jest.advanceTimersByTime(REALTIME_LIVENESS_PROBE_INTERVAL_MS);
      await flush();
      expect(lost).not.toHaveBeenCalled();
      jest.advanceTimersByTime(REALTIME_LIVENESS_PROBE_TIMEOUT_MS);
      await flush();
      expect(lost).toHaveBeenCalledWith('liveness_probe_failed');
      expect(subscriber.linkUp).toBe(false);
      expect(connection.disconnectCalls).toEqual([true]); // reconnect, not an intentional close
    });
  });

  it('a connection error is logged once per outage, with any Redis URL masked', () => {
    const { connection, logger } = make();
    connection.emit('ready');
    connection.emit('error', new Error('connect ECONNREFUSED for redis://crewflow:not-a-real-password@rab-redis:6379'));
    connection.emit('close');
    connection.emit('error', new Error('again'));
    expect(logger.warn).toHaveBeenCalledTimes(2); // the error once, the loss once
    const text = logger.warn.mock.calls.map((c) => c[0]).join('\n');
    expect(text).not.toContain('not-a-real-password');
    expect(text).toContain('redis://<redacted>');
    connection.emit('ready');
    connection.emit('error', new Error('a later outage'));
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });

  it('close(): never up again, no listener kept, subscribe refuses', async () => {
    const { connection, subscriber } = make();
    connection.emit('ready');
    const lost = jest.fn();
    subscriber.onceLinkLost(lost);
    await subscriber.close();
    connection.emit('close');
    connection.emit('ready');
    expect(subscriber.linkUp).toBe(false);
    expect(lost).not.toHaveBeenCalled();
    await expect(subscriber.subscribe('ch', () => undefined)).rejects.toThrow('RealtimeSubscriber is closed');
  });
});
