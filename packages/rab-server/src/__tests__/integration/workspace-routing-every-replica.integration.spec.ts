// C2 (owner decision TO-5): the workspace routing cache ON for this suite only, before Nest's ConfigModule reads process.env
// (frozen at AppModule import). Every default, compose file and production environment keeps it OFF.
process.env.WORKSPACE_METADATA_CACHE_ENABLED = 'true';

import 'reflect-metadata';
import { ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { assertWorkspaceBlockCacheBumped, bumpEntityCacheAfterUpgrade } from '../../database/typeorm/scripts/migrate/owner-login/migrate-on-start';
import { OrganisationSuspendedGuard } from '../../engine/core-modules/auth/guards/organisation-suspended.guard';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { AuthContextCacheService } from '../../engine/core-modules/auth/services/auth-context-cache.service';
import { AuthSecuritySnapshotService } from '../../engine/core-modules/auth/services/auth-security-snapshot.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { SecurityVersionService } from '../../engine/core-modules/auth/services/security-version.service';
import { SessionValidityService } from '../../engine/core-modules/auth/services/session-validity.service';
import { CoreEntityCacheService } from '../../engine/core-modules/entity-cache/core-entity-cache.service';
import {
  WORKSPACE_ROUTING_EPOCH_ID,
  WORKSPACE_ROUTING_EPOCH_KIND,
  WorkspaceMetadataCacheService,
} from '../../engine/core-modules/entity-cache/workspace-metadata-cache.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { PlatformAdminService } from '../../engine/core-modules/platform-admin/platform-admin.service';
import { SchemaResolverService, WorkspaceRoutingError, workspaceSchemaName } from '../../engine/core-modules/tenant/schema-resolver.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { hwsCutoverBlockMarker } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/hws-cutover';
import { upgradeBlockMarker } from '../../engine/core-modules/upgrade/workspace-upgrade-block';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { overrideCutoverState } from './helpers/workspace-fixtures';

/**
 * C2 (owner decision TO-5, Phase D prerequisite: "blocked, cut-over and suspended workspaces refused on the next request on
 * every replica"). Real PostgreSQL and real Redis, the workspace routing cache ON:
 *
 *  - replica A is this process's AppModule (its own Redis client, its own SchemaResolverService / TenantContextService /
 *    AuthSecuritySnapshotService), also reached over HTTP;
 *  - replica B is a second, independent set of the same production classes on ITS OWN Redis connection, sharing only what
 *    two real replicas share: the one PostgreSQL database and the one Redis. (Two AppModules cannot share one process.)
 *
 * Each case warms the routing cache on both replicas, proves a cached resolution would still route if nothing cleared it
 * (the hazard), runs the production clearing that state change uses, and asserts the very next request on BOTH replicas is
 * refused. The writes that model a block / a cutover are the runner's own statements (workspace-command-runner.ts,
 * hws-cutover.ts) on the fixture connection; the clearing is the runner's own call (bumpEntityCacheAfterUpgrade, what
 * migrate-on-start and the cutover's flushBlockCache run). The suspension goes through the real HTTP route.
 */
const RUN = integrationTestDatabaseReady() && Boolean(process.env.REDIS_URL);
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(180_000);

interface Replica {
  name: string;
  tenantContext: TenantContextService;
  snapshot: AuthSecuritySnapshotService;
  routingCache: WorkspaceMetadataCacheService;
}

type Outcome = { routed: string } | { refused: string };

describeIfDb('workspace routing cache (C2): blocked, cut-over and suspended workspaces are refused on the next request on every replica', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let factory: TestIdentityFactory;
  let core: CoreEntityCacheService;
  let platformAdmin: PlatformAdminService;
  let replicaA: Replica;
  let replicaB: Replica;
  let replicaBRedis: AuthCacheRedisClientProvider;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    dataSource = moduleRef.get(DataSource);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    const tenantContext = moduleRef.get(TenantContextService);
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    core = moduleRef.get(CoreEntityCacheService);
    platformAdmin = moduleRef.get(PlatformAdminService);
    replicaA = {
      name: 'A',
      tenantContext,
      snapshot: moduleRef.get(AuthSecuritySnapshotService),
      routingCache: moduleRef.get(WorkspaceMetadataCacheService),
    };

    // Replica B: the same production classes, built by hand around the shared DataSource, on a SEPARATE Redis connection.
    const env = moduleRef.get(EnvironmentService);
    replicaBRedis = new AuthCacheRedisClientProvider(env);
    // The request-path profile has no offline queue: a command before the connection is ready is a plain miss. Wait, so
    // replica B really reads and writes the shared Redis from its first request on.
    const replicaARedis = moduleRef.get(AuthCacheRedisClientProvider);
    const started = Date.now();
    while ((replicaBRedis.client.status !== 'ready' || replicaARedis.client.status !== 'ready') && Date.now() - started < 10_000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect([replicaARedis.client.status, replicaBRedis.client.status]).toEqual(['ready', 'ready']);
    const routingCache = new WorkspaceMetadataCacheService(env, new CoreEntityCacheService(env, replicaBRedis));
    const tenantContextB = new TenantContextService(dataSource, new SchemaResolverService(routingCache));
    replicaB = {
      name: 'B',
      tenantContext: tenantContextB,
      snapshot: new AuthSecuritySnapshotService(dataSource, tenantContextB, new SessionValidityService(env), new SecurityVersionService(), new AuthContextCacheService(env, replicaBRedis)),
      routingCache,
    };
  });

  afterAll(async () => {
    await replicaBRedis?.onModuleDestroy();
    await app?.close();
    await adminDataSource?.destroy();
  });

  const ctxOf = (identity: TestIdentity) => ({ organisationId: identity.organisationId, workspaceId: identity.workspaceId, userId: identity.userId, role: '' });

  /** The routing step every API request and Worker bind passes through (TenantContextService → SchemaResolverService). */
  async function route(replica: Replica, identity: TestIdentity): Promise<Outcome> {
    try {
      return { routed: await replica.tenantContext.runInWorkspaceContext(ctxOf(identity), async (_m, schema) => schema) };
    } catch (error) {
      if (error instanceof WorkspaceRoutingError) return { refused: error.code };
      throw error;
    }
  }

  /** A request on a replica: JwtAuthGuard's security snapshot (live PostgreSQL), OrganisationSuspendedGuard, then routing. */
  async function requestOn(replica: Replica, identity: TestIdentity, token: string): Promise<Outcome> {
    const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string; sub: string; org: string };
    try {
      const security = await replica.snapshot.build({ sid: claims.sid, sub: claims.sub, org: claims.org, webSessionTokenHash: null });
      if (!security) return { refused: 'session' };
      const req = { path: '/rest/v1/staff', authContext: { userId: security.userId, organisationId: security.organisationId, workspaceId: security.workspaceId, role: '', security } };
      await new OrganisationSuspendedGuard(platformAdmin).canActivate({ switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext);
    } catch (error) {
      if (error instanceof UnauthorizedException) return { refused: 'unauthorized' };
      throw error;
    }
    return route(replica, identity);
  }

  /** Whether the shared Redis holds a reachable resolution for the workspace (a probe that never fills). */
  async function isCached(workspaceId: string): Promise<boolean> {
    try {
      await core.getOrFetch('workspace_schema_resolution', workspaceId, async () => Promise.reject(new Error('PROBE_MISS')), true);
      return true;
    } catch (error) {
      if (error instanceof Error && error.message === 'PROBE_MISS') return false;
      throw error;
    }
  }

  /** The runner's clearing after a block changed (migrate-on-start afterMigrations; the cutover's flushBlockCache). */
  async function runnerClearsTheCache(): Promise<void> {
    const lines: string[] = [];
    const bump = await bumpEntityCacheAfterUpgrade({ applied: ['workspace-upgrade-block'], env: process.env, log: (line) => lines.push(line) });
    expect({ bump, lines }).toMatchObject({ bump: 'bumped' });
    assertWorkspaceBlockCacheBumped(true, bump); // fatal (exit 68) in production if this had been a warning
  }

  async function setMigrationError(workspaceId: string, value: string | null): Promise<void> {
    await adminDataSource.query(`UPDATE core.workspace_schema_registry SET migration_error = $2 WHERE workspace_id = $1`, [workspaceId, value]);
  }

  async function warmBoth(identity: TestIdentity): Promise<string> {
    const schema = workspaceSchemaName(identity.workspaceId!);
    expect(await route(replicaA, identity)).toEqual({ routed: schema });
    expect(await route(replicaB, identity)).toEqual({ routed: schema });
    expect(await isCached(identity.workspaceId!)).toBe(true);
    return schema;
  }

  it('sanity: the routing cache is ON in both replicas, and each replica has its own Redis connection', () => {
    expect(replicaA.routingCache.isEnabled()).toBe(true);
    expect(replicaB.routingCache.isEnabled()).toBe(true);
    expect(replicaB.routingCache).not.toBe(replicaA.routingCache);
  });

  it('upgrade block → the next request is refused on every replica (503 "upgrading"); the unblock is served on the next request', async () => {
    const { managers } = await factory.createOrganisationWithManagers(1, { permissions: ['staff.view'] });
    const mgr = managers[0]!;
    const schema = await warmBoth(mgr);

    // The runner blocks the workspace (workspace-command-runner.ts: upgradeBlockMarker after a structural step failed).
    await setMigrationError(mgr.workspaceId!, upgradeBlockMarker('C2EveryReplica', 'TEST_STRUCTURE_MISMATCH'));
    // The hazard: with nothing cleared, both replicas still route the blocked workspace from the cached resolution.
    expect(await route(replicaA, mgr)).toEqual({ routed: schema });
    expect(await route(replicaB, mgr)).toEqual({ routed: schema });

    await runnerClearsTheCache();
    expect(await isCached(mgr.workspaceId!)).toBe(false);
    expect(await route(replicaA, mgr)).toEqual({ refused: 'upgrading' });
    expect(await route(replicaB, mgr)).toEqual({ refused: 'upgrading' });
    expect(await isCached(mgr.workspaceId!)).toBe(false); // a refusal is never cached

    // The step succeeds: the runner lifts the block and clears again; both replicas serve on the next request.
    await setMigrationError(mgr.workspaceId!, null);
    await runnerClearsTheCache();
    expect(await route(replicaB, mgr)).toEqual({ routed: schema });
    expect(await route(replicaA, mgr)).toEqual({ routed: schema });
  });

  it('HWS cut-over (block + copy started) → the next request is refused on every replica, until verified', async () => {
    const { managers } = await factory.createOrganisationWithManagers(1, { permissions: ['staff.view'] });
    const mgr = managers[0]!;
    const schema = await warmBoth(mgr);

    // The cutover blocks every eligible workspace, then marks its copy started (hws-cutover.ts setBlock / setState).
    await setMigrationError(mgr.workspaceId!, hwsCutoverBlockMarker('HWS_CUTOVER_PENDING'));
    const restoreState = await overrideCutoverState(adminDataSource, mgr.workspaceId!, mgr.organisationId, 'started');
    try {
      expect(await route(replicaA, mgr)).toEqual({ routed: schema }); // the hazard, as above
      await runnerClearsTheCache(); // the cutover's flushBlockCache
      expect(await route(replicaA, mgr)).toEqual({ refused: 'upgrading' });
      expect(await route(replicaB, mgr)).toEqual({ refused: 'upgrading' });

      // Fail closed even if the block marker were lost: 'started' alone is refused, and nothing was cached meanwhile.
      await setMigrationError(mgr.workspaceId!, null);
      expect(await route(replicaB, mgr)).toEqual({ refused: 'upgrading' });
      expect(await isCached(mgr.workspaceId!)).toBe(false);
    } finally {
      await setMigrationError(mgr.workspaceId!, null);
      await restoreState();
      await runnerClearsTheCache();
    }
    // Verified again (restored) and the block lifted: served on the next request on both replicas.
    expect(await route(replicaA, mgr)).toEqual({ routed: schema });
    expect(await route(replicaB, mgr)).toEqual({ routed: schema });
  });

  it('organisation suspension → the next request is refused on every replica, and no replica serves its cached routing', async () => {
    const adminOrg = await factory.createOrganisation();
    const admin = await factory.createInternalManager(adminOrg, { permissions: 'all', label: 'admin' });
    await factory.grantPlatformAdmin(admin.userId);
    const { organisation, managers } = await factory.createOrganisationWithManagers(1, { permissions: ['staff.view'] });
    const mgr = managers[0]!;
    const token = await factory.login(mgr);
    const schema = workspaceSchemaName(mgr.workspaceId!);

    // Warm: the real HTTP request on replica A, then the request pipeline on both replicas.
    expect((await http().get('/rest/v1/staff').set('Authorization', `Bearer ${token}`)).status).toBe(200);
    expect(await requestOn(replicaA, mgr, token)).toEqual({ routed: schema });
    expect(await requestOn(replicaB, mgr, token)).toEqual({ routed: schema });
    expect(await isCached(mgr.workspaceId!)).toBe(true);
    const epochBefore = Number(await core.currentEpoch(WORKSPACE_ROUTING_EPOCH_KIND, WORKSPACE_ROUTING_EPOCH_ID, true));

    const adminToken = await factory.login(admin); // a fresh sign-in is the step-up grant
    const suspended = await http()
      .post(`/rest/v1/admin/organisations/${organisation.id}/suspend`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'C2 every-replica refusal test', confirmSlug: organisation.slug });
    expect(suspended.status).toBe(201);

    // OrganisationSuspensionService cleared every workspace's routing after its commit (the routing epoch).
    expect(Number(await core.currentEpoch(WORKSPACE_ROUTING_EPOCH_KIND, WORKSPACE_ROUTING_EPOCH_ID, true))).toBeGreaterThan(epochBefore);
    for (const replica of [replicaA, replicaB]) {
      // The cached resolution is no longer served on this replica: its next lookup goes to PostgreSQL (here a sentinel).
      await expect(replica.routingCache.resolveSchema(mgr.workspaceId!, async () => Promise.reject(new Error('READ_POSTGRES')))).rejects.toThrow('READ_POSTGRES');
    }

    // And the next request is refused on both replicas (the live security snapshot), and over HTTP on replica A.
    expect(await requestOn(replicaA, mgr, token)).toEqual({ refused: expect.any(String) });
    expect(await requestOn(replicaB, mgr, token)).toEqual({ refused: expect.any(String) });
    expect((await http().get('/rest/v1/staff').set('Authorization', `Bearer ${token}`)).status).toBe(401);
  });
});
