import type Redis from 'ioredis';

import { EMAIL_QUEUE_NAME } from '../core-modules/email/email-queue.constants';
import { PUSH_QUEUE_NAME } from '../core-modules/push/push-queue.constants';
import { LEGACY_BULL_PREFIX, QueueName } from './queue-registry';
import { SHIFT_STATEMENT_QUEUE_NAME } from './shift-statement-queue.constants';

/**
 * Recruit §9 (owner, 26 Dec 2026; directive 1 Jan 2027 item 8): a FAIR job queue per organisation, the behaviour of Twenty's
 * `message-queue/drivers/fairness` (start-time fair queueing on BullMQ priorities), re-implemented — no Twenty code copied.
 *
 * Problem: every consumer queue is FIFO, so one organisation's burst (10,000 notification emails) delays every other
 * organisation's job added after it. BullMQ serves its `wait` list (priority 0) first and then the `prioritized` set by
 * LOWEST priority, FIFO within one priority (bullmq 5.81 `moveToActive-11.lua`). So each job of a fair queue gets a ticket
 * as its priority:
 *
 *   - Redis keeps, per fair queue, a virtual time `vtime` and a hash `clock[organisationId]`.
 *   - Enqueue (FAIR_TICKET_SCRIPT, atomic): `ticket = max(vtime, clock[org])`, then `clock[org] = ticket + 1`;
 *     priority = FAIR_TICKET_OFFSET + ticket, clamped to BullMQ's limit. A quiet organisation gets `ticket = vtime`, so
 *     its job runs next; a busy organisation's jobs keep their own order (FIFO within an organisation).
 *   - Job start (Worker, FAIR_DISPATCH_SCRIPT): `vtime = max(vtime, priority − FAIR_TICKET_OFFSET)`.
 *   - Idle reset: when the queue's wait / paused / prioritized / delayed / active are ALL empty and no ticket was handed out
 *     for FAIR_IDLE_RESET_GRACE_MS (measured on the Redis server's own clock, `TIME`, so producers' clocks never matter),
 *     no ticket is outstanding, so the enqueue script deletes `vtime` and the clocks first. Tickets therefore do not grow
 *     without bound in normal use, without rewriting BullMQ's internal sets (Twenty's rebase). A sustained backlog past the
 *     limit clamps: the clamped jobs run FIFO among themselves, nothing is lost; `fair:top` (the highest ticket handed out)
 *     lets the Admin Health card show it. Every fairness key expires after FAIR_KEY_TTL_MS without an enqueue.
 *   - Urgent lane (security emails, email-queue.service.ts URGENT_EMAIL_KINDS): priority URGENT_PRIORITY (1), strictly
 *     ahead of every fair ticket, no ticket allocated — within a per-organisation token bucket (URGENT_BUCKET_*, atomic
 *     FAIR_URGENT_SCRIPT). Over the bucket, or when the bucket cannot answer, the job takes the FAIR lane (a normal
 *     ticket), never urgent and never dropped: an admin looping password resets cannot jump every other tenant. Only jobs added with no priority at all (BullMQ's `wait` list: the
 *     fallback below, an old-version producer) are served before it.
 *   - `fair:enq` indexes each ticketed job id by its enqueue time, so the Health card can show the job that has REALLY
 *     waited longest (the `prioritized` head is the next job to run, not the oldest). Removed when the job starts; pruned.
 *
 * What it changes: only the ORDER in which already-queued jobs of DIFFERENT organisations start. What it keeps: jobIds and
 * their dedupe, attempts / backoff (a retried job keeps its priority), the outbox and its recovery, every consumer's re-read
 * under FORCE RLS and its compare-and-set, every deadline checked when the job runs. The keys hold organisation ids only
 * (the same identifiers the job payloads carry), never content.
 *
 * Fail open, on purpose (never a lost or refused job): if the ticket cannot be allocated (script error, unexpected reply)
 * the job is added with NO priority — BullMQ's plain FIFO of today — and a throttled warning is reported. A Redis outage
 * still fails the publish exactly as before (the caller's `boundedPublish`; the outbox row is durable).
 *
 * BullMQ version notes (bullmq 6 lane): relies on the `priority` job option, `job.priority`, PRIORITY_LIMIT (2^21 − 1,
 * pinned by fair-queue.spec.ts against the installed bullmq) and BullMQ's `<prefix>:<queue>:wait|paused|prioritized|
 * delayed|active` key names (also read by the Admin Health indicator). All exist in bullmq 5.x and 6.x.
 */

