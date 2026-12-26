import { Queue } from 'bullmq';
import type Redis from 'ioredis';

import {
  OUTBOX_DISPATCH_INTERVAL_MODE_POLL_SECONDS,
  OUTBOX_DISPATCH_JOB_NAMES,
  OutboxDispatchWakeJob,
  outboxDispatchTargetOfJob,
  outboxDispatchWakeJob,
} from '@rab/server/engine/worker-shared/dispatch-wake/outbox-dispatch-wake';
import { ProducerRedisConnection } from '@rab/server/engine/worker-shared/queue-producer-connection';
import type { ScanQueueName } from './queue-registry';
import type { ScanJobDefinition } from './scan-jobs';

/**
 * Idle-quiet B1 — the Worker half of "outbox dispatch on enqueue-after-commit, long safety sweep".
 *
 * The five outbox dispatchers (email, push, realtime, shift statement, report export) are woken by a BullMQ job that the
 * producer adds AFTER its transaction commits (rab-server engine/worker-shared/dispatch-wake). Their job scheduler is only
 * the SAFETY SWEEP for a lost wake (a crash between commit and enqueue, Redis down): its base interval is the scan's
 * interval setting (300 s by default), and while consecutive sweeps find nothing it backs off — the sweep runs only on
 * every 2nd, 4th, then 8th tick (at most `OUTBOX_SWEEP_MAX_DOUBLINGS` doublings) — and resets to every tick as soon as a
 * run finds something. A tick that is not due returns BEFORE the scan lock, so it runs no SQL at all.
 *
 * Due ticks are aligned on the tick grid (`floor(tick / every) % 2^streak === 0`, `every` = the scheduler's real repeat
 * interval when the job carries it), not counted from the last run: the five sweeps share the default interval and so,
 * when they are all idle, run on the SAME ticks — the database is woken once for all five, not five times at five phases.
 * The grid is only a preference: a counter of consecutive not-due ticks (`<jobName>#skipped`) makes the tick after
 * 2^streak − 1 skipped ones due whatever its slot, so a tick cadence that never lands on an aligned slot (ticks every 2×
 * the assumed interval, from an odd slot) can never stop the sweep — it runs at least once every 2^streak ticks.
 *
 * The effective period is capped: `every × 2^streak ≤ OUTBOX_SWEEP_MAX_PERIOD_MS` (1 h), whatever the configured interval
 * (at the 3600 s maximum the sweep never backs off). The whole backoff hash is dropped when the Worker's Redis connection
 * (re)connects, so a Redis outage — when wakes may have been lost — is followed by a sweep at the base interval.
 *
 * The streak lives in Redis (`<scan prefix>:outbox-sweep-backoff`, one field per scan, a small integer), shared by every
 * replica of ONE deployment (two deployments on one Redis use different scan prefixes, so one never backs off the other).
 * Any Redis failure reading it fails OPEN: the sweep runs (delivery first).
 *
 * Perf step 7 (maintenance-window.ts): with a maintenance window (the business fallback interval, while planning is on)
 * that is a whole number of ticks, the TOP of the ladder is the window instead of the next doubling: 1, 2, 4 ticks, then
 * exactly the window's slots (300 s ticks in an 1800 s window: 300, 600, 1200, then 1800 s, on hh:00 and hh:30 UTC once the
 * scheduler is aligned on the epoch). The fully backed-off sweep therefore lands on the same instants as the fallback
 * tick and the maintenance scans, and a lost wake waits at most one window (30 min) instead of 8 ticks (40 min). A window
 * that is not a whole number of ticks keeps the doubling ladder exactly as before.
 */
