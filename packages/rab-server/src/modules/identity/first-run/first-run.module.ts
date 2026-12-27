import { Module } from '@nestjs/common';

import { AuthModule } from '../../../engine/core-modules/auth/auth.module';
import { RateLimitModule } from '../../../engine/core-modules/rate-limit/rate-limit.module';
import { FirstRunController } from './controllers/first-run.controller';
import { FirstRunService } from './services/first-run.service';
import { RetiredBootstrapAdminEnvWarning } from './services/retired-bootstrap-admin-env-warning';

/**
 * The first platform administrator, owner decision H66/H90 (a): the public first-run route (open only on an empty install,
 * under the bootstrap advisory lock, then closed for good) and the one warning for a retired BOOTSTRAP_ADMIN_* variable.
 * Imported by AppModule only (the API); the CLI keeps its own `bootstrap-admin` command, the Worker loads neither.
 * AuditService, TenantContextService and EnvironmentService come from their global modules; PasswordHashingService from
 * AuthModule; InvitationRateLimitService from RateLimitModule.
 */
@Module({
  imports: [AuthModule, RateLimitModule],
  controllers: [FirstRunController],
  providers: [FirstRunService, RetiredBootstrapAdminEnvWarning],
})
export class FirstRunModule {}
