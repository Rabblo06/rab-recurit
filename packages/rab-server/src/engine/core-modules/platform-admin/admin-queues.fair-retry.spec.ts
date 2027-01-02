import { AdminQueuesService } from './admin-queues.service';
import { FAIR_TICKET_SCRIPT, fairQueueKeys } from '../../worker-shared/fair-queue';

/**
 * Recruit §9 (re-review of #642, L3): an Admin "retry failed" on a fair queue gives the job a FRESH ticket of its own
 * organisation (BullMQ changePriority), instead of the stale one it was first added with. Unit level: the retry action runs
 * with stubbed platform-admin, audit and tenant context; the queue and the Redis connection are fakes.
 */
const ORG = '22222222-2222-4222-8222-222222222222';
const actor = { userId: '11111111-1111-4111-8111-111111111111', organisationId: ORG, workspaceId: null, sessionId: 's', inspectedBy: undefined };

function setup(def: { name: string; prefix: string }, job: Record<string, unknown>, evalReply: () => Promise<unknown> = async () => 7) {
  const audit = { record: jest.fn(async () => undefined) };
  const tenantContext = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => fn({})) };
  const platformAdmin = { isPlatformAdmin: jest.fn(async () => true) };
  const service = new AdminQueuesService(tenantContext as never, platformAdmin as never, audit as never, { get: () => undefined } as never, {} as never);
  const evalFn = jest.fn(evalReply);
  const internals = service as unknown as { connection: unknown; resolve: unknown; queue: unknown };
  internals.connection = { eval: evalFn };
  internals.resolve = jest.fn(async () => ({ ...def, kind: 'consumer', retryStates: ['failed'], deleteStates: [], idKeys: [] }));
  internals.queue = jest.fn(() => ({ getJob: async () => job }));
  return { service, evalFn };
}

function failedJob(priority: number) {
  const order: string[] = [];
  return {
    order,
    job: {
      id: 'email-outbox.x.attempt.0',
      data: { emailOutboxId: 'x', organisationId: ORG },
      opts: {},
      priority,
      getState: async () => 'failed',
      retry: jest.fn(async () => void order.push('retry')),
      changePriority: jest.fn(async () => void order.push('changePriority')),
    },
  };
}

describe('AdminQueuesService retry: fresh fair ticket (recruit §9)', () => {
  it('a retried failed job on a fair queue gets a fresh ticket of its own organisation, after the retry', async () => {
    const { job, order } = failedJob(40);
    const { service, evalFn } = setup({ name: 'rab-email', prefix: 'bull' }, job);
    const result = await service.retryJobs(actor as never, 'rab-email', [job.id], 'retrying after the provider outage');
    expect(result.done).toEqual([job.id]);
    expect(order).toEqual(['retry', 'changePriority']);
    expect(job.changePriority).toHaveBeenCalledWith({ priority: 2 + 7 });
    const k = fairQueueKeys('rab-email');
    expect(evalFn).toHaveBeenCalledWith(FAIR_TICKET_SCRIPT, 10, k.vtime, k.clocks, k.wait, k.paused, k.prioritized, k.delayed, k.active, k.lastTicketAt, k.top, k.enqueued, ORG, expect.any(Number), expect.any(Number), job.id);
  });

  it('an urgent or unprioritized job, or a queue that is not fair, keeps its priority', async () => {
    for (const [name, priority] of [
      ['rab-email', 1],
      ['rab-email', 0],
      ['rab-ai', 40],
    ] as const) {
      const { job } = failedJob(priority);
      const { service, evalFn } = setup({ name, prefix: 'bull' }, job);
      await service.retryJobs(actor as never, name, [job.id], 'retrying after the provider outage');
      expect(job.retry).toHaveBeenCalled();
      expect(job.changePriority).not.toHaveBeenCalled();
      expect(evalFn).not.toHaveBeenCalled();
    }
  });

  it('a ticket that cannot be allocated keeps the old priority; the retry still counts as done', async () => {
    const { job } = failedJob(40);
    const { service } = setup({ name: 'rab-push', prefix: 'bull' }, job, async () => {
      throw new Error('NOSCRIPT');
    });
    const result = await service.retryJobs(actor as never, 'rab-push', [job.id], 'retrying after the provider outage');
    expect(result.done).toEqual([job.id]);
    expect(job.changePriority).not.toHaveBeenCalled();
  });
});

describe('AdminQueuesService "waiting" tab lists prioritized jobs too (recruit §9)', () => {
  const job = (id: string) => ({ id, name: 'send-email', data: { organisationId: ORG }, opts: {}, timestamp: 1, attemptsMade: 0 });
  const wait = ['w1', 'w2'].map(job);
  const prioritized = ['p1', 'p2', 'p3'].map(job);

  function withQueue() {
    const getJobs = jest.fn(async (types: string[], start: number, end: number) => (types[0] === 'waiting' ? wait : prioritized).slice(start, end + 1));
    const getJobCounts = jest.fn(async () => ({ waiting: wait.length, prioritized: prioritized.length }));
    const { service } = setup({ name: 'rab-email', prefix: 'bull' }, {});
    (service as unknown as { queue: unknown }).queue = jest.fn(() => ({ getJobs, getJobCounts }));
    return { service, getJobs };
  }

  it('one page spans `wait` first, then `prioritized` in run order; the total counts both', async () => {
    const { service, getJobs } = withQueue();
    const page = await service.listJobs(actor as never, 'rab-email', 'waiting', 0, 4);
    expect(page.total).toBe(5);
    expect(page.items.map((i) => i.id)).toEqual(['w1', 'w2', 'p1', 'p2']);
    expect(getJobs).toHaveBeenCalledWith(['prioritized'], 0, 1, true);
    const next = await service.listJobs(actor as never, 'rab-email', 'waiting', 4, 4);
    expect(next.items.map((i) => i.id)).toEqual(['p3']);
    expect(next.total).toBe(5);
  });
});
