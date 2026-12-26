import { Global, Module } from '@nestjs/common';

import { BusinessScanWakeService } from '../core-modules/business-scan-wake/business-scan-wake.service';
import { BUSINESS_SCAN_PLANNER } from './business-scan-planning.contract';

/**
 * Idle-quiet B2: the business-scan wake / planner (API and Worker). Global so the processors resolve the one instance,
 * through BUSINESS_SCAN_PLANNER (the contract token; the Worker never imports the service class). With planning off
 * (interval mode, combined shift scans, WORKER_BUSINESS_SCAN_PLANNING=off) it opens no Redis connection. Kept on the worker
 * import surface (engine/worker-shared) because the Worker's module graph imports it.
 */
@Global()
@Module({
  providers: [BusinessScanWakeService, { provide: BUSINESS_SCAN_PLANNER, useExisting: BusinessScanWakeService }],
  exports: [BusinessScanWakeService, BUSINESS_SCAN_PLANNER],
})
export class BusinessScanWakeModule {}
