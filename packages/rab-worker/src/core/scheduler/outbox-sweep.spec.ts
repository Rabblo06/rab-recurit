import { DelayedError } from 'bullmq';
import Redis from 'ioredis';

import { WORKER_SCAN_INTERVAL_SETTINGS } from '@rab/server/engine/core-modules/environment/worker-scan-intervals';
import { OUTBOX_DISPATCH_JOB_NAMES, outboxDispatchWakeDedupId } from '@rab/server/engine/worker-shared/dispatch-wake/outbox-dispatch-wake';
import { WorkerRuntime } from '../runtime/worker-runtime';
import { noteLegacyBatchLimitReached } from '../wake/legacy-batch-limit';
import { createScanJobProcessor, ScanJobLike, ScanOutcome } from './bullmq-scheduler';
import {
  intervalModeOutboxPollMs,
  isOutboxDispatchScan,
  OUTBOX_SWEEP_BACKOFF_KEY,
  OUTBOX_SWEEP_MAX_DOUBLINGS,
  OUTBOX_SWEEP_MAX_PERIOD_MS,
  OutboxSweepBackoff,
  outboxSweepBackoffKey,
  outboxSweepDoublingsCap,
  outboxSweepMaxPeriodMs,
  outboxSweepPeriodTicks,
  outboxSweepStreakCap,
  WAKE_REDELAY_MAX_AGE_MS,
  wakeRedelayMs,
} from './outbox-sweep';
import { SCAN_JOBS, ScanJobDefinition, schedulerIdOf } from './scan-jobs';

/**
 * Idle-quiet B1, the Worker half: the five outbox dispatchers run when a wake job arrives (added after the producer's commit)
 * and on a long safety sweep that backs off while it finds nothing. These specs pin: the sweep picks up a row written with
 * no wake; the sweep backs off while empty and resets when it finds something; a backed-off tick runs no SQL (not even the
 * scan lock); a skipped wake is re-delayed, not dropped; a full batch wakes the dispatcher again; and no Postgres query
 * happens on the old 2 s / 5 s / 15 s / 30 s cadence.
 */

/** An in-memory stand-in for the Redis calls the backoff makes (HGET, HMGET, MULTI HSET/HDEL/HINCRBY/DEL/EXPIRE). */
function memoryRedis(options: { failReads?: boolean } = {}) {
  const hash = new Map<string, string>();
  const ttl: Record<string, number> = {};
  const redis = {
    hget: async (key: string, field: string) => {
      if (options.failReads) throw new Error('redis down');
      return hash.get(`${key}|${field}`) ?? null;
    },
    hmget: async (key: string, ...fields: string[]) => {
      if (options.failReads) throw new Error('redis down');
      return fields.map((field) => hash.get(`${key}|${field}`) ?? null);
    },
    multi: () => {
      const ops: Array<() => void> = [];
      const chain = {
        hset: (key: string, field: string, value: number) => (ops.push(() => hash.set(`${key}|${field}`, String(value))), chain),
        hdel: (key: string, ...fields: string[]) => (ops.push(() => fields.forEach((field) => hash.delete(`${key}|${field}`))), chain),
        hincrby: (key: string, field: string, by: number) => (ops.push(() => hash.set(`${key}|${field}`, String(Number(hash.get(`${key}|${field}`) ?? 0) + by))), chain),
        del: (key: string) => (ops.push(() => [...hash.keys()].filter((k) => k.startsWith(`${key}|`)).forEach((k) => hash.delete(k))), chain),
        expire: (key: string, seconds: number) => (ops.push(() => (ttl[key] = seconds)), chain),
        exec: async () => (ops.forEach((op) => op()), []),
      };
      return chain;
    },
    hset: async () => 0,
  };
  return { redis, hash, ttl };
}

/** The default key's field, as the in-memory hash stores it. */
const F = (jobName: string) => `${OUTBOX_SWEEP_BACKOFF_KEY}|${jobName}`;
const byJob = (jobName: string) => SCAN_JOBS.find((d) => d.jobName === jobName)!;
const OUTBOX_DEFS = ['email-dispatch', 'push-dispatch', 'realtime-outbox-publish', 'shift-statement-dispatch', 'report-export'].map(byJob);
const SWEEP_MS = 300_000;

