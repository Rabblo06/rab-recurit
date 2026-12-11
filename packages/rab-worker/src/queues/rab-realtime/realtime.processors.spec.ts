import { outboxDispatchWakeLaterJob } from '@rab/server/engine/worker-shared/dispatch-wake/outbox-dispatch-wake';
import { DEFAULT_RETRY_BACKOFF_SECONDS, runRealtimeOutboxPublishCycle } from './publish-outbox.job';
import { REALTIME_RETRY_WAKE_MARGIN_MS, realtimeRetryWakeAt, RealtimeScanProcessor } from './realtime.processors';

jest.mock('./publish-outbox.job', () => ({
  ...jest.requireActual('./publish-outbox.job'),
  runRealtimeOutboxPublishCycle: jest.fn(),
}));

/**
 * Idle-quiet B1 (security review L3): a retried realtime row is due DEFAULT_RETRY_BACKOFF_SECONDS after the DATABASE's
 * now(), but its follow-up wake is timed on the Worker's clock. With the database clock ahead of the Worker's, a wake with
 * too small a margin lands before the row is due, claims nothing, and leaves the row to the (long) safety sweep.
 */
describe('idle-quiet B1: the realtime retry wake under clock skew', () => {
  const cycle = runRealtimeOutboxPublishCycle as jest.MockedFunction<typeof runRealtimeOutboxPublishCycle>;
  const result = (retried: number) => ({ claimed: retried, published: 0, invalid: 0, retried, failed: 0, lostLease: 0 }) as never;
  const processorWith = (wakeAt: jest.Mock) =>
    new RealtimeScanProcessor(
      {
        get: () => ({
          runtimeDataSource: {},
          tenantContext: {},
          realtimePublish: jest.fn(),
          environmentService: { get: (key: string) => (key === 'REALTIME_ENABLED' ? true : 'test') },
          logger: { log: jest.fn() },
        }),
      } as never,
      { wakeAt } as never,
    );

  it('the margin is 5 s (the shift-statement follow-up margin), not 1 s', () => {
    expect(REALTIME_RETRY_WAKE_MARGIN_MS).toBe(5_000);
    expect(realtimeRetryWakeAt(1_000_000)).toBe(1_000_000 + DEFAULT_RETRY_BACKOFF_SECONDS * 1000 + 5_000);
  });

  it.each([0, 2_000, 4_999])('database clock %i ms ahead of the Worker: the wake (bucketed) still lands after the row is due', (skewMs) => {
    const workerNow = 1_796_772_541_526;
    // The row was marked during the run, at the latest at the run's end: available_at = dbNow + backoff, in Worker time
    // that is workerNow + skew + backoff.
    const rowDueInWorkerTime = workerNow + skewMs + DEFAULT_RETRY_BACKOFF_SECONDS * 1000;
    const wakeAt = realtimeRetryWakeAt(workerNow);
    expect(wakeAt).toBeGreaterThan(rowDueInWorkerTime);
    const job = outboxDispatchWakeLaterJob('realtime', wakeAt, workerNow);
    expect(workerNow + job.opts.delay).toBeGreaterThanOrEqual(wakeAt); // buckets round UP, never earlier
  });

  it('with 2 s of skew the old 1 s margin would have fired early (the regression this pins)', () => {
    const workerNow = 1_000_000;
    const rowDueInWorkerTime = workerNow + 2_000 + DEFAULT_RETRY_BACKOFF_SECONDS * 1000;
    expect(workerNow + DEFAULT_RETRY_BACKOFF_SECONDS * 1000 + 1_000).toBeLessThan(rowDueInWorkerTime);
  });

  it('every run that retries schedules a wake at the margin; a run that retries nothing schedules none', async () => {
    const wakeAt = jest.fn();
    const processor = processorWith(wakeAt);
    cycle.mockResolvedValueOnce(result(1));
    const before = Date.now();
    await processor.realtimeOutboxPublish();
    cycle.mockResolvedValueOnce(result(1)); // the woken run fails again: a second wake, not silence until the sweep
    await processor.realtimeOutboxPublish();
    cycle.mockResolvedValueOnce(result(0));
    await processor.realtimeOutboxPublish();
    expect(wakeAt).toHaveBeenCalledTimes(2);
    for (const [target, at] of wakeAt.mock.calls as Array<[string, number]>) {
      expect(target).toBe('realtime');
      expect(at - before).toBeGreaterThanOrEqual(DEFAULT_RETRY_BACKOFF_SECONDS * 1000 + 5_000);
    }
  });
});
