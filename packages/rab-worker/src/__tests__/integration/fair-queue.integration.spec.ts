import 'reflect-metadata';
import { Job, Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { randomBytes, randomUUID } from 'node:crypto';

import { createFairDispatchRecorder, FAIR_IDLE_RESET_GRACE_MS, FairPriorityAllocator, fairQueueKeys, RedisFairPriorityAllocator } from '@rab/server/engine/worker-shared/fair-queue';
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

function emailJob(org: string, id: string) {
  return registeredJob(EMAIL_QUEUE_NAME, EMAIL_QUEUE_JOB_NAME, { kind: 'organisation', organisationId: org }, { emailOutboxId: id, organisationId: org }, {
    jobId: `email-outbox.${id}.attempt.0`,
  });
}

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

  /** Adds BURST jobs of ORG_A then one of ORG_B (no consumer yet), then drains with ONE consumer and records start order. */
  async function runBurst(prefix: string, fairness: FairPriorityAllocator | undefined) {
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
    const total = BURST + 2;
    const deadline = Date.now() + 200_000;
    while (started.length < total && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    await worker.close();
    await queue.close();
    await connection.quit();
    return { started, bJob, cJob: cJob as string | null, cAddedAfter };
  }

  function report(label: string, started: Started[]) {
    const byOrg = new Map<string, number[]>();
    for (const s of started) byOrg.set(s.org, [...(byOrg.get(s.org) ?? []), s.waitMs]);
    const line = [...byOrg.entries()].map(([org, waits]) => `${org.slice(-1).toUpperCase()}: n=${waits.length} p50=${percentile(waits, 50)} ms p95=${percentile(waits, 95)} ms max=${Math.max(...waits)} ms`);
    // eslint-disable-next-line no-console
    console.log(`[fair-queue §9.6] ${label}: ${line.join(' | ')}`);
  }

  it('§9.5: A queues 10,000 jobs; B’s job is among the first 2 started, C (added mid-backlog) within 3; each job runs exactly once; A keeps its order', async () => {
    const prefix = newPrefix();
    const fairness = new RedisFairPriorityAllocator(redis, undefined, undefined, prefix);
    const { started, bJob, cJob, cAddedAfter } = await runBurst(prefix, fairness);

    expect(started).toHaveLength(BURST + 2);
    expect(new Set(started.map((s) => s.id)).size).toBe(BURST + 2); // no loss, no double run
    expect(started.every((s) => s.attempt === 0)).toBe(true);
    expect(started.findIndex((s) => s.id === bJob)).toBeLessThanOrEqual(1);
    expect(cJob).not.toBeNull();
    const cIndex = started.findIndex((s) => s.id === cJob);
    expect(cIndex).toBeGreaterThanOrEqual(cAddedAfter);
    expect(cIndex - cAddedAfter).toBeLessThanOrEqual(3);
    // A's jobs start in ticket order (FIFO within the organisation): the priorities never go down.
    const aPriorities = started.filter((s) => s.org === ORG_A).map((s) => s.priority);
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
    let clockSkewMs = 0;
    const fairness = new RedisFairPriorityAllocator(redis, undefined, () => Date.now() + clockSkewMs, prefix);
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

    // Idle reset: drained, but a ticket was handed out within the grace → no reset yet (A continues after its clock).
    // The allocator's clock is moved back so "within the grace" does not depend on how long the retry took on this runner.
    clockSkewMs = -60_000;
    const k = fairQueueKeys(EMAIL_QUEUE_NAME, prefix);
    expect(Number(await redis.hget(k.clocks, ORG_A))).toBe(3);
    expect(await fairness.priorityFor(EMAIL_QUEUE_NAME, ORG_A)).toBe(2 + 3);
    // Past the grace with the queue still empty: the next ticket starts from 0 again (priority 2).
    clockSkewMs = FAIR_IDLE_RESET_GRACE_MS + 1_000;
    expect(await fairness.priorityFor(EMAIL_QUEUE_NAME, ORG_A)).toBe(2);
    expect(await redis.hget(k.clocks, ORG_B)).toBeNull();
    await queue.close();
    await connection.quit();
  });
});
