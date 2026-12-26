import { Inject, Optional } from '@nestjs/common';

import { BUSINESS_SCAN_PLANNER } from '@rab/server/engine/worker-shared/business-scan-planning.contract';
import { discoverInWorkspaces } from '../../core/database/workspace-discovery';
import { runPlannedScan, ScanPlanner } from '../../core/scheduler/business-scan-planning';
import { Process, Processor } from '../../core/scheduler/decorators';
import { SCAN_QUEUES } from '../../core/scheduler/queue-registry';
import { WorkerDependencies } from '../../core/scheduler/worker-dependencies';
import { runAttendanceMonitorCycle } from './attendance-monitor.job';
import { runLateClockInCycle } from './late-clock-in.job';
import { runShiftCancellationFollowupCycle } from './shift-cancellation-followup.job';
import { armFromShiftMonitorDiscoveries } from '../rab-timer-triggers/timer-trigger-arming';
import { discoverShiftMonitorInWorkspace, processShiftMonitorDiscoveries, runShiftMonitorCycle } from './shift-monitor.job';

/**
 * Thin adapters — the pre-migration main.ts loop bodies, verbatim (see rab-email/email.processors.ts). Idle-quiet B2: each
 * body runs inside `runPlannedScan`, which only plans WHEN the scan runs next (no planner / planning off: the body alone).
 */
@Processor(SCAN_QUEUES.shifts)
export class ShiftScanProcessor {
  constructor(
    private readonly deps: WorkerDependencies,
    @Optional() @Inject(BUSINESS_SCAN_PLANNER) private readonly planner?: ScanPlanner,
  ) {}

  @Process('shift-monitor')
  async shiftMonitor(): Promise<void> {
    const deps = this.deps.get();
    const { runtimeDataSource, tenantContext, notificationService, auditService, environmentService, logger, timerTriggers, timerTriggerOutcomes } = deps;
    const clockInEarlyMinutes = environmentService.get('CLOCK_IN_EARLY_MINUTES');
    const arming = Boolean(timerTriggers && (timerTriggers.enabled('no-show') || timerTriggers.enabled('late-clock-in')));
    // WORKER_TIMER_TRIGGERS=off (default), or neither shift kind enabled: exactly the pre-D-Q4b call. Otherwise the same two
    // steps runShiftMonitorCycle runs (discover, then process) with D-Q4b's arming in between: it reuses the discovery rows
    // (no extra query) and never throws; the processing that follows is unchanged. Combined mode arms the same way
    // (shift-scan-combined.job.ts).
    const result = await runPlannedScan(
      this.planner,
      deps,
      'shift-monitor',
      () =>
        !arming
          ? runShiftMonitorCycle(runtimeDataSource, tenantContext, notificationService, auditService, clockInEarlyMinutes)
          : (async () => {
              const discoveries = await discoverInWorkspaces(runtimeDataSource, tenantContext, discoverShiftMonitorInWorkspace);
              await armFromShiftMonitorDiscoveries(timerTriggers, discoveries, { environmentService, logger, recordOutcome: timerTriggerOutcomes });
              return processShiftMonitorDiscoveries(tenantContext, { notificationService, auditService }, clockInEarlyMinutes, discoveries);
            })(),
      (r) => r.remindersSent + r.noShowsFlagged + r.postShiftTransitions > 0,
    );
    if (result.remindersSent || result.noShowsFlagged) {
      logger.log(`shift monitor: reminders=${result.remindersSent} noShows=${result.noShowsFlagged}`);
    }
  }

  @Process('attendance-monitor')
  async attendanceMonitor(): Promise<void> {
    const deps = this.deps.get();
    const { runtimeDataSource, tenantContext, notificationService, auditService, environmentService, logger } = deps;
    const result = await runPlannedScan(
      this.planner,
      deps,
      'attendance-monitor',
      () => runAttendanceMonitorCycle(runtimeDataSource, tenantContext, notificationService, auditService, environmentService.get('QR_POST_SHIFT_GRACE_MINUTES')),
      (r) => r.flagged > 0,
    );
    if (result.flagged) logger.log(`attendance monitor: flagged=${result.flagged}`);
  }

  @Process('late-clock-in')
  async lateClockIn(): Promise<void> {
    const deps = this.deps.get();
    const { runtimeDataSource, tenantContext, notificationService, auditService, environmentService, logger } = deps;
    const result = await runPlannedScan(
      this.planner,
      deps,
      'late-clock-in',
      () => runLateClockInCycle(runtimeDataSource, tenantContext, notificationService, auditService, environmentService.get('LATE_CLOCK_IN_GRACE_MINUTES')),
      (r) => r.flagged > 0,
    );
    if (result.flagged) logger.log(`late clock-in: flagged=${result.flagged}`);
  }

  /**
   * Phase D-Q4a: the combined shift scan. Scheduled only with WORKER_SHIFT_SCAN_MODE=combined, where main.ts replaces this
   * handler with the wired CombinedShiftScan (shift-scan-combined.job.ts: withCombinedShiftScan). Reaching THIS body means
   * it was invoked without that wiring: fail closed, never a silent no-op stamped as a successful scan.
   */
  @Process('shift-scan-combined')
  async shiftScanCombined(): Promise<void> {
    throw new Error('shift-scan-combined runs only when main.ts wires it (WORKER_SHIFT_SCAN_MODE=combined)');
  }

  @Process('shift-cancellation-followup')
  async shiftCancellationFollowup(): Promise<void> {
    const deps = this.deps.get();
    const { runtimeDataSource, tenantContext, notificationService, auditService, logger } = deps;
    const result = await runPlannedScan(
      this.planner,
      deps,
      'shift-cancellation-followup',
      () => runShiftCancellationFollowupCycle(runtimeDataSource, tenantContext, notificationService, auditService),
      (r) => r.assignmentsClosed + r.offersClosed + r.replacementRequestsCancelled > 0,
    );
    if (result.assignmentsClosed || result.replacementRequestsCancelled) {
      logger.log(`shift cancellation follow-up: assignments=${result.assignmentsClosed} offers=${result.offersClosed} replacementRequests=${result.replacementRequestsCancelled}`);
    }
  }
}
