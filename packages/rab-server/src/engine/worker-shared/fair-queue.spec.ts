import { PRIORITY_LIMIT } from 'bullmq';
import type Redis from 'ioredis';

import { EmailOutboxJobType } from '@rab/shared';

import { EmailQueueService, isUrgentEmailKind, URGENT_EMAIL_KINDS, URGENT_EMAIL_NOTICE } from '../core-modules/email/email-queue.service';
import { EnvironmentService } from '../core-modules/environment/environment.service';
import { PushQueueService } from '../core-modules/push/push-queue.service';
import {
  BULLMQ_MAX_PRIORITY,
  createFairDispatchRecorder,
  FAIR_DISPATCH_SCRIPT,
  FAIR_FALLBACK_REPORT_MS,
  FAIR_IDLE_RESET_GRACE_MS,
  FAIR_KEY_TTL_MS,
  FAIR_QUEUES,
  FAIR_TICKET_CAP,
  FAIR_TICKET_OFFSET,
  FAIR_TICKET_SCRIPT,
  FAIR_URGENT_SCRIPT,
  FairPriorityAllocator,
  fairPriorityOf,
  fairQueueKeys,
  isFairQueue,
  RedisFairPriorityAllocator,
  URGENT_BUCKET_CAPACITY,
  URGENT_BUCKET_WINDOW_MS,
  URGENT_PRIORITY,
  urgentBucketKey,
} from './fair-queue';
import { enqueueRegisteredJob, QueueEnqueueRefusedError, registeredJob } from './queue-enqueue';
import { QUEUE_SETTINGS } from './queue-registry';

/**
 * Recruit §9: fair tickets per organisation (unit level; the real-Redis behaviour — 10,000 jobs of one organisation, another
 * organisation's job still next, every job run exactly once — is rab-worker's fair-queue.integration.spec.ts).
 */
const ORG_A = '22222222-2222-4222-8222-222222222222';
const ORG_B = '33333333-3333-4333-8333-333333333333';
const ID = '11111111-1111-4111-8111-111111111111';

function fakeQueue(name: string) {
  const added: unknown[][] = [];
  return { name, added, add: jest.fn(async (...args: unknown[]) => void added.push(args)) };
}

function fixedAllocator(priority: number | undefined, admit: boolean | 'reject' = true): FairPriorityAllocator & { calls: string[][]; urgentCalls: string[][] } {
  const calls: string[][] = [];
  const urgentCalls: string[][] = [];
  return {
    calls,
    urgentCalls,
    admitUrgent: jest.fn(async (queue: string, org: string) => {
      urgentCalls.push([queue, org]);
      if (admit === 'reject') throw new Error('bucket down');
      return admit;
    }),
    priorityFor: jest.fn(async (queue: string, org: string, jobId?: string) => (calls.push(jobId === undefined ? [queue, org] : [queue, org, jobId]), priority)),
  };
}

describe('fair-queue: constants and mapping', () => {
  it('BULLMQ_MAX_PRIORITY equals the installed bullmq PRIORITY_LIMIT (an upgrade that changes it fails here)', () => {
    expect(BULLMQ_MAX_PRIORITY).toBe(PRIORITY_LIMIT);
  });

  it('the fair queues are exactly email, push and statements — all organisation-scoped consumer queues on the legacy prefix', () => {
    expect([...FAIR_QUEUES].sort()).toEqual(['rab-email', 'rab-push', 'rab-shift-statements']);
    for (const q of FAIR_QUEUES) {
      expect(QUEUE_SETTINGS[q]).toMatchObject({ kind: 'consumer', prefix: 'legacy-bull', tenantScope: 'organisation' });
    }
    expect(isFairQueue('rab-ai')).toBe(false);
    expect(isFairQueue('crewflow-timer-triggers')).toBe(false);
    expect(isFairQueue('crewflow-scan-email')).toBe(false);
  });

  it('a ticket maps to priority offset + ticket, integer, clamped to [offset, BullMQ max]', () => {
    expect(FAIR_TICKET_OFFSET).toBe(2);
    expect(fairPriorityOf(0)).toBe(2);
    expect(fairPriorityOf(41)).toBe(43);
    expect(fairPriorityOf(7.9)).toBe(9);
    expect(fairPriorityOf(-5)).toBe(2);
    expect(fairPriorityOf(Number.NaN)).toBe(2);
    expect(fairPriorityOf(BULLMQ_MAX_PRIORITY)).toBe(BULLMQ_MAX_PRIORITY);
    expect(fairPriorityOf(10 ** 12)).toBe(BULLMQ_MAX_PRIORITY);
  });

  it('keys: the two fairness keys next to BullMQ’s own state keys of the queue', () => {
    expect(fairQueueKeys('rab-email')).toEqual({
      vtime: 'bull:rab-email:fair:vtime',
      clocks: 'bull:rab-email:fair:clock',
      wait: 'bull:rab-email:wait',
      paused: 'bull:rab-email:paused',
      prioritized: 'bull:rab-email:prioritized',
      delayed: 'bull:rab-email:delayed',
      active: 'bull:rab-email:active',
      lastTicketAt: 'bull:rab-email:fair:last',
      top: 'bull:rab-email:fair:top',
      enqueued: 'bull:rab-email:fair:enq',
    });
  });

  it('the urgent lane is strictly ahead of every fair ticket; the cap is the last unclamped ticket', () => {
    expect(URGENT_PRIORITY).toBe(1);
    expect(URGENT_PRIORITY).toBeLessThan(fairPriorityOf(0));
    expect(URGENT_PRIORITY).toBeGreaterThan(0); // 0 = no priority = BullMQ `wait`, never used for a lane
    expect(fairPriorityOf(FAIR_TICKET_CAP)).toBe(BULLMQ_MAX_PRIORITY);
    expect(fairPriorityOf(FAIR_TICKET_CAP - 1)).toBe(BULLMQ_MAX_PRIORITY - 1);
  });

  it('the ticket script reads the clock from Redis (TIME), never a producer value, and keeps the max of `last`', () => {
    expect(FAIR_TICKET_SCRIPT).toContain("redis.call('TIME')");
    expect(FAIR_TICKET_SCRIPT).toContain('if now > last then last = now end');
  });
});

