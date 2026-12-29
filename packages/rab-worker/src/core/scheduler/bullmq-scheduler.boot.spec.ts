/**
 * Idle-quiet D, security review of #383:
 *  F1 — consumers and scan Workers can be created STOPPED (BullMQ `autorun: false`), so main.ts runs them only after the last
 *       start-up gate.
 *  F3 — a startBullmqScheduler call that fails after it opened the scan-lock session closes everything it opened (scan
 *       Workers, the manager's queues, the session) before rethrowing, so the Worker's in-process retry never leaks one.
 */
interface MockWorker {
  name: string;
  opts: { autorun?: boolean; connection?: unknown };
  closes: number;
  runs: number;
}
const mockWorkers: MockWorker[] = [];
const mockLocks = { opened: 0, closed: 0 };
const mockManagers = { created: 0, closed: 0, verifyFailures: 0 };
const mockFail = { onWorker: 0 };
/** Step 6: which client / URL each preflight ran against, and the connection the manager got. */
const mockPreflight: Array<{ client: unknown; url: string }> = [];
const mockManagerConnections: unknown[] = [];

jest.mock('bullmq', () => {
  const actual = jest.requireActual('bullmq');
  class Worker {
    closes = 0;
    runs = 0;
    closing = false;
    constructor(
      readonly name: string,
      _processor: unknown,
      readonly opts: { autorun?: boolean; connection?: unknown },
    ) {
      if (mockFail.onWorker > 0 && mockWorkers.length + 1 === mockFail.onWorker) throw new Error('Connection is closed.');
      mockWorkers.push(this);
    }
    on() {
      return this;
    }
    async close() {
      this.closes += 1;
    }
    async run() {
      this.runs += 1;
    }
    isRunning() {
      return this.runs > 0;
    }
  }
  return { ...actual, Worker };
});

jest.mock('../locking/scan-lock', () => ({
  ScanLock: {
    open: jest.fn(async () => {
      mockLocks.opened += 1;
      return {
        close: async () => {
          mockLocks.closed += 1;
        },
        run: async () => undefined,
      };
    }),
  },
}));

jest.mock('./redis-preflight', () => ({
  assertSupportedBullmqApi: () => undefined,
  assertRedisReadyForBullmq: async (client: unknown, url: string) => {
    mockPreflight.push({ client, url });
    return { maxmemoryPolicy: 'noeviction', redisVersion: '7', authenticated: false };
  },
  RedisPreflightError: class RedisPreflightError extends Error {},
}));

jest.mock('./scheduler-manager', () => ({
  CrewflowSchedulerManager: class {
    constructor(opts: { connection: unknown }) {
      mockManagers.created += 1;
      mockManagerConnections.push(opts.connection);
    }
    async verify() {
      if (mockManagers.verifyFailures > 0) {
        mockManagers.verifyFailures -= 1;
        throw Object.assign(new Error('Connection is closed.'), {});
      }
      return { present: [], missing: [], disabled: [], everyMs: {} };
    }
    async reconcile() {
      return { upserted: [], removedStale: [], disabled: [], foreignUntouched: [], everyMs: {} };
    }
    startPeriodicVerify() {}
    startPeriodic() {}
    stop() {}
    async close() {
      mockManagers.closed += 1;
    }
  },
}));

import { createConsumerWorkers, startBullmqScheduler } from './bullmq-scheduler';
import { CONSUMER_QUEUES } from './queue-registry';
import { SCAN_JOBS } from './scan-jobs';
import { retryTransientBootStep } from '../runtime/boot-supervisor';

const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
const registry = { get: () => ({ handler: jest.fn() }), scan: () => jest.fn() };
const redis = {
  multi: () => ({ hset: () => ({ expire: () => ({ exec: async () => [] }) }), hincrby: () => ({}) }),
  // Idle-quiet B1: the outbox sweep backoff resets on every Redis 'ready' (never emitted here).
  on: () => undefined,
};
const runtime = { enableSchedulerProgress: () => undefined, markReconcileOk: () => undefined };

function deps(extra: Record<string, unknown> = {}) {
  return {
    redis,
    redisUrl: 'redis://localhost:6379',
    lockConnection: {},
    prefix: 'bull',
    reconcileMs: 60_000,
    runtime,
    registry,
    jobs: SCAN_JOBS,
    intervalOf: () => 60_000,
    logger,
    registerSchedulers: false,
    ...extra,
  } as unknown as Parameters<typeof startBullmqScheduler>[0];
}