/** The queues whose jobs are fair-queued by organisation: the Worker-dispatched outbox queues (email, push, statements). */
export const FAIR_QUEUES: ReadonlySet<QueueName> = new Set<QueueName>([EMAIL_QUEUE_NAME, PUSH_QUEUE_NAME, SHIFT_STATEMENT_QUEUE_NAME]);

export const isFairQueue = (queue: string): boolean => FAIR_QUEUES.has(queue as QueueName);

/** BullMQ's highest priority value (bullmq `PRIORITY_LIMIT`, 2^21 − 1); a larger value is refused by `Queue.add`. */
export const BULLMQ_MAX_PRIORITY = 2 ** 21 - 1;

/** Fair tickets start at priority 2 (1 = the urgent lane; 0 = no priority = BullMQ's `wait` list, served first). */
export const FAIR_TICKET_OFFSET = 2;

/** The urgent lane's priority: strictly ahead of every fair ticket (>= FAIR_TICKET_OFFSET), FIFO among urgent jobs. */
export const URGENT_PRIORITY = 1;

/** Per organisation and fair queue, at most this many urgent jobs per URGENT_BUCKET_WINDOW_MS (token bucket, smooth refill). */
export const URGENT_BUCKET_CAPACITY = 30;
export const URGENT_BUCKET_WINDOW_MS = 60_000;

/** The highest fair ticket before the clamp (priority = offset + ticket <= BULLMQ_MAX_PRIORITY). */
export const FAIR_TICKET_CAP = BULLMQ_MAX_PRIORITY - FAIR_TICKET_OFFSET;

/** The fairness keys expire one day after the last enqueue on the queue (an idle queue leaves nothing behind). */
export const FAIR_KEY_TTL_MS = 24 * 60 * 60 * 1000;

/** A failed allocation is reported at most once per this window per allocator (a broken script must not flood logs). */
export const FAIR_FALLBACK_REPORT_MS = 60_000;

/** The ticket → BullMQ priority mapping (integer, clamped to [FAIR_TICKET_OFFSET, BULLMQ_MAX_PRIORITY]). */
export function fairPriorityOf(ticket: number): number {
  const t = Number.isFinite(ticket) ? Math.max(0, Math.trunc(ticket)) : 0;
  return Math.min(BULLMQ_MAX_PRIORITY, FAIR_TICKET_OFFSET + t);
}

/** The Redis keys of one fair queue: BullMQ's own state keys (read-only here) and the two fairness keys. */
export function fairQueueKeys(queue: string, prefix: string = LEGACY_BULL_PREFIX) {
  const key = (suffix: string) => `${prefix}:${queue}:${suffix}`;
  return {
    vtime: key('fair:vtime'),
    clocks: key('fair:clock'),
    wait: key('wait'),
    paused: key('paused'),
    prioritized: key('prioritized'),
    delayed: key('delayed'),
    active: key('active'),
    lastTicketAt: key('fair:last'),
    top: key('fair:top'),
    enqueued: key('fair:enq'),
  };
}

/** The urgent token bucket of one organisation on one fair queue (a hash: tokens, ts; expires after two idle windows). */
export const urgentBucketKey = (queue: string, organisationId: string, prefix: string = LEGACY_BULL_PREFIX): string =>
  `${prefix}:${queue}:fair:urgent:${organisationId}`;

/**
 * KEYS: the organisation's bucket. ARGV: capacity, windowMs. Returns 1 (urgent admitted, one token taken) or 0 (over the
 * cap). Refill is continuous (capacity per window) on the Redis server's clock (TIME); a clock going back never refills.
 */
export const FAIR_URGENT_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local cap = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local v = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(v[1]) or cap
local ts = tonumber(v[2]) or now
if now > ts then
  tokens = math.min(cap, tokens + (now - ts) * cap / window)
  ts = now
end
local ok = 0
if tokens >= 1 then
  tokens = tokens - 1
  ok = 1
