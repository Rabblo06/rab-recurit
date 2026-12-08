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
 * Due ticks are aligned on the tick grid (`floor(tick / interval) % 2^streak === 0`), not counted from the last run: the
 * five sweeps share the default interval and so, when they are all idle, run on the SAME ticks — the database is woken
 * once for all five, not five times at five phases.
 *
 * The streak lives in Redis (`<scan prefix>:outbox-sweep-backoff`, one field per scan, a small integer), shared by every
 * replica of ONE deployment (two deployments on one Redis use different scan prefixes, so one never backs off the other).
 * Any Redis failure reading it fails OPEN: the sweep runs (delivery first).
 */
export const OUTBOX_SWEEP_BACKOFF_KEY = 'rab:worker:outbox-sweep-backoff';
/** The backoff hash of the deployment whose scan queues live under `prefix`. */
export const outboxSweepBackoffKey = (prefix: string): string => `${prefix}:outbox-sweep-backoff`;
export const OUTBOX_SWEEP_BACKOFF_TTL_SECONDS = 7 * 24 * 60 * 60;
/** At most 2^3 = 8× the base interval between sweeps (default 300 s → 40 min). */
export const OUTBOX_SWEEP_MAX_DOUBLINGS = 3;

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
    private readonly redis: Pick<Redis, 'hget' | 'multi'>,
    private readonly key: string = OUTBOX_SWEEP_BACKOFF_KEY,
    private readonly maxDoublings: number = OUTBOX_SWEEP_MAX_DOUBLINGS,
  ) {}

  /** The streak (consecutive empty sweeps, capped). Fails open: unreadable → 0 (sweep every tick). */
  async streakOf(def: Pick<ScanJobDefinition, 'jobName'>): Promise<number> {
    try {
      const raw = await this.redis.hget(this.key, def.jobName);
      const n = raw === null || raw === undefined ? 0 : Number(raw);
      return Number.isInteger(n) && n > 0 ? Math.min(n, this.maxDoublings) : 0;
    } catch {
      return 0;
    }
  }

  /** Whether the scheduler tick at `tickAtMs` (the tick's scheduled time) runs the sweep. Fails open. */
  async isDue(def: Pick<ScanJobDefinition, 'jobName'>, intervalMs: number, tickAtMs: number): Promise<boolean> {
    const streak = await this.streakOf(def);
    if (streak === 0 || !(intervalMs > 0) || !Number.isFinite(tickAtMs)) return true;
    const slot = Math.floor(tickAtMs / intervalMs);
    return slot % 2 ** streak === 0;
  }

  /**
   * After a run. Something found (`succeeded`) or a failure (retry soon) → back to every tick. An empty SWEEP → one more
   * doubling (capped). An empty wake run, a skipped run or a backoff tick changes nothing. Best effort, never throws.
   */
  async record(def: Pick<ScanJobDefinition, 'jobName'>, outcome: RunOutcome, trigger: 'sweep' | 'wake'): Promise<void> {
    try {
      if (outcome === 'succeeded' || outcome === 'failed') {
        await this.redis.multi().hdel(this.key, def.jobName).exec();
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