describe('RedisFairPriorityAllocator', () => {
  it('runs the ticket script with the 10 keys, the organisation id, TTL, grace and job id, and maps the reply', async () => {
    const evalFn = jest.fn(async () => 5);
    const allocator = new RedisFairPriorityAllocator({ eval: evalFn } as unknown as Redis);
    expect(await allocator.priorityFor('rab-email', ORG_A, 'email-outbox.x.attempt.0')).toBe(7);
    expect(await allocator.priorityFor('rab-email', ORG_A)).toBe(7);
    const k = fairQueueKeys('rab-email');
    const keys = [k.vtime, k.clocks, k.wait, k.paused, k.prioritized, k.delayed, k.active, k.lastTicketAt, k.top, k.enqueued];
    expect(evalFn).toHaveBeenNthCalledWith(1, FAIR_TICKET_SCRIPT, 10, ...keys, ORG_A, FAIR_KEY_TTL_MS, FAIR_IDLE_RESET_GRACE_MS, 'email-outbox.x.attempt.0');
    expect(evalFn).toHaveBeenNthCalledWith(2, FAIR_TICKET_SCRIPT, 10, ...keys, ORG_A, FAIR_KEY_TTL_MS, FAIR_IDLE_RESET_GRACE_MS, '');
  });

  it('a non-fair queue or a non-UUID organisation gets no priority and never touches Redis', async () => {
    const evalFn = jest.fn(async () => 5);
    const allocator = new RedisFairPriorityAllocator({ eval: evalFn } as unknown as Redis);
    expect(await allocator.priorityFor('rab-ai', ORG_A)).toBeUndefined();
    expect(await allocator.priorityFor('rab-email', 'not-a-uuid')).toBeUndefined();
    expect(evalFn).not.toHaveBeenCalled();
  });

  it('fails open: a script error or an unexpected reply gives no priority (FIFO), reported at most once per window', async () => {
    let now = 1_000;
    const onFallback = jest.fn();
    const replies: Array<() => Promise<unknown>> = [
      () => Promise.reject(new Error('NOSCRIPT boom')),
      () => Promise.resolve('x'),
      () => Promise.resolve(-1),
      () => Promise.resolve(2.5),
    ];
    const evalFn = jest.fn(() => replies.shift()!());
    const allocator = new RedisFairPriorityAllocator({ eval: evalFn } as unknown as Redis, onFallback, () => now);
    for (let i = 0; i < 4; i += 1) await expect(allocator.priorityFor('rab-push', ORG_A)).resolves.toBeUndefined();
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledWith('rab-push', 'NOSCRIPT boom');
    now += FAIR_FALLBACK_REPORT_MS;
    evalFn.mockImplementationOnce(() => Promise.reject(new Error('again')));
    await allocator.priorityFor('rab-push', ORG_A);
    expect(onFallback).toHaveBeenCalledTimes(2);
  });

  it('review L1: admitUrgent runs the atomic bucket script on the organisation’s key; 0, an error or a bad org is not urgent', async () => {
    const evalFn = jest.fn(async () => 1);
    const allocator = new RedisFairPriorityAllocator({ eval: evalFn } as unknown as Redis);
    expect(await allocator.admitUrgent('rab-email', ORG_A)).toBe(true);
    expect(evalFn).toHaveBeenCalledWith(FAIR_URGENT_SCRIPT, 1, urgentBucketKey('rab-email', ORG_A), URGENT_BUCKET_CAPACITY, URGENT_BUCKET_WINDOW_MS);
    expect(urgentBucketKey('rab-email', ORG_A)).toBe(`bull:rab-email:fair:urgent:${ORG_A}`);
    evalFn.mockResolvedValueOnce(0);
    expect(await allocator.admitUrgent('rab-email', ORG_A)).toBe(false);
    evalFn.mockRejectedValueOnce(new Error('down'));
    expect(await allocator.admitUrgent('rab-email', ORG_A)).toBe(false);
    const calls = evalFn.mock.calls.length;
    expect(await allocator.admitUrgent('rab-email', 'not-a-uuid')).toBe(false);
    expect(await allocator.admitUrgent('rab-ai', ORG_A)).toBe(false);
    expect(evalFn.mock.calls.length).toBe(calls);
    expect(URGENT_BUCKET_CAPACITY).toBe(30);
    expect(URGENT_BUCKET_WINDOW_MS).toBe(60_000);
    expect(FAIR_URGENT_SCRIPT).toContain("redis.call('TIME')");
  });

  it('a synchronous throw from the client is the same fallback, never a rejection', async () => {
    const allocator = new RedisFairPriorityAllocator({
      eval: () => {
        throw new Error('Connection is closed.');
      },
    } as unknown as Redis);
    await expect(allocator.priorityFor('rab-email', ORG_A)).resolves.toBeUndefined();
  });
});