end
redis.call('HSET', KEYS[1], 'tokens', string.format('%.6f', tokens), 'ts', string.format('%.0f', ts))
redis.call('PEXPIRE', KEYS[1], window * 2)
return ok
`;

/**
 * An idle reset also needs this long without any ticket on the queue: tickets handed out moments ago may still be on their
 * way to `Queue.add` (a burst of concurrent publishes onto an empty queue), and resetting under them would let their old
 * tickets land behind newer ones. Longer than a bounded publish (QUEUE_PUBLISH_TIMEOUT_MS).
 */
export const FAIR_IDLE_RESET_GRACE_MS = 10_000;

/**
 * KEYS: vtime, clocks, wait, paused, prioritized, delayed, active, lastTicketAt, top, enqueued.
 * ARGV: organisationId, ttlMs, graceMs, jobId ('' = none). Returns the ticket.
 *
 *  1. `now` is the Redis server's clock (TIME), never a producer's; `lastTicketAt` only moves forward (max).
 *  2. Idle reset: nothing outstanding and no ticket for graceMs → delete vtime, clocks, top and the index.
 *  3. Prune up to 3 index entries older than graceMs whose job is no longer prioritized or delayed (started, removed, or
 *     never added); younger entries may still be on their way to `Queue.add`.
 *  4. The ticket, the organisation's next clock, `top`, and the job's index entry (NX: a duplicate jobId keeps the first).
 *
 * `paused` is only ever one more "not empty" signal: bullmq 6 keeps a paused queue's jobs in `wait`, still correct.
 */
export const FAIR_TICKET_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local last = tonumber(redis.call('GET', KEYS[8]) or '0') or 0
local grace = tonumber(ARGV[3]) or 0
if now - last > grace and redis.call('LLEN', KEYS[3]) == 0 and redis.call('LLEN', KEYS[4]) == 0
  and redis.call('ZCARD', KEYS[5]) == 0 and redis.call('ZCARD', KEYS[6]) == 0 and redis.call('LLEN', KEYS[7]) == 0 then
  redis.call('DEL', KEYS[1], KEYS[2], KEYS[9], KEYS[10])
end
if now > last then last = now end
-- '%.0f', not '%d': a millisecond time does not fit a 32-bit C long (Lua 5.1 '%d' on some builds).
redis.call('SET', KEYS[8], string.format('%.0f', last), 'PX', ARGV[2])
local stale = redis.call('ZRANGEBYSCORE', KEYS[10], '-inf', now - grace, 'LIMIT', 0, 3)
for _, id in ipairs(stale) do
  if not redis.call('ZSCORE', KEYS[5], id) and not redis.call('ZSCORE', KEYS[6], id) then
    redis.call('ZREM', KEYS[10], id)
  end
end
local vtime = tonumber(redis.call('GET', KEYS[1]) or '0') or 0
local clock = tonumber(redis.call('HGET', KEYS[2], ARGV[1]) or '0') or 0
local ticket = vtime
if clock > ticket then ticket = clock end
redis.call('HSET', KEYS[2], ARGV[1], string.format('%d', ticket + 1))
redis.call('PEXPIRE', KEYS[2], ARGV[2])
redis.call('SET', KEYS[1], string.format('%d', vtime), 'PX', ARGV[2])
local top = tonumber(redis.call('GET', KEYS[9]) or '-1') or -1
if ticket > top then top = ticket end
redis.call('SET', KEYS[9], string.format('%d', top), 'PX', ARGV[2])
if ARGV[4] ~= '' then
  redis.call('ZADD', KEYS[10], 'NX', now, ARGV[4])
  redis.call('PEXPIRE', KEYS[10], ARGV[2])
end
return ticket
`;

/** KEYS: vtime, enqueued. ARGV: the started job's ticket, ttlMs, jobId ('' = none). Moves the virtual time forward only. */
export const FAIR_DISPATCH_SCRIPT = `
local vtime = tonumber(redis.call('GET', KEYS[1]) or '0') or 0
local ticket = tonumber(ARGV[1]) or 0
if ticket > vtime then
  redis.call('SET', KEYS[1], string.format('%d', ticket), 'PX', ARGV[2])
end
if ARGV[3] ~= '' then redis.call('ZREM', KEYS[2], ARGV[3]) end
return 0
`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The Redis surface the allocator and the recorder use: one `eval` (no write outside the two fairness keys). */
export type FairRedis = Pick<Redis, 'eval'> & Partial<Pick<Redis, 'status'>>;

