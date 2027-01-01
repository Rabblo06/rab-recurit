import type { AdminHealthCard } from '../admin-health.service';
import type { HealthRedisReader } from './health-redis-reader';
import { FAIR_TICKET_CAP, fairQueueKeys, isFairQueue } from '../../../worker-shared/fair-queue';

/**
 * Phase X Part 2, X2.4 — the Worker indicator. Twenty: `admin-panel/indicators/worker.health.ts:25-166` (up when a
 * worker is alive; per queue the waiting, active, delayed and failed counts). Crewflow's "alive" signal is the Worker's
 * heartbeat key (Twenty asks BullMQ for connected workers; Crewflow already has a heartbeat with a TTL, kept as the
 * status source, unchanged). The queue counts are read with plain read-only commands on BullMQ's own keys — `LLEN` of
 * the `wait` / `paused` / `active` lists and `ZCARD` of the `prioritized` / `delayed` / `failed` sets — instead of
 * BullMQ's `getJobCounts` script, so the read path provably issues no write (no Lua, no `CLIENT SETNAME` from a new
 * Queue connection). Per queue, waiting = wait + paused, as BullMQ's `getWaitingCount` counts it, and prioritized jobs are
 * shown separately, as the queue table below the cards shows them; the headline total counts both (recruit §9: a fair
 * queue's whole backlog is prioritized, so "0 waiting" would hide it).
 *
 * Counts never change the status (Twenty's per-queue failure rate needs BullMQ metrics, shown in the queue chart
 * below the cards); they are shown for the operator.
 */
export interface HealthQueueRef {
  name: string;
  prefix: string;
}

export interface QueueCounts {
  failed: number;
  waiting: number;
  prioritized: number;
  active: number;
  delayed: number;
}

/** How many entries of a fair queue's enqueue-time index are checked for one still waiting (bounded read). */
export const FAIR_INDEX_PROBE = 10;

/**
 * Step 6: the age in seconds of the oldest job waiting in a queue (null when nothing waits or the job hash has no
 * timestamp). BullMQ pushes a new job on the LEFT of `wait` (LPUSH, FIFO) and its Workers take from the RIGHT, so the oldest
 * waiting job id is `LINDEX wait -1` (or `paused -1` when the queue is paused); its `timestamp` field is the enqueue time in
 * ms. A job that is taken between two reads is simply not reported.
 *
 * Recruit §9: on a fair queue (email, push, statements) jobs wait in the `prioritized` set, ordered by ticket, so its head
 * is the NEXT job to run, not the oldest. The producers index every ticketed job by enqueue time (`fair:enq`); the first of
 * its FAIR_INDEX_PROBE oldest entries still in `prioritized` (ZSCORE) is the oldest ticketed job. The `prioritized` head
 * (urgent jobs, and jobs of an old producer that did not index) and the `wait` tail are read too; the oldest of the three
 * is reported. All reads are read-only and bounded (at most 2 LINDEX, 2 ZRANGE, 10 ZSCORE and 3 HGET per queue).
 */
export async function oldestWaitingAgeSeconds(client: HealthRedisReader, queue: HealthQueueRef, nowMs: number): Promise<number | null> {
  const key = (suffix: string) => `${queue.prefix}:${queue.name}:${suffix}`;
  const ageOf = async (id: string | null | undefined): Promise<number | null> => {
    if (!id) return null;
    const timestamp = Number(await client.hget(key(id), 'timestamp'));
    if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
    return Math.max(0, Math.round((nowMs - timestamp) / 1000));
  };
  const ages: Array<number | null> = [await ageOf((await client.lindex(key('wait'), -1)) ?? (await client.lindex(key('paused'), -1)))];
  const [nextPrioritized] = await client.zrange(key('prioritized'), 0, 0);
  ages.push(await ageOf(nextPrioritized));
  if (nextPrioritized && isFairQueue(queue.name)) {
    for (const id of await client.zrange(fairQueueKeys(queue.name, queue.prefix).enqueued, 0, FAIR_INDEX_PROBE - 1)) {
      if (id === nextPrioritized) break; // already read
      if ((await client.zscore(key('prioritized'), id)) !== null) {
        ages.push(await ageOf(id));
        break;
      }
    }
  }
  return ages.reduce<number | null>((max, a) => (a !== null && (max === null || a > max) ? a : max), null);
}

/** Recruit §9 (security review of #642, L5): the highest fair ticket handed out on a fair queue (null = none / not fair). */
export async function fairTopTicket(client: HealthRedisReader, queue: HealthQueueRef): Promise<number | null> {
  if (!isFairQueue(queue.name)) return null;
  const raw = await client.get(fairQueueKeys(queue.name, queue.prefix).top);
  const top = raw === null || raw === '' ? NaN : Number(raw);
  return Number.isInteger(top) && top >= 0 ? top : null;
}

