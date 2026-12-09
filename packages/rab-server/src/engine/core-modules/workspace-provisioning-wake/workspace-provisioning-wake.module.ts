import { Global, Module } from '@nestjs/common';

import { WorkspaceProvisioningWakeService } from './workspace-provisioning-wake.service';

/**
 * Idle-quiet G: the workspace provisioning wake (API only; the Worker and the CLI never import it). Global like
 * ShiftStatementWakeModule so ManagerWorkspaceService resolves the one instance (as an @Optional dependency).
 */
@Global()
@Module({
  providers: [WorkspaceProvisioningWakeService],
  exports: [WorkspaceProvisioningWakeService],
})
export class WorkspaceProvisioningWakeModule {}
