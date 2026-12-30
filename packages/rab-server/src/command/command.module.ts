import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { coreDataSourceOptions } from '../database/typeorm/core/core.datasource';
import { AuditModule } from '../engine/core-modules/audit/audit.module';
import { AuthModule } from '../engine/core-modules/auth/auth.module';
import { EmailModule } from '../engine/core-modules/email/email.module';
import { EnvironmentModule } from '../engine/core-modules/environment/environment.module';
import { PermissionsModule } from '../engine/core-modules/permissions/permissions.module';
import { PlatformAdminModule } from '../engine/core-modules/platform-admin/platform-admin.module';
import { SecretEncryptionModule } from '../engine/core-modules/secret-encryption/secret-encryption.module';
import { StorageModule } from '../engine/core-modules/storage/storage.module';
import { TenantModule } from '../engine/core-modules/tenant/tenant.module';
import { UserSessionBackfillService } from '../engine/core-modules/auth/token/backfill/user-session-backfill.service';
import { BootstrapAdminCommand } from './bootstrap-admin.command';
import { CacheFlushCommand } from './cache-flush.command';
import { ContainmentSuspendCommand } from './containment.command';
import { GrantPlatformAdminCommand } from './grant-platform-admin.command';
import { MfaBreakGlassResetCommand } from './mfa-break-glass-reset.command';
import { PingCommand } from './ping.command';
import { SecretRotationCommand } from './secret-rotation.command';
import { OutboxReplayCommand } from './outbox-replay.command';
import { AttendanceNoShowReviewReportCommand } from './attendance-no-show-review-report.command';
import { ShiftCompleteSettledCommand } from './shift-complete-settled.command';
import { ShiftNoShowBacklogCommand } from './shift-no-show-backlog.command';
import { OutboxOperationsService } from '../engine/core-modules/platform-admin/outbox-operations.service';
import { ThrottlerRedisClientModule } from '../engine/core-modules/throttler/throttler-redis-client.module';
import { SeedCommand } from './seed.command';
import { SeedQaCommand } from './seed-qa.command';
import { SeedAiDemoCommand } from './seed-ai-demo.command';
import { StorageMigrateLocalCommand } from './storage-migrate-local.command';
import { StorageReconcileCommand } from './storage-reconcile.command';
import { UserSessionBackfillCommand } from './user-session-backfill.command';
import { PayrollImportCalendarCommand } from './payroll-import-calendar.command';
import { PayrollCalendarService } from '../modules/payroll/services/payroll-calendar.service';
import { ResourceScopeModule } from '../engine/core-modules/resource-scope/resource-scope.module';

/**
 * A hand-assembled module graph for CLI commands — deliberately smaller than
 * AppModule (no HTTP controllers/guards), but AuthModule now transitively
 * needs EmailModule/AuditModule (both @Global() in AppModule, so easy to
 * forget here): AccountLifecycleService sends invites/resets and writes
 * audit entries, and AuthService's own set-password/forgot-password/
 * reset-password flows do the same. PermissionsModule is needed too —
 * AuditController's own PermissionGuard(AUDIT_VIEW) needs PermissionsService,
 * and @Global() only reaches providers that were imported *somewhere* in
 * this smaller graph, not into AppModule's.
 */
@Module({
  imports: [
    EnvironmentModule,
    TypeOrmModule.forRoot(coreDataSourceOptions),
    TenantModule,
    PermissionsModule,
    PlatformAdminModule,
    AuditModule,
    EmailModule,
    AuthModule,
    StorageModule,
    SecretEncryptionModule,
    ResourceScopeModule,
    ThrottlerRedisClientModule,
  ],
  providers: [
    PingCommand,
    PayrollImportCalendarCommand,
    PayrollCalendarService,
    SeedCommand,
    SeedQaCommand,
    // AI Part A (development only): the synthetic organisation for the real-model dev run.
    SeedAiDemoCommand,
    GrantPlatformAdminCommand,
    BootstrapAdminCommand,
    StorageReconcileCommand,
    StorageMigrateLocalCommand,
    ContainmentSuspendCommand,
    UserSessionBackfillService,
    UserSessionBackfillCommand,
    SecretRotationCommand,
    // Wave 5 lane OPS: audited FAILED-email replay (same service as the platform-admin endpoint).
    OutboxOperationsService,
    OutboxReplayCommand,
    ShiftCompleteSettledCommand,
    // Backend speed sweep item 4b (owner decision 2026-12-18): the one-off, read-only no-show backlog report.
    ShiftNoShowBacklogCommand,
    // BUG-004 deploy step: READ-ONLY review of seats already no_show before the deploy.
    AttendanceNoShowReviewReportCommand,
    // Step 6: clear one allow-listed cache namespace (never queues, rate limits or other keys).
    CacheFlushCommand,
    // H119 (owner 27 Dec): break-glass reset of ONE platform admin's two-factor, server shell only (an ops command).
    MfaBreakGlassResetCommand,
  ],
})
export class CommandModule {}
