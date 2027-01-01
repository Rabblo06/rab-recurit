import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import { AppModule } from '../../../app.module';
import { applyGlobalValidationPipe } from '../../../engine/utils/global-validation-pipe';
import { PasswordHashingService } from '../../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { ManagerWorkspaceService } from '../../../modules/manager-workspace/services/manager-workspace.service';
import { createAdminDataSource } from './admin-datasource';
import { BootstrapTimer } from './bootstrap-trace';
import { TestIdentity, TestIdentityFactory } from './test-identities';

/**
 * Shared harness for manager-workspace-fresh-poll.integration.spec.ts (cache ON, the default) and
 * manager-workspace-fresh-poll-cache-off.integration.spec.ts (CORE_ENTITY_CACHE_ENABLED=false, the emergency off).
 * The two legs live in separate files because ConfigModule validates and freezes the environment when AppModule is first
 * loaded in a file (see lifecycle-env.ts), so a second boot in the same file cannot change a cache switch.
 */
export interface Harness {
  app: INestApplication;
  adminDataSource: DataSource;
  service: ManagerWorkspaceService;
  manager: TestIdentity;
}

/** Boots AppModule (with the environment this spec file froze at import) and creates one manager with a workspace. */
export async function bootHarness(label: string): Promise<Harness> {
  const __bt = new BootstrapTimer(`manager-workspace-fresh-poll-${label}`);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  __bt.mark('compile');
  const app = applyGlobalValidationPipe(moduleRef.createNestApplication());
  await app.init();
  __bt.mark('init');
  await app.get(DataSource).query('SELECT 1');
  __bt.mark('dbPing');
  __bt.log();
  const adminDataSource = createAdminDataSource();
  await adminDataSource.initialize();
  const factory = new TestIdentityFactory({
    app,
    dataSource: app.get(DataSource),
    adminDataSource,
    tenantContext: app.get(TenantContextService),
    passwordHashing: app.get(PasswordHashingService),
  });
  const org = await factory.createOrganisation(`fresh-poll-${label}`);
  const manager = await factory.createInternalManager(org, { permissions: 'production', label: `fresh-poll-${label}` });
  return { app, adminDataSource, service: app.get(ManagerWorkspaceService), manager };
}

export async function closeHarness(h: Harness | undefined): Promise<void> {
  await h?.adminDataSource?.destroy();
  await h?.app?.close();
}

export const ctxOf = (m: TestIdentity) => ({ organisationId: m.organisationId, workspaceId: m.workspaceId, userId: m.userId, role: '' });

/** Flips schema_status directly via raw SQL — exactly what the isolated provisioner does: a
 * write that bypasses `CoreEntityCacheService.invalidate()` entirely. */
export async function flipSchemaStatusDirectly(adminDataSource: DataSource, workspaceId: string, status: string): Promise<void> {
  await adminDataSource.query(`UPDATE core.manager_workspace SET schema_status = $1 WHERE id = $2`, [status, workspaceId]);
}