describe('createFairDispatchRecorder (Worker side)', () => {
  it('moves the virtual time to the started job’s ticket on a fair queue', () => {
    const evalFn = jest.fn(async () => 0);
    const record = createFairDispatchRecorder({ eval: evalFn, status: 'ready' } as unknown as Redis);
    record('rab-email', 44);
    expect(evalFn).toHaveBeenCalledWith(FAIR_DISPATCH_SCRIPT, 2, 'bull:rab-email:fair:vtime', 'bull:rab-email:fair:enq', 42, FAIR_KEY_TTL_MS, '');
    record('rab-email', 44, 'email-outbox.a.attempt.0');
    expect(evalFn).toHaveBeenLastCalledWith(FAIR_DISPATCH_SCRIPT, 2, 'bull:rab-email:fair:vtime', 'bull:rab-email:fair:enq', 42, FAIR_KEY_TTL_MS, 'email-outbox.a.attempt.0');
  });

  it('records nothing for a non-fair queue, no priority, an urgent/legacy priority below the offset, or a non-integer', () => {
    const evalFn = jest.fn(async () => 0);
    const record = createFairDispatchRecorder({ eval: evalFn, status: 'ready' } as unknown as Redis);
    record('rab-ai', 44);
    record('rab-email', undefined);
    record('rab-email', 0);
    record('rab-email', 1);
    record('rab-email', 3.5);
    expect(evalFn).not.toHaveBeenCalled();
  });

  it('skips a connection that is not ready, and swallows a rejection or a synchronous throw', async () => {
    const evalFn = jest.fn(async () => 0);
    createFairDispatchRecorder({ eval: evalFn, status: 'reconnecting' } as unknown as Redis)('rab-email', 10);
    expect(evalFn).not.toHaveBeenCalled();
    const rejecting = jest.fn(() => Promise.reject(new Error('down')));
    expect(() => createFairDispatchRecorder({ eval: rejecting, status: 'ready' } as unknown as Redis)('rab-email', 10)).not.toThrow();
    const throwing = () => {
      throw new Error('closed');
    };
    expect(() => createFairDispatchRecorder({ eval: throwing, status: 'ready' } as unknown as Redis)('rab-email', 10)).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });
});

