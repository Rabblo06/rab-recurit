import type { BusinessScanPlanner, PlannedScanJobName } from '@rab/server/engine/worker-shared/business-scan-planning.contract';
import { nextDueInMs, NextDueSettings } from './next-due-queries';
import type { WorkerJobDependencies } from './worker-dependencies';

/** What the planned-scan wrapper needs from the planner (BusinessScanWakeService, injected as BUSINESS_SCAN_PLANNER). */
export type ScanPlanner = BusinessScanPlanner;

/** The validated environment settings the next-due queries need — the SAME keys the processors pass to the cycles. */
export function nextDueSettingsOf(environmentService: WorkerJobDependencies['environmentService']): NextDueSettings {
  return {
    lateClockInGraceMinutes: environmentService.get('LATE_CLOCK_IN_GRACE_MINUTES'),
    clockInEarlyMinutes: environmentService.get('CLOCK_IN_EARLY_MINUTES'),
    clockOutGraceMinutes: environmentService.get('QR_POST_SHIFT_GRACE_MINUTES'),
    reportAvailableBeforeMinutes: environmentService.get('REPORT_AVAILABLE_BEFORE_MINUTES'),
  };
}

/**
 * Idle-quiet B2: runs one business scan's UNCHANGED cycle, then plans its next run (business-scan-planning.contract.ts).
 *
 *  - Planning off (no planner, interval mode, combined shift scans, WORKER_BUSINESS_SCAN_PLANNING=off): `cycle()` exactly,
 *    nothing else — the pre-B2 behaviour. (`planner.plans(jobName)` is also true when the Worker adopted a slower
 *    registered fallback scheduler for this scan, whatever its own switch says — review F1.)
 *  - The cycle throws: a retry is planned one pre-B2 interval later, then the error propagates unchanged (the scan is
 *    still recorded as failed).
 *  - Otherwise: the read-only next-due query (next-due-queries.ts) and `planAfterRun`. A failing next-due query is logged
 *    and planned as "unknown" (a retry one pre-B2 interval later — fail closed, never "never").
 * The cycle's result is returned unchanged; planning never changes what the cycle did or returns.
 */
export async function runPlannedScan<R>(
  planner: ScanPlanner | undefined,
  deps: Pick<WorkerJobDependencies, 'runtimeDataSource' | 'tenantContext' | 'environmentService' | 'logger'>,
  jobName: PlannedScanJobName,
  cycle: () => Promise<R>,
  didWork: (result: R) => boolean,
): Promise<R> {
  if (!planner?.plans(jobName)) return cycle();
  let result: R;
  try {
    result = await cycle();
  } catch (error) {
    await planner.planAfterRun(jobName, { dueInMs: undefined, didWork: false, failed: true }).catch(() => null);
    throw error;
  }
  let dueInMs: number | null | undefined;
  try {
    dueInMs = await nextDueInMs(deps.runtimeDataSource, deps.tenantContext, jobName, nextDueSettingsOf(deps.environmentService));
  } catch (error) {
    deps.logger.warn(`${jobName}: next-due query failed (${(error as Error)?.name ?? 'Error'}); retrying at the scan's interval`);
    dueInMs = undefined;
  }
  await planner.planAfterRun(jobName, { dueInMs, didWork: didWork(result), failed: false }).catch(() => null);
  return result;
}
