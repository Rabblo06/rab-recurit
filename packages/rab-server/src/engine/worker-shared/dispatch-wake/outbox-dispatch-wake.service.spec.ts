import { bullmqJobOptionsOf, SCAN_JOB_DATA, SCAN_QUEUES } from '../queue-registry';
import {
  OUTBOX_DISPATCH_TARGETS,
  OUTBOX_DISPATCH_WAKE_COALESCE_MS,
  OutboxDispatchTarget,
  OutboxDispatchWakeJob,
  outboxDispatchTargetOfJob,
  outboxDispatchWakeJob,
  outboxDispatchWakeLaterJob,
} from './outbox-dispatch-wake';
import { OUTBOX_DISPATCH_WAKE_MAX_IN_FLIGHT, OutboxDispatchWakeService } from './outbox-dispatch-wake.service';

/**
 * Idle-quiet B1, the producer contract (no database, no Redis: the private publish is replaced by a recorder):
 *  - a commit enqueues ONE wake per outbox per transaction, only AFTER the outermost commit;
 *  - a rollback never enqueues;
 *  - a burst collapses: every wake for one outbox carries the same deduplication id (keepLastIfActive), so BullMQ keeps at
 *    most one waiting and one "next" run, however many rows were committed;
 *  - the payload is the scan queue's metadata-only `{ v: 1 }`: no row id, no row content (an outbox may carry PII);
 *  - interval scheduler mode: nothing is published at all.
 */
type Sub = { afterTransactionCommit: (e: { queryRunner: unknown }) => unknown; afterTransactionRollback: (e: { queryRunner: unknown }) => unknown };

const BULLMQ = { WORKER_SCHEDULER: 'bullmq', NODE_ENV: 'production', REDIS_URL: 'redis://127.0.0.1:1' };
const TARGETS = Object.keys(OUTBOX_DISPATCH_TARGETS) as OutboxDispatchTarget[];
const flush = () => new Promise((r) => setImmediate(r));

function make(values: Record<string, string | undefined> = BULLMQ) {
  const service = new OutboxDispatchWakeService({ get: (key: string) => values[key] } as never);
  const published: OutboxDispatchWakeJob[] = [];
  jest.spyOn(service as unknown as { publish: (job: OutboxDispatchWakeJob) => Promise<void> }, 'publish').mockImplementation(async (job) => {
    published.push(job);
  });
  const subscribers: Sub[] = [];
  const runner = { isReleased: false, isTransactionActive: true };
  const manager = { queryRunner: runner, connection: { subscribers } } as never;
  const commit = () => {
    runner.isTransactionActive = false;
    subscribers.forEach((s) => s.afterTransactionCommit({ queryRunner: runner }));
  };
  const rollback = () => {
    runner.isTransactionActive = false;
    subscribers.forEach((s) => s.afterTransactionRollback({ queryRunner: runner }));
  };
  return { service, published, manager, runner, commit, rollback, subscribers };
}

describe('outbox dispatch wake job (idle-quiet B1)', () => {
  it.each(TARGETS)('%s: the dispatcher scan job on its scan queue, metadata-only payload, one deduplication id', (target) => {
    const job = outboxDispatchWakeJob(target);
    const def = OUTBOX_DISPATCH_TARGETS[target];
    expect(job.queue).toBe(def.queue);
    expect(job.name).toBe(def.jobName);
    expect(job.data).toEqual(SCAN_JOB_DATA);
    expect(Object.keys(job.data)).toEqual(['v']); // never an id or a row field
    expect(job.opts).toEqual({
      ...bullmqJobOptionsOf(def.queue),
      delay: OUTBOX_DISPATCH_WAKE_COALESCE_MS,
      deduplication: { id: `wake.${def.jobName}`, keepLastIfActive: true },
    });
    expect(job.opts).not.toHaveProperty('jobId');
    expect(outboxDispatchTargetOfJob(def.jobName)).toBe(target);
  });

  it('the five targets map onto the five dispatcher scans (statement and report export share the reports queue)', () => {
    expect(Object.fromEntries(TARGETS.map((t) => [t, [OUTBOX_DISPATCH_TARGETS[t].queue, OUTBOX_DISPATCH_TARGETS[t].jobName]]))).toEqual({
      email: [SCAN_QUEUES.email, 'email-dispatch'],
      push: [SCAN_QUEUES.push, 'push-dispatch'],
      realtime: [SCAN_QUEUES.realtime, 'realtime-outbox-publish'],
      statement: [SCAN_QUEUES.reports, 'shift-statement-dispatch'],
      'report-export': [SCAN_QUEUES.reports, 'report-export'],
    });
    expect(outboxDispatchTargetOfJob('offer-expiry')).toBeNull();
  });

  it('a later wake is bucketed (5 s, or 60 s beyond 10 min) so many retries due at about the same time collapse into one', () => {
    const now = 1_000_000;
    const a = outboxDispatchWakeLaterJob('realtime', now + 16_000, now);
    const b = outboxDispatchWakeLaterJob('realtime', now + 19_000, now);
    expect(a.opts.delay).toBe(20_000); // bucket end 1_020_000
    expect(a.opts.deduplication).toEqual({ id: 'wake.realtime-outbox-publish.at.1020000', ttl: 25_000 });
    expect(b.opts.deduplication.id).toBe(a.opts.deduplication.id);
    expect(a.data).toEqual(SCAN_JOB_DATA);
    const far = outboxDispatchWakeLaterJob('report-export', now + 24 * 3_600_000, now);
    expect((now + far.opts.delay) % 60_000).toBe(0);
    expect(far.opts.delay).toBeGreaterThanOrEqual(24 * 3_600_000);
    // Already due (or not a number): the ordinary wake.
    expect(outboxDispatchWakeLaterJob('email', now - 1, now)).toEqual(outboxDispatchWakeJob('email'));
    expect(outboxDispatchWakeLaterJob('email', Number.NaN, now)).toEqual(outboxDispatchWakeJob('email'));
  });
});