export const OUTBOX_SWEEP_BACKOFF_KEY = 'rab:worker:outbox-sweep-backoff';
/** The backoff hash of the deployment whose scan queues live under `prefix`. */
export const outboxSweepBackoffKey = (prefix: string): string => `${prefix}:outbox-sweep-backoff`;
export const OUTBOX_SWEEP_BACKOFF_TTL_SECONDS = 7 * 24 * 60 * 60;
/** At most 2^3 = 8× the base interval between sweeps (default 300 s → 40 min). */
export const OUTBOX_SWEEP_MAX_DOUBLINGS = 3;
/** Never more than 1 h between two sweeps of one outbox, whatever the interval setting and the streak. */
export const OUTBOX_SWEEP_MAX_PERIOD_MS = 3_600_000;
/** The not-due-tick counter's field, next to the streak's (`<jobName>`) in the same hash. */
export const outboxSweepSkippedField = (def: Pick<ScanJobDefinition, 'jobName'>): string => `${def.jobName}#skipped`;

/** The doublings allowed at tick interval `everyMs`: at most `maxDoublings`, and `everyMs × 2^n ≤ OUTBOX_SWEEP_MAX_PERIOD_MS`. */
export function outboxSweepDoublingsCap(everyMs: number, maxDoublings: number = OUTBOX_SWEEP_MAX_DOUBLINGS): number {
  if (!(everyMs > 0) || !Number.isFinite(everyMs)) return 0;
  let n = 0;
  while (n < maxDoublings && everyMs * 2 ** (n + 1) <= OUTBOX_SWEEP_MAX_PERIOD_MS) n++;
  return n;
}

/**
 * Step 7: the window in ticks, or null when it cannot be used: none, shorter than one tick, not a whole number of ticks,
 * or LONGER than the B1 ladder's own maximum period (everyMs x 2^doublingsCap: security review L1 — a short tick such as
 * 60 s or an event-mode backstop, or a 3600 s window over 300 s ticks, keeps the B1 ladder, so the window never makes the
 * worst-case gap longer than before).
 */
function usableWindowTicks(everyMs: number, windowMs: number | null, maxDoublings: number = OUTBOX_SWEEP_MAX_DOUBLINGS): number | null {
  if (windowMs === null || !(everyMs > 0) || !Number.isInteger(windowMs) || windowMs < everyMs || windowMs % everyMs !== 0) return null;
  if (windowMs > everyMs * 2 ** outboxSweepDoublingsCap(everyMs, maxDoublings)) return null;
  return windowMs / everyMs;
}

/**
 * Step 7: the number of ticks between two sweeps at `streak`. Without a usable window: the doubling ladder, 2^streak (the
 * caller caps the streak with outboxSweepStreakCap). With one: 2^streak while that is still below the window, and the window
 * itself from the first streak that would reach it, or at the top of the ladder.
 */
export function outboxSweepPeriodTicks(streak: number, everyMs: number, windowMs: number | null, maxDoublings: number = OUTBOX_SWEEP_MAX_DOUBLINGS): number {
  const doubled = 2 ** streak;
  const windowTicks = usableWindowTicks(everyMs, windowMs, maxDoublings);
  if (windowTicks === null) return doubled;
  return doubled >= windowTicks || streak >= maxDoublings ? windowTicks : doubled;
}

/**
 * The highest streak that still changes the period at tick interval `everyMs`: without a usable window the doubling cap
 * (at most `maxDoublings`, and `everyMs × 2^n ≤ OUTBOX_SWEEP_MAX_PERIOD_MS`); with one, the first streak whose period is the
 * window (never above `maxDoublings`). The window is at most 3600 s (the fallback's bound), so the 1 h cap holds either way.
 */
export function outboxSweepStreakCap(everyMs: number, windowMs: number | null, maxDoublings: number = OUTBOX_SWEEP_MAX_DOUBLINGS): number {
  const windowTicks = usableWindowTicks(everyMs, windowMs, maxDoublings);
  if (windowTicks === null) return outboxSweepDoublingsCap(everyMs, maxDoublings);
  let n = 0;
  while (n < maxDoublings && 2 ** n < windowTicks) n++;
  return n;
}

/** The longest gap between two sweeps at tick interval `everyMs` (fully backed off). */
export const outboxSweepMaxPeriodMs = (everyMs: number, maxDoublings: number = OUTBOX_SWEEP_MAX_DOUBLINGS, windowMs: number | null = null): number =>
  everyMs * outboxSweepPeriodTicks(outboxSweepStreakCap(everyMs, windowMs, maxDoublings), everyMs, windowMs, maxDoublings);

