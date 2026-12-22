import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { NO_STORE, PRIVATE_NO_CACHE } from '../../engine/core-modules/http-cache/cache-control-policy';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Owner WB3 (OWNER-ANSWERS-AUDIT-2026-12-19) on the real app: `private, no-cache` on authenticated JSON, `no-store` on
 * payroll and personal data, `Clear-Site-Data: "cache"` on sign-out. Unauthenticated and refused answers carry no
 * Cache-Control from the API, so the edge Worker adds `no-store` (owner L4, packages/rab-edge/src/worker.mjs).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('WB3 cache headers on representative routes', () => {
  jest.setTimeout(120_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let manager: TestIdentity;
  let token: string;
  const http = () => request(app.getHttpServer());
  const get = (path: string) => http().get(path).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    const org = await factory.createOrganisation('wb3-cache');
    manager = await factory.createInternalManager(org, { permissions: 'all', label: 'wb3-mgr' });
    token = await factory.login(manager, { applicationTarget: 'manager_web' });
  });

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
  });

  it.each(['/rest/v1/venues', '/rest/v1/shifts'])('authenticated JSON %s → private, no-cache', async (path) => {
    const res = await get(path);
    expect({ path, status: res.status, cacheControl: res.headers['cache-control'] }).toEqual({ path, status: 200, cacheControl: PRIVATE_NO_CACHE });
  });

  it.each(['/rest/v1/payroll/period?month=2026-12', '/rest/v1/payroll/runs', '/rest/v1/staff', '/rest/v1/attendance', '/rest/v1/reports/exports', '/rest/v1/profile', '/rest/v1/auth/me'])(
    'payroll and personal data %s → no-store',
    async (path) => {
      const res = await get(path);
      expect(res.status).toBeLessThan(500);
      expect({ path, cacheControl: res.headers['cache-control'] }).toEqual({ path, cacheControl: NO_STORE });
    },
  );

  it('the notification ETag replies keep their own private, no-cache (304 revalidation, #439)', async () => {
    const res = await get('/rest/v1/notifications/unread-count');
    expect({ status: res.status, cacheControl: res.headers['cache-control'], etag: typeof res.headers.etag }).toEqual({ status: 200, cacheControl: PRIVATE_NO_CACHE, etag: 'string' });
  });

  it('a refused request carries no Cache-Control from the API (the Worker adds no-store)', async () => {
    const res = await http().get('/rest/v1/payroll/period?month=2026-12');
    expect({ status: res.status, cacheControl: res.headers['cache-control'] }).toEqual({ status: 401, cacheControl: undefined });
  });

  it('sign-in answers (tokens) are no-store; sign-out sends Clear-Site-Data: "cache"', async () => {
    const login = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
    expect({ status: login.status, cacheControl: login.headers['cache-control'] }).toEqual({ status: 200, cacheControl: NO_STORE });
    const own = login.body.accessToken as string;
    const logout = await http().post('/rest/v1/auth/logout').set('Authorization', `Bearer ${own}`).send({});
    expect({ status: logout.status, clearSiteData: logout.headers['clear-site-data'], cacheControl: logout.headers['cache-control'] }).toEqual({
      status: 204,
      clearSiteData: '"cache"',
      cacheControl: NO_STORE,
    });
  });
});