describe('idle-quiet B1: which scans are outbox dispatchers', () => {
  it('exactly the five outbox dispatchers; every other scan keeps its scheduler as its only trigger', () => {
    expect(SCAN_JOBS.filter(isOutboxDispatchScan).map((d) => d.jobName).sort()).toEqual([...OUTBOX_DISPATCH_JOB_NAMES].sort());
    expect([...OUTBOX_DISPATCH_JOB_NAMES].sort()).toEqual(['email-dispatch', 'push-dispatch', 'realtime-outbox-publish', 'report-export', 'shift-statement-dispatch']);
  });

  it('interval mode keeps the old poll (min with the configured value); other scans are unchanged', () => {
    expect(OUTBOX_DEFS.map((d) => intervalModeOutboxPollMs(d, SWEEP_MS))).toEqual([2_000, 2_000, 2_000, 5_000, 15_000]);
    expect(intervalModeOutboxPollMs(byJob('email-dispatch'), 1_000)).toBe(1_000);
    expect(intervalModeOutboxPollMs(byJob('offer-expiry'), 60_000)).toBe(60_000);
  });
});

describe('idle-quiet B1: OutboxSweepBackoff', () => {
  const def = byJob('email-dispatch');

  it('no streak: every tick is due', async () => {
    const backoff = new OutboxSweepBackoff(memoryRedis().redis as never);
    for (let slot = 0; slot < 5; slot++) expect(await backoff.isDue(def, SWEEP_MS, slot * SWEEP_MS)).toBe(true);
  });

  it('an empty sweep doubles the period (grid-aligned), capped at 2^3; something found resets it', async () => {
    const { redis, hash, ttl } = memoryRedis();
    const backoff = new OutboxSweepBackoff(redis as never);
    const dueSlots = async () => {
      const due: number[] = [];
      for (let slot = 0; slot < 16; slot++) if (await backoff.isDue(def, SWEEP_MS, slot * SWEEP_MS + 7)) due.push(slot);
      return due;
    };
    await backoff.record(def, 'idle', 'sweep');
    expect(hash.get(F('email-dispatch'))).toBe('1');
    expect(ttl[OUTBOX_SWEEP_BACKOFF_KEY]).toBe(7 * 24 * 60 * 60);
    expect(await dueSlots()).toEqual([0, 2, 4, 6, 8, 10, 12, 14]);
    await backoff.record(def, 'idle', 'sweep');
    expect(await dueSlots()).toEqual([0, 4, 8, 12]);
    for (let i = 0; i < 10; i++) await backoff.record(def, 'idle', 'sweep');
    expect(hash.get(F('email-dispatch'))).toBe(String(OUTBOX_SWEEP_MAX_DOUBLINGS));
    expect(await dueSlots()).toEqual([0, 8]); // at most 8 × 300 s = 40 min between sweeps
    await backoff.record(def, 'succeeded', 'wake');
    expect(hash.has(F('email-dispatch'))).toBe(false);
    expect(await dueSlots()).toHaveLength(16);
  });

  it('a failed run resets; an empty WAKE run, a skipped run or a backoff tick changes nothing', async () => {
    const { redis, hash } = memoryRedis();
    const backoff = new OutboxSweepBackoff(redis as never);
    await backoff.record(def, 'idle', 'sweep');
    await backoff.record(def, 'idle', 'sweep');
    for (const outcome of ['idle', 'skipped-running', 'skipped-locked', 'backoff'] as const) await backoff.record(def, outcome, outcome === 'idle' ? 'wake' : 'sweep');
    expect(hash.get(F('email-dispatch'))).toBe('2');
    await backoff.record(def, 'failed', 'sweep');
    expect(hash.has(F('email-dispatch'))).toBe(false);
  });

  it('fails open: an unreadable streak means the sweep runs; a write error never throws', async () => {
    const { redis } = memoryRedis({ failReads: true });
    const backoff = new OutboxSweepBackoff(redis as never);
    expect(await backoff.isDue(def, SWEEP_MS, SWEEP_MS)).toBe(true);
    const broken = new OutboxSweepBackoff({ hget: async () => '2', multi: () => { throw new Error('down'); } } as never);
    await expect(broken.record(def, 'succeeded', 'sweep')).resolves.toBeUndefined();
    // A corrupt value is no streak.
    const corrupt = new OutboxSweepBackoff({ hget: async () => 'abc', multi: () => ({}) } as never);
    expect(await corrupt.streakOf(def)).toBe(0);
  });

  it('L1: ticks that never land on an aligned slot (every 2× the assumed interval, from an odd slot) still run the sweep within 2^streak ticks', async () => {
    const { redis } = memoryRedis();
    const backoff = new OutboxSweepBackoff(redis as never);
    await backoff.record(def, 'idle', 'sweep'); // streak 1: grid says "even slots only"
    const due: number[] = [];
    // The real scheduler ticks every 600 s while the Worker assumes 300 s: every tick is on an ODD 300-s slot.
    for (let tick = 0; tick < 10; tick++) if (await backoff.isDue(def, SWEEP_MS, (2 * tick + 1) * SWEEP_MS)) due.push(tick);
    expect(due).toEqual([1, 3, 5, 7, 9]); // never two misses in a row: at least once every 2^1 ticks
  });

  it('L1: whatever the tick cadence and phase, the gap between two sweeps is at most 2^streak ticks', async () => {
    for (const streak of [1, 2, 3]) {
      for (const stride of [1, 2, 3, 4, 5, 8]) {
        for (const phase of [0, 1, 3]) {
          const { redis, hash } = memoryRedis();
          hash.set(F('email-dispatch'), String(streak));
          const backoff = new OutboxSweepBackoff(redis as never);
          let gap = 0;
          let worst = 0;
          for (let tick = 0; tick < 64; tick++) {
            gap++;
            if (await backoff.isDue(def, SWEEP_MS, (phase + stride * tick) * SWEEP_MS)) {
              worst = Math.max(worst, gap);
              gap = 0;
            }
          }
          expect({ streak, stride, phase, worst: Math.max(worst, gap) <= 2 ** streak }).toEqual({ streak, stride, phase, worst: true });
        }
      }
    }
  });

  it('L2: the effective period is capped at 1 h — at every outbox key\'s maximum, and at the 300 s default (40 min)', async () => {
    expect(OUTBOX_SWEEP_MAX_PERIOD_MS).toBe(3_600_000);
    const outboxKeys = Object.entries(WORKER_SCAN_INTERVAL_SETTINGS).filter(([, v]) => OUTBOX_DISPATCH_JOB_NAMES.has(v.jobName));
    expect(outboxKeys.map(([k]) => k).sort()).toEqual([
      'WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS', 'WORKER_PUSH_DISPATCH_INTERVAL_SECONDS', 'WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS',
      'WORKER_REPORT_EXPORT_INTERVAL_SECONDS', 'WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS',
    ]);
    for (const [key, setting] of outboxKeys) {
      for (const seconds of [setting.minSeconds, setting.defaultSeconds, 450, 900, 1_200, 1_800, 2_400, setting.maxSeconds]) {
        expect([key, seconds, outboxSweepMaxPeriodMs(seconds * 1000) <= OUTBOX_SWEEP_MAX_PERIOD_MS]).toEqual([key, seconds, true]);
      }
      expect(outboxSweepMaxPeriodMs(setting.maxSeconds * 1000)).toBe(3_600_000); // at 3600 s: never backs off
      expect(outboxSweepMaxPeriodMs(setting.defaultSeconds * 1000)).toBe(2_400_000); // 300 s × 8 = 40 min
    }
    expect([outboxSweepDoublingsCap(300_000), outboxSweepDoublingsCap(900_000), outboxSweepDoublingsCap(1_800_000), outboxSweepDoublingsCap(3_600_000)]).toEqual([3, 2, 1, 0]);
    // Behaviour, not only arithmetic: a full streak at the 3600 s maximum still sweeps on every tick.
    const { redis, hash } = memoryRedis();
    hash.set(F('email-dispatch'), String(OUTBOX_SWEEP_MAX_DOUBLINGS));
    const backoff = new OutboxSweepBackoff(redis as never);
    for (let tick = 0; tick < 6; tick++) expect(await backoff.isDue(def, 3_600_000, tick * 3_600_000 + 1_000)).toBe(true);
    // At 1800 s, every 2nd tick (1 h).
    const due: number[] = [];
    for (let tick = 0; tick < 6; tick++) if (await backoff.isDue(def, 1_800_000, tick * 1_800_000)) due.push(tick);
    expect(due).toEqual([0, 2, 4]);
  });

  it('L2: a Redis (re)connect drops every streak (resetAll): the next sweeps run at the base interval', async () => {
    const { redis, hash } = memoryRedis();
    const backoff = new OutboxSweepBackoff(redis as never);
    for (const d of OUTBOX_DEFS) for (let i = 0; i < 3; i++) await backoff.record(d, 'idle', 'sweep');
    expect(await backoff.isDue(def, SWEEP_MS, SWEEP_MS)).toBe(false);
    await backoff.resetAll();
    expect([...hash.keys()].filter((k) => k.startsWith(`${OUTBOX_SWEEP_BACKOFF_KEY}|`))).toEqual([]);
    for (const d of OUTBOX_DEFS) expect(await backoff.isDue(d, SWEEP_MS, SWEEP_MS)).toBe(true);
    await expect(new OutboxSweepBackoff({ multi: () => { throw new Error('down'); } } as never).resetAll()).resolves.toBeUndefined();
  });

  it('a not-due tick whose count cannot be written runs the sweep (fail open)', async () => {
    const backoff = new OutboxSweepBackoff({ hmget: async () => ['2', null], multi: () => { throw new Error('down'); } } as never);
    expect(await backoff.isDue(def, SWEEP_MS, SWEEP_MS)).toBe(true);
  });

  it('per deployment: the streak lives under the scan prefix, so two deployments on one Redis never back off each other', async () => {
    const { redis, hash } = memoryRedis();
    expect(outboxSweepBackoffKey('crewflow:production:bull')).toBe('crewflow:production:bull:outbox-sweep-backoff');
    const staging = new OutboxSweepBackoff(redis as never, outboxSweepBackoffKey('crewflow:staging:bull'));
    const production = new OutboxSweepBackoff(redis as never, outboxSweepBackoffKey('crewflow:production:bull'));
    await staging.record(def, 'idle', 'sweep');
    expect(hash.get('crewflow:staging:bull:outbox-sweep-backoff|email-dispatch')).toBe('1');
    expect(await staging.isDue(def, SWEEP_MS, SWEEP_MS)).toBe(false);
    expect(await production.isDue(def, SWEEP_MS, SWEEP_MS)).toBe(true);
  });

  it('per scan: one dispatcher backing off never delays another', async () => {
    const { redis } = memoryRedis();
    const backoff = new OutboxSweepBackoff(redis as never);
    await backoff.record(byJob('email-dispatch'), 'idle', 'sweep');
    expect(await backoff.isDue(byJob('email-dispatch'), SWEEP_MS, SWEEP_MS)).toBe(false);
    expect(await backoff.isDue(byJob('push-dispatch'), SWEEP_MS, SWEEP_MS)).toBe(true);
  });
});

