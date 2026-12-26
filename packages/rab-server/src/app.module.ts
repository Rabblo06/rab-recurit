import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import cookieParser from 'cookie-parser';

import { coreDataSourceOptions } from './database/typeorm/core/core.datasource';
import { AuditModule } from './engine/core-modules/audit/audit.module';
import { AuthModule } from './engine/core-modules/auth/auth.module';
import { EmailModule } from './engine/core-modules/email/email.module';
import { PushModule } from './engine/core-modules/push/push.module';
import { TimerTriggerModule } from './engine/core-modules/timer-trigger/timer-trigger.module';
import { ShiftStatementWakeModule } from './engine/core-modules/statement-wake/shift-statement-wake.module';
import { BusinessScanWakeModule } from './engine/worker-shared/business-scan-wake.module';
import { OutboxDispatchWakeModule } from './engine/worker-shared/dispatch-wake/outbox-dispatch-wake.module';
import { PushHttpModule } from './engine/core-modules/push/push-http.module';
import { EnvironmentModule } from './engine/core-modules/environment/environment.module';
import { ExceptionHandlerModule } from './engine/core-modules/exception-handler/exception-handler.module';
import { HealthModule } from './engine/core-modules/health/health.module';
import { PermissionsModule } from './engine/core-modules/permissions/permissions.module';
import { AdminPanelModule } from './engine/core-modules/platform-admin/admin-panel.module';
import { PlatformAdminModule } from './engine/core-modules/platform-admin/platform-admin.module';
import { RealtimeGatewayModule } from './engine/core-modules/realtime/realtime-gateway.module';
import { ResourceScopeModule } from './engine/core-modules/resource-scope/resource-scope.module';
import { SecretEncryptionModule } from './engine/core-modules/secret-encryption/secret-encryption.module';
import { StorageModule } from './engine/core-modules/storage/storage.module';
import { TenantModule } from './engine/core-modules/tenant/tenant.module';
import { UserDeletionModule } from './engine/core-modules/user-deletion/user-deletion.module';
import { WorkspaceHostModule } from './engine/core-modules/workspace-host/workspace-host.module';
import { LoginHandoffModule } from './engine/core-modules/auth/login-handoff/login-handoff.module';
import { RabThrottlerModule } from './engine/core-modules/throttler/throttler.module';
import { AllExceptionsFilter } from './engine/filters/all-exceptions.filter';
import { InvalidTransitionFilter } from './engine/filters/invalid-transition.filter';
import { RequestContextMiddleware } from './engine/observability/request-context.middleware';
import { AttendanceModule } from './modules/attendance/attendance.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { NavigationModule } from './modules/navigation/navigation.module';
import { IdentityModule } from './modules/identity/identity.module';
import { MemberAccessModule } from './modules/identity/member-access/member-access.module';
import { PlatformAdminBootstrapModule } from './modules/identity/platform-admin-bootstrap/platform-admin-bootstrap.module';
import { ManagerModule } from './modules/manager/manager.module';
import { MembershipModule } from './modules/membership/membership.module';
import { ManagerWorkspaceModule } from './modules/manager-workspace/manager-workspace.module';
import { NotificationModule } from './modules/notification/notification.module';
import { OfferModule } from './modules/offer/offer.module';
import { PayrollModule } from './modules/payroll/payroll.module';
import { ReportsModule } from './modules/reports/reports.module';
import { SchedulingModule } from './modules/scheduling/scheduling.module';
import { SearchModule } from './modules/search/search.module';
import { TimelineModule } from './modules/timeline/timeline.module';
import { StaffModule } from './modules/staff/staff.module';
import { StaffDocumentModule } from './modules/staff/staff-document.module';
import { VenueModule } from './modules/venue/venue.module';
import { AiModule } from './modules/ai/ai.module';
import { LogicFunctionModule } from './modules/logic-function/logic-function.module';
import { LogicFunctionExecutionModule } from './modules/logic-function/logic-function-executor/logic-function-execution.module';
import { LogicFunctionRunnerModule } from './modules/logic-function/runner/logic-function-runner.module';
import { CacheControlMiddleware } from './engine/core-modules/http-cache/cache-control.middleware';
import { UuidPathParamsInterceptor } from './engine/interceptors/uuid-path-params.interceptor';