beforeEach(() => {
  mockWorkers.length = 0;
  mockLocks.opened = mockLocks.closed = 0;
  mockManagers.created = mockManagers.closed = mockManagers.verifyFailures = 0;
  mockFail.onWorker = 0;
  mockPreflight.length = 0;
  mockManagerConnections.length = 0;
});

describe('Step 6: REDIS_QUEUE_URL split', () => {
  const queueRedis = { ...redis, on: () => undefined };

  it('BullMQ (preflight, manager, scan Workers) uses the queue Redis; REDIS_URL is preflighted too (noeviction)', async () => {
    const scheduler = await startBullmqScheduler(
      deps({ queueRedis, redisUrl: 'redis://queue-redis:6379', coordinationRedisUrl: 'redis://rab-redis:6379', autorunScanWorkers: false }),
    );
    expect(mockPreflight).toEqual([
      { client: queueRedis, url: 'redis://queue-redis:6379' },
      { client: redis, url: 'redis://rab-redis:6379' },
    ]);
    expect(mockManagerConnections).toEqual([queueRedis]);
    expect(scheduler.scanWorkers.length).toBeGreaterThan(0);
    expect(mockWorkers.every((w) => w.opts.connection === queueRedis)).toBe(true);
  });

  it('without a separate queue Redis: one preflight, everything on the one client (unchanged)', async () => {
    await startBullmqScheduler(deps({ autorunScanWorkers: false }));
    expect(mockPreflight).toEqual([{ client: redis, url: 'redis://localhost:6379' }]);
    expect(mockManagerConnections).toEqual([redis]);
    expect(mockWorkers.every((w) => w.opts.connection === redis)).toBe(true);
  });
});

describe('F1: workers created stopped', () => {
  it('createConsumerWorkers(..., false) creates every consumer with autorun false and runs none', () => {
    const consumers = createConsumerWorkers(registry as never, redis as never, logger as never, () => true, false);
    expect(consumers.size).toBe(Object.keys(CONSUMER_QUEUES).length);
    expect(mockWorkers.every((w) => w.opts.autorun === false && w.runs === 0)).toBe(true);
  });

  it('createConsumerWorkers default is unchanged (autorun true)', () => {
    createConsumerWorkers(registry as never, redis as never, logger as never);
    expect(mockWorkers.every((w) => w.opts.autorun === true)).toBe(true);
  });

  it('startBullmqScheduler with autorunScanWorkers false creates every scan Worker stopped', async () => {
    const scheduler = await startBullmqScheduler(deps({ autorunScanWorkers: false }));
    expect(scheduler.scanWorkers.length).toBeGreaterThan(0);
    expect(mockWorkers.every((w) => w.opts.autorun === false && w.runs === 0)).toBe(true);
    expect(scheduler.consumersRunning()).toBe(false);
  });
});

describe('F3: a failed scheduler start leaks nothing', () => {
  it('after N transient failures (verify), every scan-lock session and manager opened was closed; the last attempt keeps its own', async () => {
    mockManagers.verifyFailures = 3;
    const delays: number[] = [];
    const scheduler = await retryTransientBootStep('bullmq scheduler', () => startBullmqScheduler(deps({ autorunScanWorkers: false })), {
      sleep: async (ms) => void delays.push(ms),
      log: () => undefined,
    });
    expect(delays).toHaveLength(3);
    expect(mockLocks.opened).toBe(4);
    expect(mockLocks.closed).toBe(3); // the three failed attempts; the fourth is the live one
    expect(mockManagers.created).toBe(4);
    expect(mockManagers.closed).toBe(3);
    // No scan Worker of a failed attempt exists: workers are created only after verify succeeded.
    expect(mockWorkers.length).toBe(scheduler.scanWorkers.length);
  });

  it('a failure after some scan Workers exist closes them too, and the session and the manager', async () => {
    mockFail.onWorker = 2; // the second scan Worker cannot be created
    const error = await startBullmqScheduler(deps({ autorunScanWorkers: false })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(mockWorkers).toHaveLength(1);
    expect(mockWorkers[0]!.closes).toBe(1);
    expect(mockWorkers[0]!.runs).toBe(0);
    expect(mockLocks).toEqual({ opened: 1, closed: 1 });
    expect(mockManagers.closed).toBe(1);
  });
});
