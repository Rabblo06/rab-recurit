import { Queue } from 'bullmq';
import { bullmqJobOptionsOf, SCAN_QUEUES } from '../../worker-shared/queue-registry';
import { PLAN_BUCKET_MS, PLAN_MARGIN_MS, PlannedScanJobName, alignUp, currentBusinessScanCadenceAdopter, plannedJobId } from '../../worker-shared/business-scan-planning.contract';
import { currentBusinessScanWakerForTests, wakeBusinessScansAfterCommit } from './business-scan-wake-hook';
import { BusinessScanWakeService, planBucketOf } from './business-scan-wake.service';

/**
 * Idle-quiet B2 producer contract (no database; Redis only where stated, and then an UNREACHABLE one):
 *  - planning off (interval scheduler, combined shift scans, WORKER_BUSINESS_SCAN_PLANNING=off): no Redis connection, no
 *    Queue, no hook, nothing added — the pre-B2 behaviour;
 *  - a committed write that feeds a scan adds that scan's OWN job (metadata-only payload, the registry's scan options)
 *    at the end of the current pre-B2 interval bucket, only AFTER the outermost commit, never on rollback;
 *  - a re-plan on write moves the next run EARLIER than the planned one (or the fallback tick);
 *  - planAfterRun plans at due + margin, a retry at the pre-B2 cadence, and nothing when nothing is near.
 */
const UNREACHABLE = 'redis://127.0.0.1:1';
const BULLMQ = { WORKER_SCHEDULER: 'bullmq', NODE_ENV: 'production' };
const INTERVALS: Record<string, string> = {
  WORKER_OFFER_EXPIRY_INTERVAL_SECONDS: '300',
  WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS: '120',
  WORKER_REPLACEMENT_STAFF_INTERVAL_SECONDS: '120',
  WORKER_SHIFT_MONITOR_INTERVAL_SECONDS: '60',
  WORKER_ATTENDANCE_MONITOR_INTERVAL_SECONDS: '300',
  WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS: '300',
  WORKER_SHIFT_CANCELLATION_FOLLOWUP_INTERVAL_SECONDS: '60',
  WORKER_SHIFT_REPORT_SCHEDULER_INTERVAL_SECONDS: '300',
  WORKER_FINAL_TIMESHEET_INTERVAL_SECONDS: '300',
};
const NOW = 1_800_000_000_000 + 17_000;

type Sub = { afterTransactionCommit: (e: { queryRunner: unknown }) => unknown; afterTransactionRollback: (e: { queryRunner: unknown }) => unknown };
type AddCall = [string, object, Record<string, unknown> & { jobId: string; delay: number }];

function make(values: Record<string, string | undefined>) {
  const env = { get: (key: string) => (key === 'REDIS_URL' ? UNREACHABLE : (values[key] ?? INTERVALS[key])) };
  const service = new BusinessScanWakeService(env as never);
  const internals = service as unknown as { queues: Map<string, { add: jest.Mock; name: string; opts: { prefix?: string } }>; connection: unknown };
  const adds: Array<{ queue: string; call: AddCall }> = [];
  const realAdds = new Map<string, unknown>();
  for (const [name, queue] of internals.queues) {
    realAdds.set(name, queue.add);
    queue.add = jest.fn(async (...args: unknown[]) => {
      adds.push({ queue: name, call: args as AddCall });
      return undefined;
    });
  }
  const real = internals.connection;
  if (real) internals.connection = { status: 'ready' };
  const destroy = async () => {
    internals.connection = real;
    for (const [name, queue] of internals.queues) queue.add = realAdds.get(name) as jest.Mock;
    await service.onModuleDestroy();
  };
  const subscribers: Sub[] = [];
  const runner = { isReleased: false, isTransactionActive: true };
  const manager = { queryRunner: runner, connection: { subscribers } } as never;
  const commit = (outermost = true) => {
    runner.isTransactionActive = !outermost;
    subscribers.forEach((s) => s.afterTransactionCommit({ queryRunner: runner }));
  };
  const rollback = () => {
    runner.isTransactionActive = false;
    subscribers.forEach((s) => s.afterTransactionRollback({ queryRunner: runner }));
  };
  return { service, internals, adds, subscribers, manager, runner, commit, rollback, destroy };
}
const flush = () => new Promise((r) => setImmediate(r));
const jobsOf = (adds: Array<{ call: AddCall }>) => adds.map((a) => a.call[0]).sort();

