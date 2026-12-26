import { scanJobTemplate } from '../queue-enqueue';
import { BullmqJobOptions, SCAN_JOB_DATA, SCAN_QUEUES, ScanQueueName } from '../queue-registry';

/**
 * Idle-quiet B1: the outbox dispatchers run when a producer ENQUEUES a wake after its transaction commits, instead of
 * polling Postgres every 2 / 15 / 30 s. This file is the PURE half (no Nest, no Redis): which scan job each outbox wakes
 * and the exact BullMQ job a wake is. Shared by the API/Worker producer (outbox-dispatch-wake.service.ts), the payroll
 * statement wake (statement-wake/) and the Worker's own follow-up wakes (rab-worker core/scheduler/outbox-sweep.ts), so
 * every wake of one outbox collapses into the same deduplication key whoever added it.
 *
 * A wake is the scan queue's own scheduler job (the unchanged dispatcher, under the Worker's overlap guard and
 * cross-replica scan lock) with:
 *  - the scheduler's metadata-only payload `{ v: 1 }` and the `system` scope: NO organisation, row or user id, and never
 *    row contents, reaches Redis (the dispatcher re-reads every due row under each organisation's RLS context);
 *  - NO jobId: BullMQ mints one (scan queues keep completed jobs for 1 h, so a fixed id would swallow later wakes);
 *  - BullMQ deduplication `{ id: 'wake.<jobName>', keepLastIfActive: true }`: while a wake waits, every further wake of
 *    that outbox is dropped (the waiting run will see every row already committed, because a wake is only added after
 *    its commit); while a wake RUNS, further wakes collapse into exactly ONE follow-up job that BullMQ creates when the
 *    running one finishes, so a row committed after the running claim is never left for the safety sweep. A burst of N
 *    writes therefore costs at most two dispatcher runs;
 *  - a short delay (`OUTBOX_DISPATCH_WAKE_COALESCE_MS`) so the writes of one burst share the first run.
 * The Worker tells a wake from a scheduler tick by `repeatJobKey` (set by BullMQ only on job-scheduler jobs).
 */
export type OutboxDispatchTarget = 'email' | 'push' | 'realtime' | 'statement' | 'report-export';

export interface OutboxDispatchTargetDefinition {
  readonly queue: ScanQueueName;
  /** The scan job (rab-worker scan-jobs.ts) that dispatches this outbox. */
  readonly jobName: 'email-dispatch' | 'push-dispatch' | 'realtime-outbox-publish' | 'shift-statement-dispatch' | 'report-export';
}

export const OUTBOX_DISPATCH_TARGETS: Readonly<Record<OutboxDispatchTarget, OutboxDispatchTargetDefinition>> = Object.freeze({
  email: Object.freeze({ queue: SCAN_QUEUES.email, jobName: 'email-dispatch' as const }),
  push: Object.freeze({ queue: SCAN_QUEUES.push, jobName: 'push-dispatch' as const }),
  realtime: Object.freeze({ queue: SCAN_QUEUES.realtime, jobName: 'realtime-outbox-publish' as const }),
  statement: Object.freeze({ queue: SCAN_QUEUES.reports, jobName: 'shift-statement-dispatch' as const }),
  'report-export': Object.freeze({ queue: SCAN_QUEUES.reports, jobName: 'report-export' as const }),
});

/** The five scan job names an enqueue wakes (and whose scheduler is only the long safety sweep). */
export const OUTBOX_DISPATCH_JOB_NAMES: ReadonlySet<string> = new Set(Object.values(OUTBOX_DISPATCH_TARGETS).map((t) => t.jobName));

export function outboxDispatchTargetOfJob(jobName: string): OutboxDispatchTarget | null {
  for (const [target, def] of Object.entries(OUTBOX_DISPATCH_TARGETS)) if (def.jobName === jobName) return target as OutboxDispatchTarget;
  return null;
}

