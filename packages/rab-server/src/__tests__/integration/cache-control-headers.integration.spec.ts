import 'reflect-metadata';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { NO_STORE, PRIVATE_NO_CACHE, routeCacheControl } from '../../engine/core-modules/http-cache/cache-control-policy';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Owner H24 (corrected 23 Dec 2026 11:05) on the real app: `no-store` on sign-in / sign-out / refresh / MFA / password
 * reset, account, security and admin settings, payroll, timesheets, attendance, staff personal details, every response
 * that sets a cookie and every error; `private, no-cache` plus an ETag on everything else, so an unchanged polled answer
 * is a 304 (#439). Sign-out sends `Clear-Site-Data: "cache", "storage"` (owner H113 b).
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

const isPrivateNoCache = (value: string | undefined) => !!value && value.startsWith(PRIVATE_NO_CACHE);

describeIfDb('H24: Cache-Control of every API response', () => {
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
    '/rest/v1/auth/me',
    '/rest/v1/auth/mfa',
    '/rest/v1/profile',
    '/rest/v1/profile/sessions',
    '/rest/v1/workspace/security',
    '/rest/v1/payroll/period?month=2026-12',
    '/rest/v1/payroll/runs',
    '/rest/v1/reports/exports',
    '/rest/v1/attendance',
    '/rest/v1/staff',
    '/rest/v1/managers',
    '/rest/v1/members',
    '/rest/v1/time-off',
    '/rest/v1/workspace',
    '/rest/v1/roles',
    '/rest/v1/audit-logs',
    '/rest/v1/Payroll/runs',
  ])('no-store list: authenticated %s → no-store', async (path) => {
    const res = await get(path);
    expect(res.status).toBeLessThan(500);
    expect({ path, cacheControl: res.headers['cache-control'] }).toEqual({ path, cacheControl: NO_STORE });
  });

  it.each(['/rest/v1/shifts', '/rest/v1/venues', '/rest/v1/offers', '/rest/v1/notifications/unread-count', '/rest/v1/notifications'])(
    'polled %s → private, no-cache with an ETag; unchanged → 304 private, no-cache (#439)',
    async (path) => {
      const first = await get(path);
      expect({ path, status: first.status, cacheControl: first.headers['cache-control'], etag: typeof first.headers.etag, cookie: first.headers['set-cookie'] }).toEqual({
        path,
        status: 200,
        cacheControl: PRIVATE_NO_CACHE,
        etag: 'string',
        cookie: undefined,
      });
      const again = await get(path).set('If-None-Match', first.headers.etag!);
      expect({ path, status: again.status, cacheControl: again.headers['cache-control'], body: again.text ?? '' }).toEqual({ path, status: 304, cacheControl: PRIVATE_NO_CACHE, body: '' });
    },
  );

  it('error answers are no-store: refused (401), outside the caller’s scope (404), unknown route (404), invalid input (400)', async () => {
    // One after another: parallel supertest calls on a server that is not listening race its ephemeral listen.
    const results: { status: number; headers: Record<string, string> }[] = [];
    for (const send of [
      () => http().get('/rest/v1/shifts'),
      () => get(`/rest/v1/shifts/${PLACEHOLDER_ID}`),
      () => get('/rest/v1/no-such-route'),
      () => http().get('/no-such-page'),
      () => http().post('/rest/v1/shifts').set('Authorization', `Bearer ${token}`).send({ organisationId: PLACEHOLDER_ID }),
    ]) results.push(await send());
    expect(results.map((r) => ({ status: r.status, cacheControl: r.headers['cache-control'] }))).toEqual([
      { status: 401, cacheControl: NO_STORE },
      { status: 404, cacheControl: NO_STORE },
      { status: 404, cacheControl: NO_STORE },
      { status: 404, cacheControl: NO_STORE },
      { status: 400, cacheControl: NO_STORE },
    ]);
  });

  it('HEAD and OPTIONS answers follow the route class', async () => {
    const head = await http().head('/rest/v1/venues').set('Authorization', `Bearer ${token}`);
    const options = await http().options('/rest/v1/payroll/runs');
    expect([head.headers['cache-control'], options.headers['cache-control']]).toEqual([PRIVATE_NO_CACHE, NO_STORE]);
  });

  it('sign-in (sets cookies), refresh and sign-out are no-store; sign-out sends Clear-Site-Data: "cache", "storage" (H113 b)', async () => {
    const login = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
    expect({ status: login.status, cookies: (login.headers['set-cookie']?.length ?? 0) > 0, cacheControl: login.headers['cache-control'] }).toEqual({
      status: 200,
      cookies: true,
      cacheControl: NO_STORE,
    });
    const cookies = (login.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    const refresh = await http().post('/rest/v1/auth/refresh').set('Cookie', cookies).send({});
    expect(refresh.headers['cache-control']).toBe(NO_STORE);
    const own = login.body.accessToken as string;
    const logout = await http().post('/rest/v1/auth/logout').set('Authorization', `Bearer ${own}`).send({});
    expect({ status: logout.status, clearSiteData: logout.headers['clear-site-data'], cacheControl: logout.headers['cache-control'] }).toEqual({
      status: 204,
      clearSiteData: '"cache", "storage"',
      cacheControl: NO_STORE,
    });
  });

  it('owner H113 (b): a plain 401 (no token, an unreadable token, a session already ended) never carries Clear-Site-Data', async () => {
    const noToken = await http().get('/rest/v1/auth/me');
    const badBearer = await http().get('/rest/v1/auth/me').set('Authorization', 'Bearer not-a-token');
    const login = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
    const ended = login.body.accessToken as string;
    expect((await http().post('/rest/v1/auth/logout').set('Authorization', `Bearer ${ended}`).send({})).status).toBe(204);
    const endedSession = await http().get('/rest/v1/auth/me').set('Authorization', `Bearer ${ended}`);
    for (const res of [noToken, badBearer, endedSession]) {
      expect({ status: res.status, clearSiteData: res.headers['clear-site-data'] }).toEqual({ status: 401, clearSiteData: undefined });
    }
  });

  // The route sweep runs last. Unauthenticated, every method (no token, an empty body: a guard refuses it or validation
  // rejects it, no state changes), then authenticated GETs. A route a future change adds is swept too.
  it('every registered route: no-store where H24 says so, private, no-cache otherwise, and never private, no-cache with a cookie', async () => {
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
    const answerOf = (method: string, path: string, bearer?: string) =>
      new Promise<{ status: number; cacheControl: string | undefined; setsCookie: boolean }>((resolve, reject) => {
        const withBody = method !== 'GET' && method !== 'HEAD';
        const headers: Record<string, string> = withBody ? { 'content-type': 'application/json', 'content-length': '2' } : {};
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
          resolve({ status: res.statusCode ?? 0, cacheControl: res.headers['cache-control'] as string | undefined, setsCookie: (res.headers['set-cookie']?.length ?? 0) > 0 });
          res.destroy();
        });
        req.setTimeout(20_000, () => req.destroy(new Error(`${method} ${path}: no answer in 20 s`)));
        req.on('error', reject);
        req.end(withBody ? '{}' : undefined);
      });

    const escaped: string[] = [];
    let privateAnswers = 0;
    const check = (label: string, concrete: string, answer: { status: number; cacheControl: string | undefined; setsCookie: boolean }) => {
      const mustBeNoStore = routeCacheControl(concrete) === NO_STORE || answer.status >= 400 || answer.setsCookie;
      const ok = mustBeNoStore ? answer.cacheControl === NO_STORE : isPrivateNoCache(answer.cacheControl);
      if (isPrivateNoCache(answer.cacheControl)) privateAnswers++;
      if (!ok) escaped.push(`${label} ${concrete} → ${answer.status} cache-control=${answer.cacheControl ?? '(none)'} cookie=${answer.setsCookie}`);
    };
    for (const { method, path } of routes) {
      const concrete = concretePath(path);
      check(method, concrete, await answerOf(method, concrete));
    }
    for (const { method, path } of routes.filter((r) => r.method === 'GET')) {
      const concrete = concretePath(path);
      check(`authenticated ${method}`, concrete, await answerOf(method, concrete, token));
    }
    expect(escaped).toEqual([]);
    expect(privateAnswers).toBeGreaterThan(5);
  });
});