describe('BusinessScanWakeService (idle-quiet B2)', () => {
  it('planning off: no Redis connection, no Queue, no hook, nothing added', async () => {
    for (const values of [{}, { WORKER_SCHEDULER: 'interval' }, { ...BULLMQ, WORKER_BUSINESS_SCAN_PLANNING: 'off' }, { ...BULLMQ, WORKER_SHIFT_SCAN_MODE: 'combined' }]) {
      const h = make(values);
      expect(h.service.enabled).toBe(false);
      expect(h.internals.connection).toBeNull();
      expect(h.internals.queues.size).toBe(0);
      expect(currentBusinessScanWakerForTests()).toBeNull();
      expect(h.service.afterCommit(h.manager, 'offer.sent')).toBe(false);
      expect(await h.service.planAfterRun('offer-expiry', { dueInMs: 1_000, didWork: false, failed: false }, NOW)).toBeNull();
      h.commit();
      await flush();
      expect(h.adds).toHaveLength(0);
      await h.destroy();
    }
  });

  it('enabled: the three scan queues under the resolved scan prefix; the hook is registered and removed on destroy', async () => {
    const h = make(BULLMQ);
    expect(h.service.enabled).toBe(true);
    expect([...h.internals.queues.keys()].sort()).toEqual([SCAN_QUEUES.offers, SCAN_QUEUES.reports, SCAN_QUEUES.shifts].sort());
    for (const q of h.internals.queues.values()) expect(q.opts.prefix).toBe('crewflow:production:bull');
    expect(currentBusinessScanWakerForTests()).not.toBeNull();
    expect(h.service.fallbackMs).toBe(1_800_000);
    expect(h.service.retryIntervalMs('offer-expiry')).toBe(300_000);
    await h.destroy();
    expect(currentBusinessScanWakerForTests()).toBeNull();
  });

  it('a write is published only after the OUTERMOST commit, as the scans\' own jobs (metadata-only payload, scan options)', async () => {
    const h = make(BULLMQ);
    expect(h.service.afterCommit(h.manager, 'offer.sent')).toBe(true);
    await flush();
    expect(h.adds).toHaveLength(0);
    h.commit(false); // savepoint release
    await flush();
    expect(h.adds).toHaveLength(0);
    h.commit(true);
    await flush();
    expect(jobsOf(h.adds)).toEqual(['offer-expiry', 'shift-report-scheduler']);
    for (const { queue, call } of h.adds) {
      const [, data, opts] = call;
      expect(data).toEqual({ v: 1 }); // no organisation, record or user id reaches Redis
      const { jobId, delay, ...rest } = opts;
      expect(rest).toEqual(bullmqJobOptionsOf(queue as never));
      expect(jobId).toMatch(/^crewflow-wake\.[a-z-]+\.\d+$/);
      expect(delay).toBeGreaterThanOrEqual(0);
    }
    await h.destroy();
  });

  it('rollback: nothing is ever added', async () => {
    const h = make(BULLMQ);
    expect(h.service.afterCommit(h.manager, 'attendance.clocked_in')).toBe(true);
    h.rollback();
    h.commit();
    await flush();
    expect(h.adds).toHaveLength(0);
    await h.destroy();
  });

  it('several audited actions in one transaction: ONE task waking the union of their scans', async () => {
    const h = make(BULLMQ);
    expect(h.service.afterCommit(h.manager, 'offer.sent')).toBe(true);
    expect(h.service.afterCommit(h.manager, 'shift.cancelled')).toBe(true);
    expect(h.service.afterCommit(h.manager, 'auth.login')).toBe(false); // feeds no scan
    h.commit();
    await flush();
    expect(jobsOf(h.adds)).toEqual(['offer-expiry', 'shift-cancellation-followup', 'shift-report-scheduler']);
    // The reused QueryRunner's next transaction gets a fresh task (the first one already ran).
    h.adds.length = 0;
    h.runner.isTransactionActive = true;
    expect(h.service.afterCommit(h.manager, 'offer.accepted')).toBe(true);
    h.commit();
    await flush();
    expect(jobsOf(h.adds)).toEqual(['manager-confirmation-timeout', 'shift-report-scheduler']);
    await h.destroy();
  });

  it('outside an open transaction (already committed): published at once', async () => {
    const h = make(BULLMQ);
    h.runner.isTransactionActive = false;
    expect(h.service.afterCommit(h.manager, 'offer.declined')).toBe(true);
    await flush();
    expect(jobsOf(h.adds)).toEqual(['replacement-staff', 'shift-report-scheduler']);
    await h.destroy();
  });

  it('the AuditService hook reaches the registered waker and never throws', async () => {
    const h = make(BULLMQ);
    h.runner.isTransactionActive = false;
    expect(() => wakeBusinessScansAfterCommit(h.manager, 'shift.cancelled')).not.toThrow();
    await flush();
    expect(jobsOf(h.adds)).toEqual(['shift-cancellation-followup', 'shift-report-scheduler']);
    await h.destroy();
    expect(() => wakeBusinessScansAfterCommit(h.manager, 'shift.cancelled')).not.toThrow(); // no waker: a no-op
  });

  it('wake timing: end of the current pre-B2 bucket + margin; writes in the same bucket share ONE job id', async () => {
    const h = make(BULLMQ);
    await h.service.wakeNow(['offer.sent'], NOW);
    await h.service.wakeNow(['offer.sent'], NOW + 1_000);
    const expiry = h.adds.filter((a) => a.call[0] === 'offer-expiry').map((a) => a.call[2]);
    expect(expiry).toHaveLength(2);
    expect(expiry[0].jobId).toBe(expiry[1].jobId);
    expect(expiry[0].delay).toBe(alignUp(NOW, 300_000) + PLAN_MARGIN_MS - NOW);
    expect(expiry[0].delay).toBeLessThanOrEqual(300_000 + PLAN_MARGIN_MS); // never later than the pre-B2 tick
    await h.destroy();
  });

  it('a re-plan on write moves the next run EARLIER than the plan / fallback it replaces', async () => {
    const h = make(BULLMQ);
    // A run found nothing near: nothing planned, the next run is the fallback tick (up to 1800 s away).
    expect(await h.service.planAfterRun('offer-expiry', { dueInMs: null, didWork: false, failed: false }, NOW)).toBeNull();
    expect(h.adds).toHaveLength(0);
    // A run planned an offer due in 25 min.
    const planned = await h.service.planAfterRun('offer-expiry', { dueInMs: 25 * 60_000, didWork: false, failed: false }, NOW);
    expect(planned).toBe(NOW + 25 * 60_000 + PLAN_MARGIN_MS);
    // A new offer is sent a moment later: its wake runs within the pre-B2 interval, well before the plan.
    await h.service.wakeNow(['offer.sent'], NOW + 1_000);
    const wake = h.adds.find((a) => a.call[0] === 'offer-expiry' && a.call[2].jobId.startsWith('crewflow-wake.'))!;
    expect(NOW + 1_000 + wake.call[2].delay).toBeLessThan(planned!);
    await h.destroy();
  });

  it('planAfterRun: due time → due + margin; failure / did work → the pre-B2 cadence; nothing near → nothing', async () => {
    const h = make(BULLMQ);
    expect(await h.service.planAfterRun('late-clock-in', { dueInMs: 60_000, didWork: false, failed: false }, NOW)).toBe(NOW + 60_000 + PLAN_MARGIN_MS);
    expect(await h.service.planAfterRun('late-clock-in', { dueInMs: undefined, didWork: false, failed: true }, NOW)).toBe(NOW + 300_000);
    expect(await h.service.planAfterRun('manager-confirmation-timeout', { dueInMs: null, didWork: true, failed: false }, NOW)).toBe(NOW + 120_000);
    expect(await h.service.planAfterRun('late-clock-in', { dueInMs: 2 * 3_600_000, didWork: false, failed: false }, NOW)).toBeNull();
    const delays = h.adds.map((a) => [a.call[0], a.call[2].delay, a.call[2].jobId.split('.')[0]]);
    expect(delays).toEqual([
      ['late-clock-in', 60_000 + PLAN_MARGIN_MS, 'crewflow-plan'],
      ['late-clock-in', 300_000, 'crewflow-plan'],
      ['manager-confirmation-timeout', 120_000, 'crewflow-plan'],
    ]);
    await h.destroy();
  });

  it('a plan never reuses the id bucket of the run that made it (a completed job id would swallow it for 1 h)', () => {
    // The running plan was due at or before now; its bucket is at most ceil(now / bucket).
    const now = 10 * PLAN_BUCKET_MS - 3_500;
    expect(planBucketOf(now + 1_000 + PLAN_MARGIN_MS, now)).toBe(Math.ceil(now / PLAN_BUCKET_MS) + 1);
    expect(planBucketOf(now + 60_000, now)).toBe(Math.ceil((now + 60_000) / PLAN_BUCKET_MS));
  });

  it('a failing add is logged by error name and swallowed: planning falls back to the fallback tick', async () => {
    const h = make(BULLMQ);
    for (const q of h.internals.queues.values()) q.add = jest.fn(async () => Promise.reject(new Error('READONLY')));
    expect(await h.service.planAfterRun('offer-expiry', { dueInMs: 1_000, didWork: false, failed: false }, NOW)).toBeNull();
    await expect(h.service.wakeNow(['offer.sent'], NOW)).rejects.toBeDefined();
    h.runner.isTransactionActive = false;
    expect(h.service.afterCommit(h.manager, 'offer.sent')).toBe(true); // the caller is never affected
    await flush();
    await h.destroy();
  });

  describe('review F1: the registered scheduler is the truth (flag mismatch between the API and the Worker)', () => {
    const registered = (every: number, jobs: readonly PlannedScanJobName[] = ['offer-expiry', 'late-clock-in']) =>
      new Map<PlannedScanJobName, number>(jobs.map((j) => [j, every]));
    /** Replaces the queues' add (opened on demand by the adoption) with a recorder. */
    const recordAdds = (h: ReturnType<typeof make>) => {
      const real = h.internals.connection;
      h.internals.connection = { status: 'ready' };
      const realAdds = new Map<string, unknown>();
      for (const [name, queue] of h.internals.queues) {
        realAdds.set(name, queue.add);
        queue.add = jest.fn(async (...args: unknown[]) => {
          h.adds.push({ queue: name, call: args as AddCall });
          return undefined;
        });
      }
      return async () => {
        h.internals.connection = real;
        for (const [name, queue] of h.internals.queues) queue.add = realAdds.get(name) as jest.Mock;
        await h.service.onModuleDestroy();
      };
    };

    it('registered every=1800000 with the Worker switch OFF: the planner is enabled for those scans, and plans with the registered fallback', async () => {
      const h = make({ ...BULLMQ, WORKER_BUSINESS_SCAN_PLANNING: 'off' });
      expect(h.service.enabled).toBe(false);
      expect(currentBusinessScanCadenceAdopter()).toBe(h.service);
      const report = h.service.adoptRegisteredCadence(registered(1_800_000));
      expect(h.service.enabled).toBe(true);
      expect(report.planned.sort()).toEqual(['late-clock-in', 'offer-expiry']);
      expect(report.disagreements).toEqual([
        'offer-expiry: registered every 1800000 ms > its interval 300000 ms but planning is off here (planning it anyway)',
        'late-clock-in: registered every 1800000 ms > its interval 300000 ms but planning is off here (planning it anyway)',
      ]);
      expect(h.service.plans('offer-expiry')).toBe(true);
      expect(h.service.plans('shift-monitor')).toBe(false); // its scheduler still ticks at the pre-B2 interval
      expect(h.service.fallbackMsOf('offer-expiry')).toBe(1_800_000);
      expect(currentBusinessScanWakerForTests()).not.toBeNull(); // wakes too, but only for the adopted scans
      const destroy = recordAdds(h);
      // Due in 20 min: within the registered 30 min tick, so it is planned (the pre-B2 cadence is kept).
      expect(await h.service.planAfterRun('offer-expiry', { dueInMs: 1_200_000, didWork: false, failed: false }, NOW)).toBe(NOW + 1_200_000 + PLAN_MARGIN_MS);
      expect(await h.service.planAfterRun('shift-monitor', { dueInMs: 1_000, didWork: false, failed: false }, NOW)).toBeNull();
      await h.service.wakeNow(['offer.confirmed'], NOW); // feeds shift-monitor (not adopted) and late-clock-in (adopted)
      expect(jobsOf(h.adds)).toEqual(['late-clock-in', 'offer-expiry']);
      await destroy();
      expect(currentBusinessScanCadenceAdopter()).toBeNull();
    });

    it('a scan that starts being planned gets exactly ONE immediate boot run (boot id of the registered slot), not one per pass', async () => {
      const add = jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as never);
      try {
        const h = make({ ...BULLMQ, WORKER_BUSINESS_SCAN_PLANNING: 'off' });
        h.service.adoptRegisteredCadence(registered(1_800_000, ['offer-expiry']), NOW);
        await flush();
        expect(add).toHaveBeenCalledTimes(1);
        const [name, data, opts] = add.mock.calls[0]! as unknown as [string, object, { jobId: string; delay: number }];
        expect(name).toBe('offer-expiry');
        expect(data).toEqual({ v: 1 });
        expect(opts.jobId).toBe(plannedJobId('boot', 'offer-expiry', alignUp(NOW, 1_800_000)));
        expect(opts.delay).toBe(0);
        h.service.adoptRegisteredCadence(registered(1_800_000, ['offer-expiry']), NOW + 60_000); // already planned: no new run
        await flush();
        expect(add).toHaveBeenCalledTimes(1);
        await h.service.onModuleDestroy();
      } finally {
        add.mockRestore();
      }
    });

    it('a registered tick at the pre-B2 interval leaves a switched-off Worker exactly pre-B2 (no connection, nothing planned)', async () => {
      const h = make({ ...BULLMQ, WORKER_BUSINESS_SCAN_PLANNING: 'off' });
      const report = h.service.adoptRegisteredCadence(registered(300_000));
      expect(report).toEqual({ planned: [], disagreements: [] });
      expect(h.service.enabled).toBe(false);
      expect(h.internals.queues.size).toBe(0);
      await h.destroy();
    });

    it('planning on here but a slower registered fallback: planned against the slower tick, and reported', async () => {
      const h = make(BULLMQ);
      const report = h.service.adoptRegisteredCadence(registered(3_600_000, ['offer-expiry']));
      expect(report.disagreements).toEqual(["offer-expiry: registered every 3600000 ms != this process's fallback 1800000 ms"]);
      expect(h.service.fallbackMsOf('offer-expiry')).toBe(3_600_000);
      expect(h.service.fallbackMsOf('late-clock-in')).toBe(1_800_000);
      expect(await h.service.planAfterRun('offer-expiry', { dueInMs: 2_400_000, didWork: false, failed: false }, NOW)).toBe(NOW + 2_400_000 + PLAN_MARGIN_MS);
      await h.destroy();
    });

    it('planning on here but the registered tick is the pre-B2 interval: still plans (harmless extra runs), reported', async () => {
      const h = make(BULLMQ);
      const report = h.service.adoptRegisteredCadence(registered(300_000, ['offer-expiry']));
      expect(report.disagreements).toEqual(['offer-expiry: registered every 300000 ms is its pre-B2 interval but planning is on here']);
      expect(h.service.plans('offer-expiry')).toBe(true);
      await h.destroy();
    });

    it('fails closed when it must plan and cannot (a malformed interval): the caller fails the boot', async () => {
      const env = { get: (k: string) => (k === 'REDIS_URL' ? UNREACHABLE : k === 'WORKER_OFFER_EXPIRY_INTERVAL_SECONDS' ? 'x' : ({ ...BULLMQ, WORKER_BUSINESS_SCAN_PLANNING: 'off' } as Record<string, string>)[k] ?? INTERVALS[k]) };
      const service = new BusinessScanWakeService(env as never); // switched off: constructs without reading the intervals
      expect(() => service.adoptRegisteredCadence(registered(1_800_000))).toThrow(/WORKER_OFFER_EXPIRY_INTERVAL_SECONDS/);
      expect(service.enabled).toBe(false);
      await service.onModuleDestroy();
    });
  });

  it('a malformed pre-B2 interval refuses to construct (fail closed, never a silent default)', () => {
    expect(() => new BusinessScanWakeService({ get: (k: string) => (k === 'REDIS_URL' ? UNREACHABLE : k === 'WORKER_OFFER_EXPIRY_INTERVAL_SECONDS' ? 'x' : ((BULLMQ as Record<string, string>)[k] ?? INTERVALS[k])) } as never)).toThrow(
      /WORKER_OFFER_EXPIRY_INTERVAL_SECONDS/,
    );
  });
});