/** Seconds as a short operator-facing duration. */
export function formatAge(seconds: number): string {
  if (seconds < 120) return `${seconds} s`;
  if (seconds < 7_200) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 3_600)} h`;
}

export async function readQueueCounts(client: HealthRedisReader, queue: HealthQueueRef): Promise<QueueCounts> {
  const key = (suffix: string) => `${queue.prefix}:${queue.name}:${suffix}`;
  const [wait, paused, prioritized, active, delayed, failed] = await Promise.all([
    client.llen(key('wait')),
    client.llen(key('paused')),
    client.zcard(key('prioritized')),
    client.llen(key('active')),
    client.zcard(key('delayed')),
    client.zcard(key('failed')),
  ]);
  return { failed: Number(failed), waiting: Number(wait) + Number(paused), prioritized: Number(prioritized), active: Number(active), delayed: Number(delayed) };
}

/** Heartbeat age in seconds from a `Date.now()` value stored as text; null when missing or not a number. */
export function heartbeatAgeSeconds(value: string | null, nowMs: number): number | null {
  const at = Number(value);
  if (!value || !Number.isFinite(at)) return null;
  return Math.max(0, Math.round((nowMs - at) / 1000));
}

export async function workerIndicator(
  client: HealthRedisReader,
  input: {
    heartbeatKey: string;
    heartbeatTtlSeconds: number;
    queues: readonly HealthQueueRef[];
    nowMs?: () => number;
    /** Step 6: the BullMQ Redis (REDIS_QUEUE_URL) the queue keys are read from; the heartbeat stays in `client` (REDIS_URL). */
    queueClient?: HealthRedisReader;
  },
): Promise<AdminHealthCard> {
  const now = (input.nowMs ?? Date.now)();
  const queueClient = input.queueClient ?? client;
  const [beat, counts, oldest, tops] = await Promise.all([
    client.get(input.heartbeatKey),
    Promise.all(input.queues.map((q) => readQueueCounts(queueClient, q))),
    Promise.all(input.queues.map((q) => oldestWaitingAgeSeconds(queueClient, q, now))),
    Promise.all(input.queues.map((q) => fairTopTicket(queueClient, q))),
  ]);
  const age = heartbeatAgeSeconds(beat, now);
  const totals = counts.reduce((t, c) => ({ failed: t.failed + c.failed, waiting: t.waiting + c.waiting + c.prioritized }), { failed: 0, waiting: 0 });
  // At the cap, new tickets clamp: the clamped jobs run FIFO among themselves (no longer fair) until the queue is idle.
  const capped = input.queues.filter((_, i) => tops[i] !== null && tops[i]! >= FAIR_TICKET_CAP).map((q) => q.name);
  const oldestOverall = oldest.reduce<number | null>((max, a) => (a !== null && (max === null || a > max) ? a : max), null);
  const queueText = `${totals.failed} failed · ${totals.waiting} waiting across ${input.queues.length} queue${input.queues.length === 1 ? '' : 's'}${
    oldestOverall !== null ? ` · oldest waiting ${formatAge(oldestOverall)}` : ''
  }${capped.length ? ` · fair queue ticket cap reached (${capped.join(', ')}): FIFO until idle` : ''}`;
  const facts = [
    { label: 'Heartbeat', value: age === null ? 'Not seen' : `${age} s ago${age > input.heartbeatTtlSeconds ? ' (stale)' : ''}` },
    { label: 'Oldest waiting job', value: oldestOverall === null ? 'None waiting' : formatAge(oldestOverall) },
    ...input.queues.map((q, i) => ({
      label: q.name,
      value: `${counts[i]!.failed} failed · ${counts[i]!.waiting} waiting · ${counts[i]!.prioritized} prioritized · ${counts[i]!.active} active · ${counts[i]!.delayed} delayed${
        oldest[i] !== null ? ` · oldest waiting ${formatAge(oldest[i]!)}` : ''
      }`,
    })),
    ...input.queues.flatMap((q, i) =>
      tops[i] === null
        ? []
        : [
            {
              label: `${q.name} fair tickets`,
              value: `${tops[i]!.toLocaleString('en-GB')} of ${FAIR_TICKET_CAP.toLocaleString('en-GB')} used${tops[i]! >= FAIR_TICKET_CAP ? ' (cap reached: FIFO until the queue is idle)' : ''}`,
            },
          ],
    ),
  ];
  if (age === null) return { key: 'worker', status: 'unavailable', detail: `No worker heartbeat seen. · ${queueText}`, latencyMs: null, facts };
  const stale = age > input.heartbeatTtlSeconds;
  return { key: 'worker', status: stale ? 'degraded' : 'healthy', detail: `Heartbeat ${age} s ago${stale ? ' (stale)' : ''} · ${queueText}`, latencyMs: null, facts };
}