describe('perf step 7: the fully backed-off sweep runs on the maintenance window\'s slots', () => {
  const def = byJob('email-dispatch');
  const WINDOW_MS = 1_800_000;

  it('300 s ticks, 1800 s window: periods 1, 2, 4, then 6 ticks (every sweep after that on hh:00 / hh:30 UTC)', async () => {
    expect([0, 1, 2, 3].map((streak) => outboxSweepPeriodTicks(streak, SWEEP_MS, WINDOW_MS))).toEqual([1, 2, 4, 6]);
    expect(outboxSweepStreakCap(SWEEP_MS, WINDOW_MS)).toBe(3);
    expect(outboxSweepMaxPeriodMs(SWEEP_MS, OUTBOX_SWEEP_MAX_DOUBLINGS, WINDOW_MS)).toBe(1_800_000); // was 2400 s
    const { redis } = memoryRedis();
    const backoff = new OutboxSweepBackoff(redis as never, OUTBOX_SWEEP_BACKOFF_KEY, OUTBOX_SWEEP_MAX_DOUBLINGS, WINDOW_MS);
    for (let i = 0; i < 10; i++) await backoff.record(def, 'idle', 'sweep');
    const start = Date.UTC(2026, 11, 18, 9, 0); // a window slot
    const due: string[] = [];
    for (let tick = 0; tick < 24; tick++) {
      const at = start + tick * SWEEP_MS;
      if (await backoff.isDue(def, SWEEP_MS, at)) due.push(new Date(at).toISOString().slice(11, 16));
    }
    expect(due).toEqual(['09:00', '09:30', '10:00', '10:30']);
  });

  it('whatever the tick cadence and phase, the gap between two sweeps is at most one window (6 ticks) once backed off', async () => {
    for (const stride of [1, 2, 3, 4, 5, 7]) {
      for (const phase of [0, 1, 4]) {
        const { redis, hash } = memoryRedis();
        hash.set(F('email-dispatch'), '3');
        const backoff = new OutboxSweepBackoff(redis as never, OUTBOX_SWEEP_BACKOFF_KEY, OUTBOX_SWEEP_MAX_DOUBLINGS, WINDOW_MS);
        let gap = 0;
        let worst = 0;
        for (let tick = 0; tick < 72; tick++) {
          gap++;
          if (await backoff.isDue(def, SWEEP_MS, (phase + stride * tick) * SWEEP_MS)) {
            worst = Math.max(worst, gap);
            gap = 0;
          }
        }
        expect({ stride, phase, ok: Math.max(worst, gap) <= 6 }).toEqual({ stride, phase, ok: true });
      }
    }
  });

  it('other windows: 900 s -> 1, 2, 3 ticks; 3600 s (longer than the B1 maximum of 2400 s) keeps the B1 ladder', () => {
    expect([0, 1, 2].map((s) => outboxSweepPeriodTicks(s, SWEEP_MS, 900_000))).toEqual([1, 2, 3]);
    expect(outboxSweepStreakCap(SWEEP_MS, 900_000)).toBe(2);
    expect([0, 1, 2, 3].map((s) => outboxSweepPeriodTicks(s, SWEEP_MS, 3_600_000))).toEqual([1, 2, 4, 8]);
    expect(outboxSweepMaxPeriodMs(SWEEP_MS, OUTBOX_SWEEP_MAX_DOUBLINGS, 3_600_000)).toBe(2_400_000);
    // A configured sweep equal to the window never backs off (every sweep is on a slot anyway).
    expect(outboxSweepMaxPeriodMs(1_800_000, OUTBOX_SWEEP_MAX_DOUBLINGS, WINDOW_MS)).toBe(1_800_000);
  });

  it('security review L1: the window never makes the worst-case gap longer than the B1 ladder, at any tick or window', async () => {
    for (const seconds of [10, 30, 60, 120, 300, 450, 600, 900, 1200, 1800, 3600]) {
      for (const window of [900_000, 1_800_000, 2_700_000, 3_600_000]) {
        const every = seconds * 1000;
        expect([seconds, window, outboxSweepMaxPeriodMs(every, OUTBOX_SWEEP_MAX_DOUBLINGS, window) <= outboxSweepMaxPeriodMs(every)]).toEqual([seconds, window, true]);
      }
    }
    // A 60 s tick (WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS=60) under the 1800 s window: the B1 gap bound (2^streak ticks) holds.
    for (const stride of [1, 2, 3, 5]) {
      for (const phase of [0, 1, 7]) {
        const { redis, hash } = memoryRedis();
        hash.set(F('email-dispatch'), '3');
        const backoff = new OutboxSweepBackoff(redis as never, OUTBOX_SWEEP_BACKOFF_KEY, OUTBOX_SWEEP_MAX_DOUBLINGS, WINDOW_MS);
        let gap = 0;
        let worst = 0;
        for (let tick = 0; tick < 80; tick++) {
          gap++;
          if (await backoff.isDue(def, 60_000, (phase + stride * tick) * 60_000)) {
            worst = Math.max(worst, gap);
            gap = 0;
          }
        }
        expect({ stride, phase, ok: Math.max(worst, gap) <= 8 }).toEqual({ stride, phase, ok: true });
      }
    }
  });

  it('no window, or a window the sweep does not divide: exactly the B1 ladder (2400 s at 300 s)', () => {
    for (const windowMs of [null, 1_000_000, 200_000]) {
      expect([0, 1, 2, 3].map((s) => outboxSweepPeriodTicks(s, SWEEP_MS, windowMs))).toEqual([1, 2, 4, 8]);
      expect(outboxSweepStreakCap(SWEEP_MS, windowMs)).toBe(outboxSweepDoublingsCap(SWEEP_MS));
    }
    expect(outboxSweepMaxPeriodMs(SWEEP_MS)).toBe(2_400_000);
    expect(outboxSweepMaxPeriodMs(2_400_000, OUTBOX_SWEEP_MAX_DOUBLINGS, WINDOW_MS)).toBe(outboxSweepMaxPeriodMs(2_400_000));
  });

  it('a stored streak above the window\'s cap is read as the cap (a deploy that shrinks the window never over-delays)', async () => {
    const { redis, hash } = memoryRedis();
    hash.set(F('email-dispatch'), '3');
    const backoff = new OutboxSweepBackoff(redis as never, OUTBOX_SWEEP_BACKOFF_KEY, OUTBOX_SWEEP_MAX_DOUBLINGS, 900_000);
    const due: number[] = [];
    for (let tick = 0; tick < 9; tick++) if (await backoff.isDue(def, SWEEP_MS, tick * SWEEP_MS)) due.push(tick);
    expect(due).toEqual([0, 3, 6]);
  });
});