/** Delay of an ordinary wake: the writes of one burst share one run. Well inside the 1–2 s latency budget. */
export const OUTBOX_DISPATCH_WAKE_COALESCE_MS = 500;
/** A later wake (a known retry / expiry time) is bucketed: every wake due in the same bucket is one job. */
export const OUTBOX_DISPATCH_LATER_BUCKET_MS = 5_000;
/** Buckets of later wakes due more than this far ahead are a minute wide (e.g. a report file's 24 h expiry). */
export const OUTBOX_DISPATCH_LATER_COARSE_AFTER_MS = 10 * 60_000;
export const OUTBOX_DISPATCH_LATER_COARSE_BUCKET_MS = 60_000;

export interface OutboxDispatchWakeJob {
  readonly queue: ScanQueueName;
  readonly name: string;
  readonly data: { v: number };
  readonly opts: BullmqJobOptions & {
    delay: number;
    deduplication: { id: string; keepLastIfActive?: true; ttl?: number };
  };
}

export const outboxDispatchWakeDedupId = (target: OutboxDispatchTarget): string => `wake.${OUTBOX_DISPATCH_TARGETS[target].jobName}`;

/** The ordinary wake of `target` (after a commit, or a Worker follow-up "run again now"). Validated against the queue registry. */
export function outboxDispatchWakeJob(target: OutboxDispatchTarget): OutboxDispatchWakeJob {
  const def = OUTBOX_DISPATCH_TARGETS[target];
  if (!def) throw new Error('unknown outbox dispatch target');
  // Validated before Redis: a registered scan job name, the system scope, the metadata-only payload.
  const template = scanJobTemplate(def.queue, def.jobName as never, { kind: 'system' }, { ...SCAN_JOB_DATA });
  return {
    queue: def.queue,
    name: template.name,
    data: template.data,
    opts: { ...template.opts, delay: OUTBOX_DISPATCH_WAKE_COALESCE_MS, deduplication: { id: outboxDispatchWakeDedupId(target), keepLastIfActive: true } },
  };
}

/**
 * A wake at a KNOWN later time — the Worker's own retry / lease / expiry follow-ups (a realtime retry 15 s out, a failed
 * statement's back-off, a report file's deletion time), which the old 2–30 s polls used to pick up. Rounded UP to its
 * bucket end, deduplicated per bucket with its own key (so it never holds back the ordinary wake's key), and the key
 * expires after the bucket. A due time already reached is an ordinary wake.
 */
export function outboxDispatchWakeLaterJob(target: OutboxDispatchTarget, dueAtMs: number, nowMs: number = Date.now()): OutboxDispatchWakeJob {
  if (!Number.isFinite(dueAtMs) || dueAtMs <= nowMs + OUTBOX_DISPATCH_WAKE_COALESCE_MS) return outboxDispatchWakeJob(target);
  const base = outboxDispatchWakeJob(target);
  const bucketMs = dueAtMs - nowMs > OUTBOX_DISPATCH_LATER_COARSE_AFTER_MS ? OUTBOX_DISPATCH_LATER_COARSE_BUCKET_MS : OUTBOX_DISPATCH_LATER_BUCKET_MS;
  const bucketEnd = Math.ceil(dueAtMs / bucketMs) * bucketMs;
  const delay = bucketEnd - nowMs;
  return {
    ...base,
    opts: { ...base.opts, delay, deduplication: { id: `${outboxDispatchWakeDedupId(target)}.at.${bucketEnd}`, ttl: delay + bucketMs } },
  };
}

/**
 * Idle-quiet B1: the outbox dispatchers' poll in WORKER_SCHEDULER=interval (development / test only), where no Worker
 * consumes the enqueue wakes — exactly their pre-B1 default cadences. Interval mode uses min(configured, this), so a
 * development stack keeps delivering within seconds; production (bullmq) uses the configured safety sweep.
 */
export const OUTBOX_DISPATCH_INTERVAL_MODE_POLL_SECONDS: Readonly<Record<string, number>> = Object.freeze({
  'email-dispatch': 2,
  'push-dispatch': 2,
  'realtime-outbox-publish': 2,
  'shift-statement-dispatch': 5,
  'report-export': 15,
});