describe('enqueueRegisteredJob with fairness', () => {
  const emailJob = () =>
    registeredJob('rab-email', 'send-email', { kind: 'organisation', organisationId: ORG_A }, { emailOutboxId: ID, organisationId: ORG_A }, { jobId: `email-outbox.${ID}.attempt.0` });

  it('a fair queue gets the organisation’s ticket as `priority`; every other option is unchanged', async () => {
    const queue = fakeQueue('rab-email');
    const job = emailJob();
    const allocator = fixedAllocator(9);
    await enqueueRegisteredJob(queue, job, allocator);
    expect(allocator.calls).toEqual([['rab-email', ORG_A, `email-outbox.${ID}.attempt.0`]]);
    expect(queue.added).toEqual([['send-email', job.data, { ...job.opts, priority: 9 }]]);
  });

  it('the allocator can also come from the producer queue (`queue.fairness`)', async () => {
    const allocator = fixedAllocator(12);
    const queue = { ...fakeQueue('rab-email'), fairness: allocator };
    await enqueueRegisteredJob(queue, emailJob());
    expect((queue.add.mock.calls[0] as unknown[])[2]).toMatchObject({ priority: 12 });
  });

  it('no allocator, an allocator without an answer, or a rejecting allocator: added exactly as before (no priority)', async () => {
    const job = emailJob();
    for (const fairness of [undefined, fixedAllocator(undefined), { priorityFor: () => Promise.reject(new Error('x')) }]) {
      const queue = fakeQueue('rab-email');
      await enqueueRegisteredJob(queue, job, fairness as FairPriorityAllocator | undefined);
      expect(queue.added).toEqual([['send-email', job.data, job.opts]]);
    }
  });

  it('a non-fair queue never asks the allocator; a delayed job on a fair queue gets a ticket too (kept when BullMQ promotes it)', async () => {
    const allocator = fixedAllocator(9);
    const ai = registeredJob(
      'rab-ai',
      'ai-turn',
      { kind: 'organisation', organisationId: ORG_B },
      { v: 1, kind: 'turn', turnId: ID, conversationId: ID, organisationId: ORG_B, workspaceId: ID, userId: ID },
      { jobId: `ai-turn.${ID}`, delayMs: 0 },
    );
    const aiQueue = fakeQueue('rab-ai');
    await enqueueRegisteredJob(aiQueue, ai, allocator);
    expect(aiQueue.added[0]![2]).toEqual(ai.opts);
    const delayed = registeredJob('rab-email', 'send-email', { kind: 'organisation', organisationId: ORG_A }, { emailOutboxId: ID, organisationId: ORG_A }, { jobId: 'email-outbox.x.attempt.0', delayMs: 500 });
    const emailQueue = fakeQueue('rab-email');
    await enqueueRegisteredJob(emailQueue, delayed, allocator);
    expect(emailQueue.added[0]![2]).toEqual({ ...delayed.opts, delay: 500, priority: 9 });
    expect(allocator.calls).toEqual([['rab-email', ORG_A, 'email-outbox.x.attempt.0']]);
  });

  it('the urgent lane: URGENT_PRIORITY, no ticket asked; ignored on a queue that is not fair', async () => {
    const allocator = fixedAllocator(9);
    const queue = fakeQueue('rab-email');
    const job = emailJob();
    await enqueueRegisteredJob(queue, job, allocator, 'urgent');
    expect(queue.added).toEqual([['send-email', job.data, { ...job.opts, priority: URGENT_PRIORITY }]]);
    expect(allocator.calls).toEqual([]);
    const ai = registeredJob(
      'rab-ai',
      'ai-turn',
      { kind: 'organisation', organisationId: ORG_B },
      { v: 1, kind: 'turn', turnId: ID, conversationId: ID, organisationId: ORG_B, workspaceId: ID, userId: ID },
      { jobId: `ai-turn.${ID}` },
    );
    const aiQueue = fakeQueue('rab-ai');
    await enqueueRegisteredJob(aiQueue, ai, allocator, 'urgent');
    expect(aiQueue.added[0]![2]).toEqual(ai.opts);
    expect(allocator.urgentCalls).toEqual([['rab-email', ORG_A]]);
  });

  it('review L1: over the organisation’s urgent cap, on a bucket error, or without a bucket, an urgent job takes the FAIR lane (never dropped)', async () => {
    for (const admit of [false, 'reject'] as const) {
      const allocator = fixedAllocator(9, admit);
      const queue = fakeQueue('rab-email');
      const job = emailJob();
      await enqueueRegisteredJob(queue, job, allocator, 'urgent');
      expect(queue.added).toEqual([['send-email', job.data, { ...job.opts, priority: 9 }]]);
      expect(allocator.calls).toEqual([['rab-email', ORG_A, `email-outbox.${ID}.attempt.0`]]);
    }
    const noBucket = { priorityFor: jest.fn(async () => 11) };
    const queue = fakeQueue('rab-email');
    await enqueueRegisteredJob(queue, emailJob(), noBucket, 'urgent');
    expect((queue.added[0]![2] as { priority: number }).priority).toBe(11);
  });

  it('pinned fallback: with no ticket the job is added with NO priority (BullMQ `wait`, served ahead of the prioritized backlog)', async () => {
    const queue = fakeQueue('rab-email');
    await enqueueRegisteredJob(queue, emailJob(), fixedAllocator(undefined));
    expect(queue.added[0]![2]).not.toHaveProperty('priority');
  });

  it('the wrong producer queue is still refused synchronously, before the allocator or Redis', () => {
    const allocator = fixedAllocator(9);
    const queue = fakeQueue('rab-push');
    expect(() => enqueueRegisteredJob(queue, emailJob(), allocator)).toThrow(QueueEnqueueRefusedError);
    expect(allocator.calls).toEqual([]);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('EmailQueueService / PushQueueService use their fair allocator', () => {
  const env = { get: (key: string) => (key === 'REDIS_URL' ? 'redis://127.0.0.1:1' : undefined) } as unknown as EnvironmentService;

  it.each([
    ['email', () => new EmailQueueService(env), 'rab-email'],
    ['push', () => new PushQueueService(env), 'rab-push'],
  ] as const)('%s: publish and republish carry the ticket of the row’s own organisation', async (_label, make, name) => {
    const service = make();
    const s = service as unknown as { connection: Redis; queue: unknown; fairness: FairPriorityAllocator };
    s.connection.disconnect();
    const queue = fakeQueue(name);
    s.queue = queue;
    s.connection = { status: 'ready' } as unknown as Redis;
    const allocator = fixedAllocator(30);
    s.fairness = allocator;
    await service.publish(ID, ORG_A);
    await service.republish(ID, ORG_B, 2);
    expect(allocator.calls.map((c) => c.slice(0, 2))).toEqual([
      [name, ORG_A],
      [name, ORG_B],
    ]);
    expect(queue.added.map((a) => (a[2] as { priority?: number; jobId: string }).priority)).toEqual([30, 30]);
    expect(queue.added.map((a) => (a[2] as { jobId: string }).jobId)).toEqual([expect.stringMatching(/\.attempt\.0$/), expect.stringMatching(/\.attempt\.2$/)]);
  });
});

describe('urgent security emails (security review of #642, M1)', () => {
  const env = { get: (key: string) => (key === 'REDIS_URL' ? 'redis://127.0.0.1:1' : undefined) } as unknown as EnvironmentService;

  it('the allow-list is fixed: password reset/updated, the three invitations, MFA and email-change notices; nothing else', () => {
    expect([...URGENT_EMAIL_KINDS].sort()).toEqual(
      [
        EmailOutboxJobType.ACCOUNT_INVITATION,
        EmailOutboxJobType.MEMBER_INVITATION,
        EmailOutboxJobType.ORGANISATION_INVITATION,
        EmailOutboxJobType.PASSWORD_RESET,
        EmailOutboxJobType.PASSWORD_UPDATED,
        URGENT_EMAIL_NOTICE.EMAIL_CHANGE_SECURITY,
        URGENT_EMAIL_NOTICE.MFA_SECURITY_NOTICE,
      ].sort(),
    );
    for (const kind of [EmailOutboxJobType.NOTIFICATION, EmailOutboxJobType.WELCOME, EmailOutboxJobType.ACCOUNT_SUSPENDED, undefined, '', 'password_reset']) {
      expect(isUrgentEmailKind(kind)).toBe(false);
    }
  });

  it('publish with an urgent kind: priority 1 and no ticket; any other kind and every republish stay fair', async () => {
    const service = new EmailQueueService(env);
    const s = service as unknown as { connection: Redis; queue: unknown; fairness: FairPriorityAllocator };
    s.connection.disconnect();
    const queue = fakeQueue('rab-email');
    s.queue = queue;
    s.connection = { status: 'ready' } as unknown as Redis;
    const allocator = fixedAllocator(40);
    s.fairness = allocator;
    await service.publish(ID, ORG_A, EmailOutboxJobType.PASSWORD_RESET);
    await service.publish(ID, ORG_A, URGENT_EMAIL_NOTICE.MFA_SECURITY_NOTICE);
    await service.publish(ID, ORG_A, EmailOutboxJobType.NOTIFICATION);
    await service.publish(ID, ORG_A);
    await service.republish(ID, ORG_A, 3);
    expect(queue.added.map((a) => (a[2] as { priority?: number }).priority)).toEqual([URGENT_PRIORITY, URGENT_PRIORITY, 40, 40, 40]);
    expect(allocator.calls).toHaveLength(3);
  });
});