describe('idle-quiet B1: wakeRedelayMs', () => {
  it('1 s at first, growing with the wake age up to 10 s; given up after 10 min (the sweep covers it)', () => {
    const now = 1_000_000_000;
    expect(wakeRedelayMs(now, now)).toBe(1_000);
    expect(wakeRedelayMs(now - 6_000, now)).toBe(3_000);
    expect(wakeRedelayMs(now - 60_000, now)).toBe(10_000);
    expect(wakeRedelayMs(now - WAKE_REDELAY_MAX_AGE_MS - 1, now)).toBeNull();
    expect(wakeRedelayMs(Number.NaN, now)).toBe(1_000);
  });
});

/** A fake outbox table and a dispatcher handler that "selects ids with LIMIT" through a query spy. */
function fakeOutbox(batchLimit = 50) {
  const rows: string[] = [];
  const query = jest.fn(async (_sql: string) => rows.splice(0, batchLimit));
  const handler = async (): Promise<boolean> => {
    const claimed = await query('SELECT id FROM outbox WHERE due LIMIT $1');
    if (claimed.length === batchLimit) noteLegacyBatchLimitReached();
    return claimed.length > 0;
  };
  return { rows, query, handler };
}

function processorFor(def: ScanJobDefinition, options: { handler: () => Promise<boolean>; redis?: ReturnType<typeof memoryRedis>['redis']; lock?: jest.Mock } ) {
  const runtime = new WorkerRuntime({ hset: () => Promise.resolve(0), multi: memoryRedis().redis.multi } as unknown as Redis, { metricsLogMs: 0 });
  const noteTrigger = jest.spyOn(runtime, 'noteTrigger');
  const outcomes: ScanOutcome[] = [];
  const lock = options.lock ?? jest.fn((_id: string, work: () => Promise<unknown>) => work().then((value) => ({ acquired: true as const, value })));
  const wake = jest.fn(async () => undefined);
  const backoff = new OutboxSweepBackoff((options.redis ?? memoryRedis().redis) as never);
  const processor = createScanJobProcessor({
    defs: new Map([[def.jobName, def]]),
    isEnabled: () => true,
    registry: { scan: () => options.handler },
    intervalOf: () => SWEEP_MS,
    runtime,
    lock: lock as never,
    recordOutcome: (_d, o) => void outcomes.push(o),
    outboxSweep: { backoff, wake: { wake } },
  });
  return { processor, runtime, noteTrigger, outcomes, lock, wake };
}

