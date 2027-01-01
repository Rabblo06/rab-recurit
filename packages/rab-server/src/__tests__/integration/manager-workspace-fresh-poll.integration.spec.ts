import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { ManagerWorkspaceService } from '../../modules/manager-workspace/services/manager-workspace.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { BootstrapTimer } from './helpers/bootstrap-trace';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Live finding (2026-10-12): `rab-worker`'s workspace-schema provisioner is an isolated,
 * privilege-separated raw-`pg` process with no NestJS DI and deliberately no Redis access — see
 * `provision-workspace-schema.ts`'s own doc comment. It writes `schema_status = 'READY'` straight
 * to Postgres via `core.mark_workspace_schema_ready()`, with no way to invalidate
 * `CoreEntityCacheService`'s cache for that row. Reproduced here by doing the same thing a real
 * provisioning run does — a raw SQL UPDATE outside the cache's own write path — and proving:
 * (a) the bug — an ordinary cached `getMine()` call still reports the stale status afterward, and
 * (b) the fix — `getMine(ctx, { skipCache: true })` (wired to `GET /manager-workspaces/me?fresh=1`,
 * used only by `WorkspacePreparationScreen`'s active poll) reads the real, current row instead.
 *
 * Owner decision 1 Jan 2027 12:30: `CORE_ENTITY_CACHE_ENABLED` is ON by default, so the skipCache legs below run on the
 * default (cached) path and are no longer vacuous. The uncached leg sets `CORE_ENTITY_CACHE_ENABLED=false` explicitly
 * (the emergency off) in its own app, so both paths stay covered.
 */
interface Harness {
  app: INestApplication;
  adminDataSource: DataSource;
  service: ManagerWorkspaceService;
  manager: TestIdentity;
}

/** Boots AppModule with `process.env` as it is now (each compile reads it) and creates one manager with a workspace. */
async function bootHarness(label: string): Promise<Harness> {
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

async function closeHarness(h: Harness | undefined): Promise<void> {
  await h?.adminDataSource?.destroy();
  await h?.app?.close();
}

const ctxOf = (m: TestIdentity) => ({ organisationId: m.organisationId, workspaceId: m.workspaceId, userId: m.userId, role: '' });

/** Flips schema_status directly via raw SQL — exactly what the isolated provisioner does: a
 * write that bypasses `CoreEntityCacheService.invalidate()` entirely. */
async function flipSchemaStatusDirectly(adminDataSource: DataSource, workspaceId: string, status: string): Promise<void> {
  await adminDataSource.query(`UPDATE core.manager_workspace SET schema_status = $1 WHERE id = $2`, [status, workspaceId]);
}

describe('manager workspace getMine — fresh-poll cache bypass (integration, the default: cache ON)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootHarness('on');
  }, 120_000);

  afterAll(async () => {
    await closeHarness(h);
  });

  it('runs with the core entity cache on (the default since 1 Jan 2027)', () => {
    expect(h.app.get(EnvironmentService).get('CORE_ENTITY_CACHE_ENABLED')).toBe(true);
  });

  it("proves the fix: getMine({ skipCache: true }) — the polling screen's own call path — reads the real, current status", async () => {
    await flipSchemaStatusDirectly(h.adminDataSource, h.manager.workspaceId!, 'CREATING');
    await h.service.getMine(ctxOf(h.manager)); // populates the (soon-to-be-stale) cache

    await flipSchemaStatusDirectly(h.adminDataSource, h.manager.workspaceId!, 'READY');
    const fresh = await h.service.getMine(ctxOf(h.manager), { skipCache: true });
    expect(fresh.schemaStatus).toBe('READY'); // FIX, confirmed: bypasses the stale cache entirely
  });

  it('skipCache never corrupts the cache for the NEXT ordinary (cached) caller', async () => {
    await flipSchemaStatusDirectly(h.adminDataSource, h.manager.workspaceId!, 'READY');
    await h.service.getMine(ctxOf(h.manager), { skipCache: true });
    const ordinary = await h.service.getMine(ctxOf(h.manager));
    expect(ordinary.schemaStatus).toBe('READY');
  });
});

describe('manager workspace getMine — uncached path (integration, CORE_ENTITY_CACHE_ENABLED=false, the emergency off)', () => {
  let h: Harness;
  let previous: string | undefined;

  beforeAll(async () => {
    previous = process.env.CORE_ENTITY_CACHE_ENABLED;
    process.env.CORE_ENTITY_CACHE_ENABLED = 'false';
    h = await bootHarness('off');
  }, 120_000);

  afterAll(async () => {
    await closeHarness(h);
    if (previous === undefined) delete process.env.CORE_ENTITY_CACHE_ENABLED;
    else process.env.CORE_ENTITY_CACHE_ENABLED = previous;
  });

  // With the cache switched off, `getOrFetch` takes its `if (!enabled) return fetch();` branch, so an ordinary getMine()
  // reflects a direct DB write immediately (the original live finding's control: the cache was not the "stuck on
  // Preparing" bug while it was off).
  it('an ordinary (uncached) getMine() reflects a direct DB write immediately', async () => {
    expect(h.app.get(EnvironmentService).get('CORE_ENTITY_CACHE_ENABLED')).toBe(false);
    await flipSchemaStatusDirectly(h.adminDataSource, h.manager.workspaceId!, 'CREATING');
    const first = await h.service.getMine(ctxOf(h.manager));
    expect(first.schemaStatus).toBe('CREATING');

    await flipSchemaStatusDirectly(h.adminDataSource, h.manager.workspaceId!, 'READY');
    const second = await h.service.getMine(ctxOf(h.manager));
    expect(second.schemaStatus).toBe('READY');
  });
});