@Module({
  imports: [
    EnvironmentModule,
    // Phase X3.2: server errors to Sentry (when SENTRY_DSN is set) from AllExceptionsFilter's 500 branch.
    ExceptionHandlerModule,
    TypeOrmModule.forRoot(coreDataSourceOptions),
    HealthModule,
    RabThrottlerModule,
    TenantModule,
    SecretEncryptionModule,
    PermissionsModule,
    PlatformAdminModule,
    ResourceScopeModule,
    AdminPanelModule,
    StorageModule,
    AuditModule,
    EmailModule,
    PushModule,
    // Phase D-Q4b: timer-trigger producer (WORKER_TIMER_TRIGGERS; off by default = no Redis connection, no job).
    TimerTriggerModule,
    // Phase X J1b: pay-statement dispatcher wake after a payroll approval commits (bullmq mode only; writes nothing).
    ShiftStatementWakeModule,
    // Idle-quiet B2: wakes the business scans after a committed write (no Redis connection with planning off).
    BusinessScanWakeModule,
    OutboxDispatchWakeModule,
    PushHttpModule,
    UserDeletionModule,
    AuthModule,
    // Wave 3 lane H: host -> workspace routing context, registry-backed origin trust, the wrong-host 404.
    WorkspaceHostModule,
    LoginHandoffModule,
    IdentityModule,
    MemberAccessModule,
    // First platform administrator at boot from BOOTSTRAP_ADMIN_EMAIL (the bootstrap-admin command's own code path; one
    // attempt per start, fail closed without a crash loop). API only: CommandModule and WorkerModule never import it.
    PlatformAdminBootstrapModule,
    StaffModule,
    StaffDocumentModule,
    ManagerModule,
    MembershipModule,
    ManagerWorkspaceModule,
    VenueModule,
    SchedulingModule,
    NotificationModule,
    OfferModule,
    AttendanceModule,
    PayrollModule,
    ReportsModule,
    DashboardModule,
    NavigationModule,
    SearchModule,
    TimelineModule,
    RealtimeGatewayModule,
    // AI Phase 1 (docs/ai/PHASE1_PLAN.md): read-only assistant API. Off unless AI_ENABLED and the organisation's switch.
    AiModule,
    LogicFunctionModule,
    LogicFunctionExecutionModule.register({ imports: [LogicFunctionModule, LogicFunctionRunnerModule] }),
  ],
  providers: [
    // Order matters — Nest checks APP_FILTER providers in reverse
    // registration order (confirmed empirically: registering
    // AllExceptionsFilter second still made it run first and shadow
    // InvalidTransitionFilter, breaking every 409-on-bad-transition test).
    // AllExceptionsFilter must be declared first so InvalidTransitionFilter
    // — the more specific one — is actually checked first at runtime.
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_FILTER, useClass: InvalidTransitionFilter },
    // Malformed record identifiers are refused before any query (see UuidPathParamsInterceptor).
    { provide: APP_INTERCEPTOR, useClass: UuidPathParamsInterceptor },
  ],
})
export class AppModule implements NestModule {
  // Registered here, not only as `app.use(cookieParser())` in main.ts —
  // integration tests build this app via `Test.createTestingModule({imports:
  // [AppModule]})` + `app.init()`, which never runs main.ts's imperative
  // bootstrap() at all. Middleware living only there would silently never
  // apply under test, leaving `req.cookies` always undefined — exactly the
  // gap that made the web-session-cookie tests fail 401 instead of 200
  // before this was moved here.
  configure(consumer: MiddlewareConsumer): void {
    // P1A: registered FIRST so the request-correlation AsyncLocalStorage context wraps
    // cookie-parser, every guard, and every DB transaction/query for the whole request.
    consumer.apply(RequestContextMiddleware).forRoutes('*');
    // Owner H24: CacheControlMiddleware decides the Cache-Control of every response (engine/core-modules/http-cache), on
    // every path, including Nest's own 404 for an unknown route; it only wraps writeHead, so its place in the chain does
    // not matter. main.ts also installs it ahead of the body parsers. (Kept in this apply() call: the AI apply-boundary
    // static check, __tests__/static/ai-proposal-apply-boundary.spec.ts, counts the reviewed call sites.)
    consumer.apply(cookieParser(), CacheControlMiddleware).forRoutes('*');
  }
}