const sweepTick = (def: ScanJobDefinition, tickAt: number): ScanJobLike => ({ name: def.jobName, repeatJobKey: schedulerIdOf(def), opts: { prevMillis: tickAt } as never });

describe('idle-quiet B1: the scan processor for an outbox dispatcher', () => {
  const def = byJob('email-dispatch');

  it('the safety sweep picks up a row that was written with no wake (a crash between commit and enqueue)', async () => {
    const outbox = fakeOutbox();
    outbox.rows.push('row-written-without-wake');
    const { processor, runtime } = processorFor(def, { handler: outbox.handler });
    await expect(processor(sweepTick(def, 0))).resolves.toEqual({ outcome: 'succeeded' });
    expect(outbox.rows).toEqual([]);
    runtime.beginShutdown();
  });

  it('a sweep tick that is not due returns `backoff` before the scan lock: no handler, no lock, no SQL; the tick is still noted', async () => {
    const { redis } = memoryRedis();
    const outbox = fakeOutbox();
    const { processor, runtime, noteTrigger, outcomes, lock } = processorFor(def, { handler: outbox.handler, redis });
    await expect(processor(sweepTick(def, 0))).resolves.toEqual({ outcome: 'idle' }); // empty sweep → streak 1
    lock.mockClear();
    outbox.query.mockClear();
    await expect(processor(sweepTick(def, SWEEP_MS))).resolves.toEqual({ outcome: 'backoff' }); // odd slot: not due
    expect(lock).not.toHaveBeenCalled();
    expect(outbox.query).not.toHaveBeenCalled();
    expect(noteTrigger).toHaveBeenCalledTimes(1);
    expect(outcomes).toEqual(['idle', 'backoff']);
    // A wake is never gated by the backoff, and a row it finds resets the streak.
    outbox.rows.push('r1');
    await expect(processor({ name: def.jobName })).resolves.toEqual({ outcome: 'succeeded' });
    await expect(processor(sweepTick(def, 3 * SWEEP_MS))).resolves.toEqual({ outcome: 'idle' }); // due again on every tick
    runtime.beginShutdown();
  });

  it('a wake that finds the scan already running is re-delayed (moveToDelayed + DelayedError), not dropped', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { processor, runtime, outcomes } = processorFor(def, { handler: async () => (await gate, true) });
    const running = processor({ name: def.jobName });
    await new Promise((r) => setImmediate(r));
    const moveToDelayed = jest.fn(async () => undefined);
    const now = Date.now();
    const second = processor({ name: def.jobName, timestamp: now, token: 'tok', moveToDelayed });
    await expect(second).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    const [[at, token]] = moveToDelayed.mock.calls as unknown as Array<[number, string]>;
    expect(token).toBe('tok');
    expect(at - now).toBeGreaterThanOrEqual(1_000);
    expect(at - now).toBeLessThan(11_000);
    release();
    await expect(running).resolves.toEqual({ outcome: 'succeeded' });
    expect(outcomes).toEqual(['skipped-running', 'succeeded']);
    runtime.beginShutdown();
  });

  it('a skipped wake older than 10 min, or a skipped sweep tick, is acknowledged as before', async () => {
    const lock = jest.fn(async () => ({ acquired: false as const }));
    const { processor, runtime } = processorFor(def, { handler: async () => true, lock });
    const moveToDelayed = jest.fn(async () => undefined);
    await expect(processor({ name: def.jobName, timestamp: Date.now() - WAKE_REDELAY_MAX_AGE_MS - 1_000, moveToDelayed })).resolves.toEqual({ outcome: 'skipped-locked' });
    await expect(processor({ ...sweepTick(def, 0), moveToDelayed })).resolves.toEqual({ outcome: 'skipped-locked' });
    expect(moveToDelayed).not.toHaveBeenCalled();
    runtime.beginShutdown();
  });

  it('a run that fills its batch wakes the dispatcher again at once (what the next 2 s poll used to do)', async () => {
    const outbox = fakeOutbox(2);
    outbox.rows.push('a', 'b', 'c');
    const { processor, runtime, wake } = processorFor(def, { handler: outbox.handler });
    await processor({ name: def.jobName });
    expect(wake).toHaveBeenCalledTimes(1);
    await processor({ name: def.jobName }); // 1 row left: not a full batch
    expect(wake).toHaveBeenCalledTimes(1);
    runtime.beginShutdown();
  });

  it('L1: the slot comes from the scheduler\'s real repeat `every` when the job carries it', async () => {
    const { redis } = memoryRedis();
    const outbox = fakeOutbox();
    const { processor, runtime } = processorFor(def, { handler: outbox.handler, redis });
    const tick = (at: number): ScanJobLike => ({ name: def.jobName, repeatJobKey: schedulerIdOf(def), opts: { prevMillis: at, repeat: { every: 2 * SWEEP_MS } } as never });
    await expect(processor(tick(SWEEP_MS))).resolves.toEqual({ outcome: 'idle' }); // streak → 1
    // 600-s ticks on odd 300-s slots: with every = 600 s, slot 3·300/600 = 1 (odd, skipped), 5·300/600 = 2 (aligned).
    await expect(processor(tick(3 * SWEEP_MS))).resolves.toEqual({ outcome: 'backoff' });
    await expect(processor(tick(5 * SWEEP_MS))).resolves.toEqual({ outcome: 'idle' });
    runtime.beginShutdown();
  });

  it('a wake payload is ignored: an organisationId (or anything else) in job.data never reaches the dispatcher or its lock', async () => {
    const handler = jest.fn(async () => false);
    const { processor, runtime, lock } = processorFor(def, { handler });
    const forged = { name: def.jobName, data: { v: 1, organisationId: '00000000-0000-0000-0000-00000000beef', workspaceId: 'ws-other', ids: ['row-1'] } } as ScanJobLike;
    await expect(processor(forged)).resolves.toEqual({ outcome: 'idle' });
    await expect(processor({ name: def.jobName, data: { v: 1 } } as ScanJobLike)).resolves.toEqual({ outcome: 'idle' });
    expect(handler).toHaveBeenCalledTimes(2);
    // The dispatcher only ever gets the runtime's stats context: no job data, so no tenant or row id from Redis.
    for (const call of handler.mock.calls as unknown[][]) {
      expect(call).toHaveLength(1);
      expect(Object.keys(call[0] as object)).toEqual(['setStat']);
    }
    expect((lock.mock.calls as unknown[][]).map((c) => c[0])).toEqual([schedulerIdOf(def), schedulerIdOf(def)]);
    runtime.beginShutdown();
  });

  it('every other scan is untouched by the outbox sweep (never gated, never re-delayed)', async () => {
    const other = byJob('offer-expiry');
    const handler = jest.fn(async () => false);
    const { redis, hash } = memoryRedis();
    hash.set(F('offer-expiry'), '3');
    const { processor, runtime } = processorFor(other, { handler, redis });
    await expect(processor(sweepTick(other, SWEEP_MS))).resolves.toEqual({ outcome: 'idle' });
    expect(handler).toHaveBeenCalledTimes(1);
    runtime.beginShutdown();
  });

  it('the wake job id every producer uses is one per dispatcher (a burst collapses into one run)', () => {
    expect((['email', 'push', 'realtime', 'statement', 'report-export'] as const).map(outboxDispatchWakeDedupId)).toEqual([
      'wake.email-dispatch', 'wake.push-dispatch', 'wake.realtime-outbox-publish', 'wake.shift-statement-dispatch', 'wake.report-export',
    ]);
  });
});

