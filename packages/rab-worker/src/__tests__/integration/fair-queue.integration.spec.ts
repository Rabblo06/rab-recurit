import 'reflect-metadata';
import { Job, Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { randomBytes, randomUUID } from 'node:crypto';

import {
  createFairDispatchRecorder,
  FairPriorityAllocator,
  fairQueueKeys,
  RedisFairPriorityAllocator,
  URGENT_BUCKET_CAPACITY,
  URGENT_PRIORITY,
} from '@rab/server/engine/worker-shared/fair-queue';
import { oldestWaitingAgeSeconds } from '@rab/server/engine/core-modules/platform-admin/indicators/worker.indicator';
import { enqueueRegisteredJob, registeredJob } from '@rab/server/engine/worker-shared/queue-enqueue';
import { EMAIL_QUEUE_JOB_NAME, EMAIL_QUEUE_NAME } from '@rab/server/engine/core-modules/email/email-queue.constants';
import { createConsumerJobProcessor } from '../../core/scheduler/bullmq-scheduler';
import { CONSUMER_QUEUES } from '../../core/scheduler/queue-registry';

/**
 * Recruit §9 (owner 26 Dec 2026, directive 1 Jan 2027 item 8) on a REAL Redis and real BullMQ Queue/Worker: the production
 * producer path (registeredJob + enqueueRegisteredJob + RedisFairPriorityAllocator) and the production consumer wrapper
 * (createConsumerJobProcessor + createFairDispatchRecorder). A random prefix per run, so nothing here sees or touches the
 * real `bull:` queues or another run's keys; every key is deleted afterwards. Skipped when REDIS_URL is not set.
 *
 * §9.5: with organisation A holding 10,000 queued jobs, organisation B's job starts among the first two, and a job of
 * organisation C added in the middle of A's backlog starts within a few jobs of being added; every job runs exactly once;
 * A's own jobs keep their order. A baseline run without the allocator (today's FIFO) shows the difference, and both print
 * per-organisation wait times (§9.6).
 */
jest.setTimeout(240_000);
const REDIS_URL = process.env.REDIS_URL;
const describeIf = REDIS_URL ? describe : describe.skip;

const ORG_A = '0f000000-0000-4000-8000-00000000000a';
const ORG_B = '0f000000-0000-4000-8000-00000000000b';
const ORG_C = '0f000000-0000-4000-8000-00000000000c';
const BURST = 10_000;
const quietLogger = { warn: () => undefined };

type Started = { id: string; org: string; priority: number; attempt: number; waitMs: number };

function emailJob(org: string, id: string, delayMs?: number) {
  return registeredJob(EMAIL_QUEUE_NAME, EMAIL_QUEUE_JOB_NAME, { kind: 'organisation', organisationId: org }, { emailOutboxId: id, organisationId: org }, {
    jobId: `email-outbox.${id}.attempt.0`,
    ...(delayMs ? { delayMs } : {}),
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

describeIf('fair job queue per organisation (integration, real Redis + BullMQ)', () => {
  let redis: Redis;
  const prefixes: string[] = [];

  const newPrefix = () => {
    const prefix = `crewflow-it-fair-${randomBytes(4).toString('hex')}`;
    prefixes.push(prefix);
    return prefix;
  };

  beforeAll(async () => {
    redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    await redis.ping();
  });
  afterAll(async () => {
    for (const prefix of prefixes) {
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 1000);
        cursor = next;
        if (keys.length) await redis.del(...keys);
      } while (cursor !== '0');
    }
    await redis.quit();
  });

  /**
   * Adds BURST jobs of ORG_A, one of ORG_B and (with `urgent`) one URGENT job of ORG_A itself (no consumer yet), then drains
   * with ONE consumer and records start order.
   */
  async function runBurst(prefix: string, fairness: FairPriorityAllocator | undefined, urgent = false) {
    const queue = new Queue(EMAIL_QUEUE_NAME, { connection: redis, prefix });
    const addedAt = new Map<string, number>();
    const add = async (org: string) => {
      const id = randomUUID();
      const job = emailJob(org, id);
      addedAt.set(job.opts.jobId, Date.now());
      await enqueueRegisteredJob(queue, job, fairness);
      return job.opts.jobId;
    };
    for (let i = 0; i < BURST; i += 100) await Promise.all(Array.from({ length: 100 }, () => add(ORG_A)));
    const bJob = await add(ORG_B);
    let uJob: string | null = null;
    if (urgent) {
      const job = emailJob(ORG_A, randomUUID());
      addedAt.set(job.opts.jobId, Date.now());
      await enqueueRegisteredJob(queue, job, fairness, 'urgent');
      uJob = job.opts.jobId;
    }
    const expected = BURST + 2 + (urgent ? 1 : 0);

    const started: Started[] = [];
    let cJob: string | null = null;
    let cAddedAfter = -1;
    const handler = async (job: Job) => {
      const jobId = String(job.id);
      started.push({ id: jobId, org: job.data.organisationId, priority: job.priority, attempt: job.attemptsMade, waitMs: Date.now() - addedAt.get(jobId)! });
      if (started.length === BURST / 2) {
        cAddedAfter = started.length;
        cJob = await add(ORG_C);
      }
    };
    const connection = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const worker = new Worker(EMAIL_QUEUE_NAME, createConsumerJobProcessor(CONSUMER_QUEUES.email, handler as never, quietLogger, createFairDispatchRecorder(connection, prefix)), {
      connection,
      prefix,
      concurrency: 1,
    });
    const total = expected;
    const deadline = Date.now() + 200_000;
    while (started.length < total && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    await worker.close();
    await queue.close();
    await connection.quit();
    return { started, bJob, uJob, cJob: cJob as string | null, cAddedAfter };
  }

  function report(label: string, started: Started[]) {
    const byOrg = new Map<string, number[]>();
    for (const s of started) byOrg.set(s.org, [...(byOrg.get(s.org) ?? []), s.waitMs]);
    const line = [...byOrg.entries()].map(([org, waits]) => `${org.slice(-1).toUpperCase()}: n=${waits.length} p50=${percentile(waits, 50)} ms p95=${percentile(waits, 95)} ms max=${Math.max(...waits)} ms`);
    // eslint-disable-next-line no-console
    console.log(`[fair-queue §9.6] ${label}: ${line.join(' | ')}`);
  }

  it('§9.5: A queues 10,000 jobs; an urgent email added after them starts first, B’s job among the first 3, C (added mid-backlog) within 3; each job runs exactly once; A keeps its order', async () => {
    const prefix = newPrefix();
    const fairness = new RedisFairPriorityAllocator(redis, undefined, undefined, prefix);
    const { started, bJob, uJob, cJob, cAddedAfter } = await runBurst(prefix, fairness, true);

    expect(started).toHaveLength(BURST + 3);
    expect(new Set(started.map((s) => s.id)).size).toBe(BURST + 3); // no loss, no double run
    expect(started.every((s) => s.attempt === 0)).toBe(true);
    // Review M1: the urgent lane (priority 1) is ahead of the whole 10,000-job backlog, even of its own organisation's.
    expect(started[0]).toMatchObject({ id: uJob, priority: URGENT_PRIORITY });
    expect(started.findIndex((s) => s.id === bJob)).toBeLessThanOrEqual(2);
    expect(cJob).not.toBeNull();
    const cIndex = started.findIndex((s) => s.id === cJob);
    expect(cIndex).toBeGreaterThanOrEqual(cAddedAfter);
    expect(cIndex - cAddedAfter).toBeLessThanOrEqual(3);
    // A's jobs start in ticket order (FIFO within the organisation): the priorities never go down.
    const aPriorities = started.filter((s) => s.org === ORG_A && s.id !== uJob).map((s) => s.priority);
    expect(aPriorities.every((p, i) => i === 0 || p >= aPriorities[i - 1]!)).toBe(true);
    expect(aPriorities[0]).toBe(2);
    expect(new Set(aPriorities).size).toBe(BURST);
    report('fair', started);
  });

  it('baseline without the allocator (today’s FIFO): B waits for all 10,000 of A (what §9 fixes); still exactly once', async () => {
    const prefix = newPrefix();
    const { started, bJob } = await runBurst(prefix, undefined);
    expect(new Set(started.map((s) => s.id)).size).toBe(BURST + 2);
    expect(started.findIndex((s) => s.id === bJob)).toBe(BURST);
    expect(started.every((s) => s.priority === 0)).toBe(true);
    report('fifo', started);
  });

  it('retries keep the job’s fair priority (registry attempts/backoff) and the job completes once; a duplicate jobId is still one job', async () => {
    const prefix = newPrefix();
    const fairness = new RedisFairPriorityAllocator(redis, undefined, undefined, prefix);
    const queue = new Queue(EMAIL_QUEUE_NAME, { connection: redis, prefix });
    const ids = Array.from({ length: 3 }, () => randomUUID());
    for (const id of ids) await enqueueRegisteredJob(queue, emailJob(ORG_A, id), fairness);
    const flaky = randomUUID();
    await enqueueRegisteredJob(queue, emailJob(ORG_B, flaky), fairness);
    await enqueueRegisteredJob(queue, emailJob(ORG_B, flaky), fairness); // same jobId: BullMQ dedupe, unchanged
    expect(await queue.getJobCountByTypes('prioritized', 'wait')).toBe(4);
    const flakyJob = await queue.getJob(`email-outbox.${flaky}.attempt.0`);
    const firstPriority = flakyJob!.priority;
    expect(firstPriority).toBeGreaterThanOrEqual(2);

    const runs: Array<{ id: string; attempt: number; priority: number }> = [];
    const handler = async (job: Job) => {
      runs.push({ id: String(job.id), attempt: job.attemptsMade, priority: job.priority });
      if (job.data.emailOutboxId === flaky && job.attemptsMade === 0) throw new Error('transient');
    };
    const connection = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const completed = new Set<string>();
    const worker = new Worker(EMAIL_QUEUE_NAME, createConsumerJobProcessor(CONSUMER_QUEUES.email, handler as never, quietLogger, createFairDispatchRecorder(connection, prefix)), {
      connection,
      prefix,
      concurrency: 1,
    });
    worker.on('completed', (job) => completed.add(String(job.id)));
    const deadline = Date.now() + 60_000;
    while (completed.size < 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    await worker.close();

    expect(completed.size).toBe(4);
    const flakyRuns = runs.filter((r) => r.id === `email-outbox.${flaky}.attempt.0`);
    expect(flakyRuns.map((r) => r.attempt)).toEqual([0, 1]);
    expect(flakyRuns.every((r) => r.priority === firstPriority)).toBe(true);
    expect(runs).toHaveLength(5);

    expect(Number(await redis.hget(fairQueueKeys(EMAIL_QUEUE_NAME, prefix).clocks, ORG_A))).toBe(3);
    await queue.close();
    await connection.quit();
  });

  it('review L2: the idle reset uses the Redis clock and never fires under a ticket still in flight (grace), only after it', async () => {
    const prefix = newPrefix();
    const GRACE = 1_500;
    // The producer's own clock is deliberately wrong (an hour ahead): the script must not use it.
    const fairness = new RedisFairPriorityAllocator(redis, undefined, () => Date.now() + 3_600_000, prefix, GRACE);
    const k = fairQueueKeys(EMAIL_QUEUE_NAME, prefix);
    // Queue empty, nothing handed out yet: ticket 0.
    expect(await fairness.priorityFor(EMAIL_QUEUE_NAME, ORG_A, 'in-flight-1')).toBe(2);
    // The queue still LOOKS idle (that ticket's add has not landed), but within the grace: no reset, A continues.
    expect(await fairness.priorityFor(EMAIL_QUEUE_NAME, ORG_A, 'in-flight-2')).toBe(3);
    expect(await fairness.priorityFor(EMAIL_QUEUE_NAME, ORG_B, 'in-flight-3')).toBe(2);
    const last = Number(await redis.get(k.lastTicketAt));
    const [sec] = (await redis.time()) as [number | string, number | string];
    expect(Math.abs(last - Number(sec) * 1000)).toBeLessThan(5_000); // the server's clock, not the producer's +1 h
    // An older `last` never moves it back (max).
    await redis.set(k.lastTicketAt, String(last + 60_000), 'PX', 60_000);
    await fairness.priorityFor(EMAIL_QUEUE_NAME, ORG_A);
    expect(Number(await redis.get(k.lastTicketAt))).toBe(last + 60_000);
    await redis.set(k.lastTicketAt, String(last), 'PX', 60_000);
    // Past the grace with the queue still empty: the next ticket starts from 0 again; the index and `top` are cleared.
    await sleep(GRACE + 500);
    expect(await fairness.priorityFor(EMAIL_QUEUE_NAME, ORG_A)).toBe(2);
    expect(await redis.hget(k.clocks, ORG_B)).toBeNull();
    expect(await redis.zcard(k.enqueued)).toBe(0);
    expect(await redis.get(k.top)).toBe('0');
  });

  it('review L3/M1: order on one queue = unprioritized fallback (BullMQ `wait`) first, then urgent, then fair; a delayed job keeps its ticket', async () => {
    const prefix = newPrefix();
    const fairness = new RedisFairPriorityAllocator(redis, undefined, undefined, prefix);
    const queue = new Queue(EMAIL_QUEUE_NAME, { connection: redis, prefix });
    const fair = Array.from({ length: 5 }, () => emailJob(ORG_A, randomUUID()));
    for (const job of fair) await enqueueRegisteredJob(queue, job, fairness);
    const fallback = emailJob(ORG_B, randomUUID());
    await enqueueRegisteredJob(queue, fallback, undefined); // what a failed allocation (or an old producer) adds
    const urgent = emailJob(ORG_B, randomUUID());
    await enqueueRegisteredJob(queue, urgent, fairness, 'urgent');
    const delayed = emailJob(ORG_C, randomUUID(), 300);
    await enqueueRegisteredJob(queue, delayed, fairness);
    expect((await queue.getJob(delayed.opts.jobId))!.priority).toBeGreaterThanOrEqual(2);
    expect(await queue.getJobState(delayed.opts.jobId)).toBe('delayed');
    await sleep(800); // due; promoted by the Worker below

    const order: string[] = [];
    const connection = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const worker = new Worker(
      EMAIL_QUEUE_NAME,
      createConsumerJobProcessor(CONSUMER_QUEUES.email, (async (job: Job) => void order.push(String(job.id))) as never, quietLogger, createFairDispatchRecorder(connection, prefix)),
      { connection, prefix, concurrency: 1 },
    );
    const deadline = Date.now() + 30_000;
    while (order.length < 8 && Date.now() < deadline) await sleep(50);
    await worker.close();
    expect(order).toHaveLength(8);
    // Pinned (THREAT-MODEL known limit): the job with NO priority skips the whole prioritized backlog.
    expect(order[0]).toBe(fallback.opts.jobId);
    expect(order[1]).toBe(urgent.opts.jobId);
    // The delayed job of a quiet organisation got ticket 0, so once due it is next among the fair jobs.
    expect(order.indexOf(delayed.opts.jobId)).toBeLessThanOrEqual(3);
    expect(order.filter((id) => fair.some((j) => j.opts.jobId === id))).toEqual(fair.map((j) => j.opts.jobId));
    // Every started job left the enqueue-time index.
    expect(await redis.zcard(fairQueueKeys(EMAIL_QUEUE_NAME, prefix).enqueued)).toBe(0);
    await queue.close();
    await connection.quit();
  });

  it('review L1 (re-review): 100 urgent emails of ONE organisation: at most 30 at priority 1, the rest fair tickets, none dropped; another organisation still urgent', async () => {
    const prefix = newPrefix();
    const fairness = new RedisFairPriorityAllocator(redis, undefined, undefined, prefix);
    const queue = new Queue(EMAIL_QUEUE_NAME, { connection: redis, prefix });
    const jobs = Array.from({ length: 100 }, () => emailJob(ORG_A, randomUUID()));
    const startedAt = Date.now();
    await Promise.all(jobs.map((job) => enqueueRegisteredJob(queue, job, fairness, 'urgent')));
    // Continuous refill: 30 per minute, so a slow runner may earn a token or two while adding.
    const refill = Math.floor(((Date.now() - startedAt) * URGENT_BUCKET_CAPACITY) / 60_000);
    const priorities = await Promise.all(jobs.map(async (job) => (await queue.getJob(job.opts.jobId))!.priority));
    expect(priorities).toHaveLength(100); // every job added
    const urgent = priorities.filter((p) => p === URGENT_PRIORITY).length;
    expect(urgent).toBeGreaterThanOrEqual(URGENT_BUCKET_CAPACITY);
    expect(urgent).toBeLessThanOrEqual(URGENT_BUCKET_CAPACITY + refill);
    expect(priorities.filter((p) => p !== URGENT_PRIORITY).every((p) => p >= 2)).toBe(true); // fair tickets
    expect(await queue.getJobCountByTypes('prioritized')).toBe(100);
    // The bucket is per organisation: B's urgent email is still urgent.
    const b = emailJob(ORG_B, randomUUID());
    await enqueueRegisteredJob(queue, b, fairness, 'urgent');
    expect((await queue.getJob(b.opts.jobId))!.priority).toBe(URGENT_PRIORITY);
    await queue.close();
  });

  it('review L4: the Health "oldest waiting" age is the job that REALLY waited longest, not the next one to run', async () => {
    const prefix = newPrefix();
    const fairness = new RedisFairPriorityAllocator(redis, undefined, undefined, prefix);
    const queue = new Queue(EMAIL_QUEUE_NAME, { connection: redis, prefix });
    const a1 = emailJob(ORG_A, randomUUID());
    const a2 = emailJob(ORG_A, randomUUID());
    await enqueueRegisteredJob(queue, a1, fairness); // ticket 0
    await enqueueRegisteredJob(queue, a2, fairness); // ticket 1
    await sleep(2_300);
    // A1 starts (vtime stays 0) and finishes; then B arrives with ticket 0, ahead of the OLDER A2 (ticket 1).
    createFairDispatchRecorder(redis, prefix)(EMAIL_QUEUE_NAME, (await queue.getJob(a1.opts.jobId))!.priority, a1.opts.jobId);
    await (await queue.getJob(a1.opts.jobId))!.remove();
    const b = emailJob(ORG_B, randomUUID());
    await enqueueRegisteredJob(queue, b, fairness);
    const [head] = await redis.zrange(`${prefix}:${EMAIL_QUEUE_NAME}:prioritized`, 0, 0);
    expect(head).toBe(b.opts.jobId); // B runs next
    const age = await oldestWaitingAgeSeconds(redis, { name: EMAIL_QUEUE_NAME, prefix }, Date.now());
    expect(age).toBeGreaterThanOrEqual(2); // A2's age, not B's (0 s)
    await queue.close();
  });
});