export interface FairPriorityAllocator {
  /**
   * The BullMQ priority for the next job of `organisationId` on `queue` (`jobId`, when given, is indexed for the Health
   * card's oldest-waiting age); `undefined` = add it without a priority. Never rejects.
   */
  priorityFor(queue: string, organisationId: string, jobId?: string): Promise<number | undefined>;
  /**
   * Whether an URGENT job of `organisationId` may take the urgent lane now (takes one token of its bucket). `false` when over
   * the cap or when the bucket cannot answer (fail to fairness, never to urgent). Never rejects. Absent = never urgent.
   */
  admitUrgent?(queue: string, organisationId: string): Promise<boolean>;
}

/** Allocates fair tickets on the producer's own connection (the Redis that holds the queue). */
export class RedisFairPriorityAllocator implements FairPriorityAllocator {
  private lastReportAt = -Infinity;

  constructor(
    private readonly client: FairRedis,
    private readonly onFallback: (queue: string, reason: string) => void = () => undefined,
    private readonly now: () => number = Date.now,
    /** The queue's BullMQ prefix: always `bull` (the fair queues are legacy-prefix consumers); a spec passes its own. */
    private readonly prefix: string = LEGACY_BULL_PREFIX,
    /** The idle-reset grace (FAIR_IDLE_RESET_GRACE_MS); a spec passes a short one. */
    private readonly idleResetGraceMs: number = FAIR_IDLE_RESET_GRACE_MS,
  ) {}

  async priorityFor(queue: string, organisationId: string, jobId?: string): Promise<number | undefined> {
    if (!isFairQueue(queue) || !UUID.test(organisationId)) return undefined;
    const k = fairQueueKeys(queue, this.prefix);
    try {
      const raw = await this.client.eval(
        FAIR_TICKET_SCRIPT,
        10,
        k.vtime,
        k.clocks,
        k.wait,
        k.paused,
        k.prioritized,
        k.delayed,
        k.active,
        k.lastTicketAt,
        k.top,
        k.enqueued,
        organisationId,
        FAIR_KEY_TTL_MS,
        this.idleResetGraceMs,
        typeof jobId === 'string' ? jobId : '',
      );
      const ticket = Number(raw);
      if (!Number.isInteger(ticket) || ticket < 0) throw new Error('unexpected ticket reply');
      return fairPriorityOf(ticket);
    } catch (error) {
      this.report(queue, (error as Error)?.message ?? String(error));
      return undefined;
    }
  }

  async admitUrgent(queue: string, organisationId: string): Promise<boolean> {
    if (!isFairQueue(queue) || !UUID.test(organisationId)) return false;
    try {
      const raw = await this.client.eval(FAIR_URGENT_SCRIPT, 1, urgentBucketKey(queue, organisationId, this.prefix), URGENT_BUCKET_CAPACITY, URGENT_BUCKET_WINDOW_MS);
      return Number(raw) === 1;
    } catch (error) {
      this.report(queue, (error as Error)?.message ?? String(error));
      return false;
    }
  }

  private report(queue: string, reason: string): void {
    const at = this.now();
    if (at - this.lastReportAt < FAIR_FALLBACK_REPORT_MS) return;
    this.lastReportAt = at;
    // The reason is an error message (no payload, no organisation id).
    this.onFallback(queue, reason.slice(0, 200));
  }
}

/**
 * The Worker side: when a job of a fair queue starts, move the queue's virtual time to its ticket. Best effort and never
 * awaited by the job: skipped when the connection is not ready (the Worker's blocking connection would otherwise queue the
 * command offline during an outage), and a failure is swallowed — a lagging `vtime` only gives newcomers slightly earlier
 * tickets. Jobs with no fair priority (0, or below the offset) record nothing.
 */
export function createFairDispatchRecorder(
  client: FairRedis,
  prefix: string = LEGACY_BULL_PREFIX,
): (queue: string, priority: number | undefined, jobId?: string) => void {
  return (queue, priority, jobId) => {
    if (!isFairQueue(queue) || typeof priority !== 'number' || !Number.isInteger(priority) || priority < FAIR_TICKET_OFFSET) return;
    if (client.status !== undefined && client.status !== 'ready') return;
    try {
      const k = fairQueueKeys(queue, prefix);
      client.eval(FAIR_DISPATCH_SCRIPT, 2, k.vtime, k.enqueued, priority - FAIR_TICKET_OFFSET, FAIR_KEY_TTL_MS, typeof jobId === 'string' ? jobId : '').catch(() => undefined);
    } catch {
      // A synchronous throw from the client (closed connection) is ignored the same way.
    }
  };
}
