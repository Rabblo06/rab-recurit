import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';

import { EntityCacheModule } from '../entity-cache/entity-cache.module';
import { EdgeProxyMiddleware } from './edge-proxy.middleware';
import { PublicWorkspaceHostController } from './public-workspace-host.controller';
import { WorkspaceHostConsistencyInterceptor } from './workspace-host-consistency.interceptor';
import { WorkspaceHostLookupService } from './workspace-host-lookup.service';
import { WorkspaceHostMiddleware } from './workspace-host.middleware';
import { WorkspaceHostResolverService } from './workspace-host-resolver.service';
import { WorkspaceOriginTrustService } from './workspace-origin-trust.service';

/**
 * Wave 3 lane H — workspace host routing (engine machinery: never imports from `modules/`). The middlewares (edge proxy
 * verdict, then workspace host) apply to every route; the interceptor is global (APP_INTERCEPTOR). EnvironmentModule and TenantModule are @Global.
 */
@Module({
  imports: [EntityCacheModule],
  controllers: [PublicWorkspaceHostController],
  providers: [
    WorkspaceHostLookupService,
    WorkspaceHostResolverService,
    WorkspaceOriginTrustService,
    WorkspaceHostMiddleware,
    EdgeProxyMiddleware,
    { provide: APP_INTERCEPTOR, useClass: WorkspaceHostConsistencyInterceptor },
  ],
  exports: [WorkspaceHostResolverService, WorkspaceOriginTrustService],
})
export class WorkspaceHostModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // BUG-001 option c: the edge-proxy verdict first (WorkspaceHostMiddleware reads it), then the workspace host.
    consumer.apply(EdgeProxyMiddleware, WorkspaceHostMiddleware).forRoutes('*');
  }
}