describe('idle-quiet B1: no Postgres query on the old poll cadence', () => {
  beforeEach(() => jest.useFakeTimers({ now: 0 }));
  afterEach(() => jest.useRealTimers());

  it('idle for 2 hours: zero queries in the first 4 min, then one sweep per scan at most every 5 min, backing off to every 40 min', async () => {
    const { redis } = memoryRedis();
    const queries: Record<string, jest.Mock> = {};
    const runtimes: WorkerRuntime[] = [];
    const timers: NodeJS.Timeout[] = [];
    for (const def of OUTBOX_DEFS) {
      const outbox = fakeOutbox();
      queries[def.jobName] = outbox.query;
      const { processor, runtime } = processorFor(def, { handler: outbox.handler, redis });
      runtimes.push(runtime);
      // The BullMQ job scheduler fires every interval (as the API registers it: intervalOf = 300 s under bullmq).
      timers.push(setInterval(() => void processor(sweepTick(def, Date.now())), SWEEP_MS));
    }
    const advance = async (ms: number) => {
      for (let t = 0; t < ms; t += 1_000) {
        await jest.advanceTimersByTimeAsync(1_000);
      }
    };
    await advance(4 * 60_000);
    // The old cadence would have run 120 (email / push / realtime at 2 s), 48 (statement at 5 s) and 16 (report export at
    // 15 s) queries by now — or 8 at the 30 s compose override.
    for (const def of OUTBOX_DEFS) expect([def.jobName, queries[def.jobName]!.mock.calls.length]).toEqual([def.jobName, 0]);
    await advance(2 * 60 * 60_000 - 4 * 60_000);
    // Ticks at 5, 10, ..., 120 min (24 ticks). Streak after each empty sweep: due slots 1, 2, 4, 8, 16, 24 → 6 sweeps.
    for (const def of OUTBOX_DEFS) expect([def.jobName, queries[def.jobName]!.mock.calls.length]).toEqual([def.jobName, 6]);
    timers.forEach(clearInterval);
    runtimes.forEach((r) => r.beginShutdown());
  });
});