/** True for the five outbox dispatch scans (woken by an enqueue; scheduler = safety sweep). */
export const isOutboxDispatchScan = (def: Pick<ScanJobDefinition, 'jobName'>): boolean => OUTBOX_DISPATCH_JOB_NAMES.has(def.jobName);

/** Interval mode only (nothing consumes a wake there): the outbox dispatchers keep their old short poll. */
export function intervalModeOutboxPollMs(def: Pick<ScanJobDefinition, 'jobName'>, configuredMs: number): number {
  const seconds = OUTBOX_DISPATCH_INTERVAL_MODE_POLL_SECONDS[def.jobName];
  return seconds === undefined ? configuredMs : Math.min(configuredMs, seconds * 1000);
}

/** The scan-run outcomes the backoff reacts to (rab-worker WorkerRuntime CycleOutcome, plus `backoff`). */
type RunOutcome = 'succeeded' | 'idle' | 'failed' | 'skipped-running' | 'skipped-locked' | 'skipped-shutdown' | 'disabled' | 'backoff';

export class OutboxSweepBackoff {
  constructor(
    private readonly redis: Pick<Redis, 'hget' | 'hmget' | 'multi'>,
    private readonly key: string = OUTBOX_SWEEP_BACKOFF_KEY,
    private readonly maxDoublings: number = OUTBOX_SWEEP_MAX_DOUBLINGS,
    /** Step 7: the maintenance window in ms (scheduler-plan.ts `maintenanceWindowMs`), or null: the doubling ladder only. */
    private readonly windowMs: number | null = null,
  ) {}

  /** The streak (consecutive empty sweeps, capped). Fails open: unreadable → 0 (sweep every tick). */
  async streakOf(def: Pick<ScanJobDefinition, 'jobName'>): Promise<number> {
    try {
      return this.streakFrom(await this.redis.hget(this.key, def.jobName));
    } catch {
      return 0;
    }
  }

  private streakFrom(raw: string | null | undefined): number {
    const n = raw === null || raw === undefined ? 0 : Number(raw);
    return Number.isInteger(n) && n > 0 ? Math.min(n, this.maxDoublings) : 0;
  }

  /**
   * Whether the scheduler tick at `tickAtMs` (the tick's scheduled time; ticks `everyMs` apart) runs the sweep. Due when
   * there is no streak, when the tick is on the grid of the streak's period (2^streak ticks, or the window: step 7), or when
   * period − 1 ticks in a row were not due. Fails open: an
   * unreadable state, or a not-due tick whose count cannot be written, runs the sweep.
   */
  async isDue(def: Pick<ScanJobDefinition, 'jobName'>, everyMs: number, tickAtMs: number): Promise<boolean> {
    const skippedField = outboxSweepSkippedField(def);
    let streak: number;
    let skipped: number;
    try {
      const [rawStreak, rawSkipped] = await this.redis.hmget(this.key, def.jobName, skippedField);
      streak = Math.min(this.streakFrom(rawStreak), outboxSweepStreakCap(everyMs, this.windowMs, this.maxDoublings));
      const k = rawSkipped === null || rawSkipped === undefined ? 0 : Number(rawSkipped);
      skipped = Number.isInteger(k) && k > 0 ? k : 0;
    } catch {
      return true;
    }
    if (streak === 0 || !Number.isFinite(tickAtMs)) return true;
    const period = outboxSweepPeriodTicks(streak, everyMs, this.windowMs, this.maxDoublings);
    if (period <= 1) return true;
    if (Math.floor(tickAtMs / everyMs) % period === 0 || skipped >= period - 1) {
      if (skipped > 0) {
        try {
          await this.redis.multi().hdel(this.key, skippedField).exec();
        } catch {
          // Best effort: a stale count only makes a later tick due sooner.
        }
      }
      return true;
    }
    try {
      await this.redis.multi().hincrby(this.key, skippedField, 1).expire(this.key, OUTBOX_SWEEP_BACKOFF_TTL_SECONDS).exec();
    } catch {
      return true;
    }
    return false;
  }

