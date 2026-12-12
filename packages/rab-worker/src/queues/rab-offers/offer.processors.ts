import { Inject, Optional } from '@nestjs/common';

import { BUSINESS_SCAN_PLANNER } from '@rab/server/engine/worker-shared/business-scan-planning.contract';
import { runPlannedScan, ScanPlanner } from '../../core/scheduler/business-scan-planning';
import { Process, Processor } from '../../core/scheduler/decorators';
import { SCAN_QUEUES } from '../../core/scheduler/queue-registry';
import { WorkerDependencies } from '../../core/scheduler/worker-dependencies';
import { runConfirmationDeadlineBackstopScan, runManagerConfirmationDeadlineCycle, runOfferExpiryCycle } from './offer-expiry.job';
import { runReplacementStaffCycle } from './replacement-staff.job';

/**
 * Thin adapters — the pre-migration main.ts loop bodies, verbatim (see rab-email/email.processors.ts). Idle-quiet B2: each
 * body runs inside `runPlannedScan`, which only plans WHEN the scan runs next (no planner / planning off: the body alone).
 */
@Processor(SCAN_QUEUES.offers)
export class OfferScanProcessor {
  constructor(
    private readonly deps: WorkerDependencies,
    @Optional() @Inject(BUSINESS_SCAN_PLANNER) private readonly planner?: ScanPlanner,
  ) {}

  @Process('offer-expiry')
  async offerExpiry(): Promise<void> {
    const deps = this.deps.get();
    const { runtimeDataSource, tenantContext, notificationService, auditService, realtimeEventService, logger } = deps;
    const result = await runPlannedScan(
      this.planner,
      deps,
      'offer-expiry',
      () => runOfferExpiryCycle(runtimeDataSource, tenantContext, notificationService, auditService, realtimeEventService),
      (r) => r.expired > 0,
    );
    if (result.expired) logger.log(`offer expiry: expired=${result.expired}`);
  }

  /**
   * The scan job keeps its historical name (queue-registry pins); it now runs the manager-confirmation DEADLINE: the
   * due-work pointer cycle, then the backstop scan for offers without a pointer. It withdraws; it never confirms.
   */
  @Process('manager-confirmation-timeout')
  async managerConfirmationTimeout(): Promise<void> {
    const deps = this.deps.get();
    const { runtimeDataSource, tenantContext, notificationService, auditService, realtimeEventService, logger } = deps;
    const { pointer, scan } = await runPlannedScan(
      this.planner,
      deps,
      'manager-confirmation-timeout',
      async () => {
        const pointer = await runManagerConfirmationDeadlineCycle(runtimeDataSource, tenantContext, notificationService, auditService, realtimeEventService);
        const scan = await runConfirmationDeadlineBackstopScan(runtimeDataSource, tenantContext, notificationService, auditService, realtimeEventService);
        return { pointer, scan };
      },
      (r) => r.pointer.withdrawn + r.scan.withdrawn > 0,
    );
    if (pointer.withdrawn || scan.withdrawn) logger.log(`manager confirmation deadline: withdrawn=${pointer.withdrawn + scan.withdrawn} (pointer=${pointer.withdrawn} scan=${scan.withdrawn})`);
  }

  @Process('replacement-staff')
  async replacementStaff(): Promise<void> {
    const deps = this.deps.get();
    const { runtimeDataSource, tenantContext, notificationService, auditService, logger } = deps;
    const result = await runPlannedScan(
      this.planner,
      deps,
      'replacement-staff',
      () => runReplacementStaffCycle(runtimeDataSource, tenantContext, notificationService, auditService),
      (r) => r.created + r.noCandidates > 0,
    );
    if (result.created) logger.log(`replacement staff: created=${result.created} noCandidates=${result.noCandidates}`);
  }
}