describe('OutboxDispatchWakeService (idle-quiet B1)', () => {
  it('interval scheduler: disabled, publishes nothing, registers nothing on the transaction', async () => {
    for (const values of [{}, { WORKER_SCHEDULER: 'interval' }, { WORKER_SCHEDULER: 'interval', NODE_ENV: 'production' }]) {
      const h = make(values);
      expect(h.service.enabled).toBe(false);
      expect(h.service.afterCommit(h.manager, 'email')).toBe(false);
      h.service.wakeNow('push');
      h.service.wakeAt('realtime', Date.now() + 20_000);
      h.commit();
      await flush();
      expect(h.published).toEqual([]);
      expect(h.subscribers).toHaveLength(0);
      await h.service.onModuleDestroy();
    }
  });

  it('a commit enqueues: nothing while the transaction is open; ONE wake per outbox after the outermost commit', async () => {
    const h = make();
    for (let i = 0; i < 25; i++) expect(h.service.afterCommit(h.manager, 'email')).toBe(i === 0); // a burst of rows
    expect(h.service.afterCommit(h.manager, 'push')).toBe(true);
    await flush();
    expect(h.published).toEqual([]);
    h.commit();
    await flush();
    expect(h.published.map((j) => j.name).sort()).toEqual(['email-dispatch', 'push-dispatch']);
    expect(h.published.find((j) => j.name === 'email-dispatch')).toEqual(outboxDispatchWakeJob('email'));
    await h.service.onModuleDestroy();
  });

  it('a rollback does not enqueue', async () => {
    const h = make();
    for (const target of TARGETS) h.service.afterCommit(h.manager, target);
    h.rollback();
    await flush();
    expect(h.published).toEqual([]);
    expect(h.service.inFlightCount).toBe(0);
    await h.service.onModuleDestroy();
  });

  it('a burst across transactions dedups in BullMQ: every wake for one outbox carries the same deduplication id', async () => {
    const h = make();
    for (let i = 0; i < 10; i++) {
      h.runner.isTransactionActive = true;
      h.service.afterCommit(h.manager, 'realtime');
      h.commit();
    }
    await flush();
    expect(h.published).toHaveLength(10);
    expect(new Set(h.published.map((j) => j.opts.deduplication.id))).toEqual(new Set(['wake.realtime-outbox-publish']));
    expect(h.published.every((j) => j.opts.deduplication.keepLastIfActive === true)).toBe(true);
    await h.service.onModuleDestroy();
  });

  it('a row written outside a transaction is already committed: the wake is added at once', async () => {
    const h = make();
    expect(h.service.afterCommit({ queryRunner: undefined } as never, 'report-export')).toBe(true);
    await flush();
    expect(h.published.map((j) => j.name)).toEqual(['report-export']);
    await h.service.onModuleDestroy();
  });

  it('never throws into the caller: a failed publish is swallowed (the safety sweep delivers); in-flight wakes are bounded', async () => {
    const h = make();
    const publish = jest.spyOn(h.service as unknown as { publish: () => Promise<void> }, 'publish');
    publish.mockRejectedValue(Object.assign(new Error('redis down'), { name: 'MaxRetriesPerRequestError' }));
    expect(() => h.service.wakeNow('email')).not.toThrow();
    await flush();
    expect(h.service.inFlightCount).toBe(0);
    let release!: () => void;
    publish.mockImplementation(() => new Promise<void>((r) => (release = r)));
    for (let i = 0; i < OUTBOX_DISPATCH_WAKE_MAX_IN_FLIGHT + 10; i++) h.service.wakeNow('email');
    expect(h.service.inFlightCount).toBe(OUTBOX_DISPATCH_WAKE_MAX_IN_FLIGHT);
    release();
    await h.service.onModuleDestroy();
  });

  it('opens no Redis connection until the first wake', () => {
    const h = make();
    expect((h.service as unknown as { connection: unknown }).connection).toBeNull();
  });
});