  /** Back to the base interval for every outbox (a Redis (re)connect: wakes may have been lost meanwhile). Never throws. */
  async resetAll(): Promise<void> {
    try {
      await this.redis.multi().del(this.key).exec();
    } catch {
      // Best effort.
    }
  }

  /**
   * After a run. Something found (`succeeded`) or a failure (retry soon) → back to every tick. An empty SWEEP → one more
   * doubling (capped). An empty wake run, a skipped run or a backoff tick changes nothing. Best effort, never throws.
   */
  async record(def: Pick<ScanJobDefinition, 'jobName'>, outcome: RunOutcome, trigger: 'sweep' | 'wake'): Promise<void> {
    try {
      if (outcome === 'succeeded' || outcome === 'failed') {
        await this.redis.multi().hdel(this.key, def.jobName, outboxSweepSkippedField(def)).exec();
        return;
      }
      if (outcome !== 'idle' || trigger !== 'sweep') return;
      const next = Math.min((await this.streakOf(def)) + 1, this.maxDoublings);
      await this.redis.multi().hset(this.key, def.jobName, next).expire(this.key, OUTBOX_SWEEP_BACKOFF_TTL_SECONDS).exec();
    } catch {
      // Best effort: an unrecorded streak only makes the next sweep run sooner.
    }
  }
}

/**
 * A wake that finds its scan already running (here or on another replica) must not be dropped: a row committed after the
 * running claim would otherwise wait for the safety sweep. It is re-delayed instead (BullMQ moveToDelayed; the dedup key
 * keeps pointing at it, so later wakes still collapse into it) — 1 s at first, growing with its age up to 10 s — and given
 * up after `WAKE_REDELAY_MAX_AGE_MS` (the safety sweep then covers it).
 */
export const WAKE_REDELAY_MIN_MS = 1_000;
export const WAKE_REDELAY_MAX_MS = 10_000;
export const WAKE_REDELAY_MAX_AGE_MS = 10 * 60_000;

/** The re-delay of a skipped wake created at `createdAtMs`, or `null` to give it up. */
export function wakeRedelayMs(createdAtMs: number, nowMs: number = Date.now()): number | null {
  const age = Number.isFinite(createdAtMs) ? Math.max(0, nowMs - createdAtMs) : 0;
  if (age > WAKE_REDELAY_MAX_AGE_MS) return null;
  return Math.min(WAKE_REDELAY_MAX_MS, Math.max(WAKE_REDELAY_MIN_MS, Math.floor(age / 2)));
}

/**
 * The Worker's own "run again now" wake (a run that hit its batch limit): the SAME job and deduplication key the producers
 * use, so it collapses with them — added while the run is still active, BullMQ creates it when the run finishes. Queues
 * are opened lazily on the scheduler's own connection and scan prefix.
 */
export interface ScanWakeProducer {
  wake(def: Pick<ScanJobDefinition, 'jobName'>): Promise<void>;
  close(): Promise<void>;
}

export function createScanWakeProducer(connection: Redis, prefix: string): ScanWakeProducer {
  const queues = new Map<ScanQueueName, Queue>();
  const add = async (job: OutboxDispatchWakeJob) => {
    let queue = queues.get(job.queue);
    if (!queue) {
      // ProducerRedisConnection: a wake queue closed during a Redis outage never leaks an unhandled 'error'.
      queue = new Queue(job.queue, { connection, prefix }, ProducerRedisConnection);
      queue.on('error', () => undefined);
      queues.set(job.queue, queue);
    }
    await queue.add(job.name, job.data, job.opts);
  };
  return {
    async wake(def) {
      const target = outboxDispatchTargetOfJob(def.jobName);
      if (target) await add(outboxDispatchWakeJob(target));
    },
    async close() {
      await Promise.all([...queues.values()].map((q) => q.close().catch(() => undefined)));
      queues.clear();
    },
  };
}
