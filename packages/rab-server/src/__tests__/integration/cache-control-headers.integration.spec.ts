import 'reflect-metadata';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { NO_STORE } from '../../engine/core-modules/http-cache/cache-control-policy';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Owner H24 (23 Dec 2026) on the real app: EVERY API response is `Cache-Control: no-store` — authenticated JSON, payroll
 * and personal data, the notification ETag replies (#439, the 304 still works), every response that sets a cookie, every
 * error (401, 404, 400), and every registered route, whatever its method. Sign-out still sends `Clear-Site-Data: "cache"`.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

const PLACEHOLDER_ID = '00000000-0000-4000-8000-000000000000';

/** Express 5 route path → a concrete request path (`:param` → a well-formed id that matches nothing, `*splat` → `x`). */
function concretePath(routePath: string): string {
  return routePath
    .replace(/[{}]/g, '')
    .replace(/:[A-Za-z_]\w*/g, PLACEHOLDER_ID)
    .replace(/\*[A-Za-z_]\w*/g, 'x');
}

describeIfDb('H24: every API response is no-store', () => {
  jest.setTimeout(300_000);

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
    const org = await factory.createOrganisation('h24-cache');
    manager = await factory.createInternalManager(org, { permissions: 'all', label: 'h24-mgr' });
    token = await factory.login(manager, { applicationTarget: 'manager_web' });
  });

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
  });

  it.each([
    '/rest/v1/venues',
    '/rest/v1/shifts',
    '/rest/v1/offers',
    '/rest/v1/payroll/period?month=2026-12',
    '/rest/v1/payroll/runs',
    '/rest/v1/staff',
    '/rest/v1/attendance',
    '/rest/v1/reports/exports',
    '/rest/v1/profile',
    '/rest/v1/auth/me',
  ])('authenticated %s → no-store', async (path) => {
    const res = await get(path);
    expect(res.status).toBeLessThan(500);
    expect({ path, cacheControl: res.headers['cache-control'] }).toEqual({ path, cacheControl: NO_STORE });
  });

  it('the notification ETag replies are no-store; the ETag is kept and an If-None-Match still gets a no-store 304 (#439)', async () => {
    const first = await get('/rest/v1/notifications/unread-count');
    expect({ status: first.status, cacheControl: first.headers['cache-control'], etag: typeof first.headers.etag }).toEqual({ status: 200, cacheControl: NO_STORE, etag: 'string' });
    const again = await get('/rest/v1/notifications/unread-count').set('If-None-Match', first.headers.etag!);
    expect({ status: again.status, cacheControl: again.headers['cache-control'] }).toEqual({ status: 304, cacheControl: NO_STORE });
  });

  it('error answers are no-store: refused (401), outside the caller’s scope (404), unknown route (404), invalid input (400)', async () => {
    const results = await Promise.all([
      http().get('/rest/v1/payroll/period?month=2026-12'),
      get(`/rest/v1/staff/${PLACEHOLDER_ID}`),
      get('/rest/v1/no-such-route'),
      http().get('/no-such-page'),
      http().post('/rest/v1/auth/login').send({ organisationId: PLACEHOLDER_ID }),
    ]);
    expect(results.map((r) => ({ status: r.status, cacheControl: r.headers['cache-control'] }))).toEqual([
      { status: 401, cacheControl: NO_STORE },
      { status: 404, cacheControl: NO_STORE },
      { status: 404, cacheControl: NO_STORE },
      { status: 404, cacheControl: NO_STORE },
      { status: 400, cacheControl: NO_STORE },
    ]);
  });

  it('HEAD and OPTIONS answers are no-store', async () => {
    const head = await http().head('/rest/v1/venues').set('Authorization', `Bearer ${token}`);
    const options = await http().options('/rest/v1/venues');
    expect([head.headers['cache-control'], options.headers['cache-control']]).toEqual([NO_STORE, NO_STORE]);
  });

  it('a response that sets a cookie (web sign-in) is no-store; sign-out is no-store and sends Clear-Site-Data: "cache"', async () => {
    const login = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
    expect({ status: login.status, cookies: (login.headers['set-cookie']?.length ?? 0) > 0, cacheControl: login.headers['cache-control'] }).toEqual({
      status: 200,
      cookies: true,
      cacheControl: NO_STORE,
    });
    const own = login.body.accessToken as string;
    const logout = await http().post('/rest/v1/auth/logout').set('Authorization', `Bearer ${own}`).send({});
    expect({ status: logout.status, clearSiteData: logout.headers['clear-site-data'], cacheControl: logout.headers['cache-control'] }).toEqual({
      status: 204,
      clearSiteData: '"cache"',
      cacheControl: NO_STORE,
    });
  });

  // The route sweep runs last: it sends one unauthenticated request per registered route (no token, an empty body), so a
  // guard refuses it or validation rejects it, and no state is changed. A route a future change adds is swept too.
  it('every registered route, every method: the answer is no-store (static enumeration of the router)', async () => {
    const instance = app.getHttpAdapter().getInstance() as { router?: { stack: unknown[] }; _router?: { stack: unknown[] } };
    const stack = (instance.router ?? instance._router)?.stack ?? [];
    const routes: { method: string; path: string }[] = [];
    for (const layer of stack as { route?: { path: string | string[]; methods: Record<string, boolean> } }[]) {
      if (!layer.route) continue;
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const path of paths) for (const [method, on] of Object.entries(layer.route.methods)) if (on && method !== '_all') routes.push({ method: method.toUpperCase(), path });
    }
    expect(routes.length).toBeGreaterThan(100);

    const server = app.getHttpServer() as Server;
    if (!server.listening) await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    // Headers only: an event stream never ends, so the response is dropped as soon as its status line arrives.
    const answerOf = (method: string, path: string) =>
      new Promise<{ status: number; cacheControl: string | undefined }>((resolve, reject) => {
        const withBody = method !== 'GET' && method !== 'HEAD';
        const req = httpRequest(
          { host: '127.0.0.1', port, method, path, headers: withBody ? { 'content-type': 'application/json', 'content-length': '2' } : {} },
          (res) => {
            resolve({ status: res.statusCode ?? 0, cacheControl: res.headers['cache-control'] as string | undefined });
            res.destroy();
          },
        );
        req.setTimeout(20_000, () => req.destroy(new Error(`${method} ${path}: no answer in 20 s`)));
        req.on('error', reject);
        req.end(withBody ? '{}' : undefined);
      });

    const escaped: string[] = [];
    for (const { method, path } of routes) {
      const concrete = concretePath(path);
      const { status, cacheControl } = await answerOf(method, concrete);
      if (cacheControl !== NO_STORE) escaped.push(`${method} ${path} (${concrete}) → ${status} cache-control=${cacheControl ?? '(none)'}`);
    }
    expect(escaped).toEqual([]);
  });
});
