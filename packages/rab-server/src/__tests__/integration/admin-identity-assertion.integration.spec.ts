import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { EnvironmentVariables } from '../../engine/core-modules/environment/environment-variables';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Admin sign-in like Twenty, PR 7 (doc row 12): the optional platform-admin identity proxy, end to end — real HTTP, real
 * JwtAuthGuard and PlatformAdminGuard, a real platform admin in PostgreSQL, and a local JWKS server standing in for
 * Cloudflare Access (http on 127.0.0.1 is allowed outside production only). Each case is a real request to an Admin Panel
 * route and to an ordinary route.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

const ISSUER = 'https://crewflow-it.cloudflareaccess.com';
const AUDIENCE = 'crewflow-it-aud';
const HEADER = 'Cf-Access-Jwt-Assertion';
const ADMIN_ROUTE = '/rest/v1/admin/general';
const ORDINARY_ROUTE = '/rest/v1/auth/me';

describeIfDb('platform-admin identity proxy (PR 7, integration)', () => {
  jest.setTimeout(300_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let jwks: Server;
  let jwksUrl: string;
  let admin: TestIdentity;
  let adminToken: string;
  let managerToken: string;
  const overrides: Partial<Record<keyof EnvironmentVariables, unknown>> = {};
  const http = () => request(app.getHttpServer());

  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const otherKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const signer = new JwtService();
  const assertion = (claims: Record<string, unknown>, opts: { audience?: string; expiresIn?: number; key?: typeof keys.privateKey } = {}) =>
    signer.sign(claims, {
      privateKey: (opts.key ?? keys.privateKey).export({ type: 'pkcs8', format: 'pem' }).toString(),
      algorithm: 'RS256',
      keyid: 'it-1',
      issuer: ISSUER,
      audience: opts.audience ?? AUDIENCE,
      expiresIn: opts.expiresIn ?? 300,
    });
  const turnOn = () =>
    Object.assign(overrides, {
      SERVER_ADMIN_IDENTITY_ASSERTION_HEADER: HEADER,
      SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL: jwksUrl,
      SERVER_ADMIN_IDENTITY_ASSERTION_ISSUER: ISSUER,
      SERVER_ADMIN_IDENTITY_ASSERTION_AUDIENCE: AUDIENCE,
    });
  const get = (path: string, token: string, value?: string) => {
    const req = http().get(path).set('Authorization', `Bearer ${token}`);
    return value === undefined ? req : req.set(HEADER, value);
  };

  beforeAll(async () => {
    jwks = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'it-1', alg: 'RS256', use: 'sig' }] }));
    });
    await new Promise<void>((resolve) => jwks.listen(0, '127.0.0.1', resolve));
    jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/cdn-cgi/access/certs`;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    const env = moduleRef.get(EnvironmentService);
    const realGet = env.get.bind(env);
    jest.spyOn(env, 'get').mockImplementation(((key: keyof EnvironmentVariables) => (key in overrides ? overrides[key] : realGet(key))) as EnvironmentService['get']);
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource: owner, tenantContext: moduleRef.get(TenantContextService), passwordHashing: moduleRef.get(PasswordHashingService) });
    const org = await factory.createOrganisation('pr7-proxy');
    admin = await factory.createOrgAdmin(org, { platformAdmin: true });
    const { managers } = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'pr7-mgr' });
    adminToken = await factory.login(admin);
    managerToken = await factory.login(managers[0]!);
  });

  afterEach(() => {
    for (const key of Object.keys(overrides)) delete overrides[key as keyof EnvironmentVariables];
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
    await new Promise<void>((resolve) => jwks?.close(() => resolve()));
  });

  it('option off (the default): nothing changes — the admin needs no assertion anywhere', async () => {
    expect((await get(ADMIN_ROUTE, adminToken)).status).toBe(200);
    expect((await get(ORDINARY_ROUTE, adminToken)).status).toBe(200);
  });

  it('option on: the right assertion is accepted on the Admin Panel and on an ordinary route', async () => {
    turnOn();
    const ok = assertion({ email: admin.email.toUpperCase() });
    expect((await get(ADMIN_ROUTE, adminToken, ok)).status).toBe(200);
    expect((await get(ORDINARY_ROUTE, adminToken, ok)).status).toBe(200);
  });

  it.each<[string, () => string | undefined]>([
    ['missing assertion', () => undefined],
    ['wrong email', () => assertion({ email: 'someone-else@example.test' })],
    ['expired', () => assertion({ email: admin.email }, { expiresIn: -30 })],
    ['wrong audience', () => assertion({ email: admin.email }, { audience: 'another-app' })],
    ['bad signature', () => assertion({ email: admin.email }, { key: otherKeys.privateKey })],
  ])('option on, %s: 403 ADMIN_IDENTITY_ASSERTION_REQUIRED on every route the admin calls', async (_name, make) => {
    turnOn();
    for (const path of [ADMIN_ROUTE, ORDINARY_ROUTE]) {
      const res = await get(path, adminToken, make());
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED' });
    }
  });

  it('option on: a user who is not a platform admin is never asked for an assertion', async () => {
    turnOn();
    expect((await get(ORDINARY_ROUTE, managerToken)).status).toBe(200);
    // …and an assertion never makes them an admin.
    expect((await get(ADMIN_ROUTE, managerToken, assertion({ email: admin.email }))).status).toBe(403);
  });

  it('option on, keys cannot be fetched: 503 AUTH_UNAVAILABLE (fail closed), never a pass', async () => {
    Object.assign(overrides, {
      SERVER_ADMIN_IDENTITY_ASSERTION_HEADER: HEADER,
      // Nothing listens here (port 9 is discard): the fetch fails.
      SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL: 'http://127.0.0.1:9/cdn-cgi/access/certs',
      SERVER_ADMIN_IDENTITY_ASSERTION_ISSUER: ISSUER,
      SERVER_ADMIN_IDENTITY_ASSERTION_AUDIENCE: AUDIENCE,
    });
    const res = await get(ADMIN_ROUTE, adminToken, assertion({ email: admin.email }));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'AUTH_UNAVAILABLE' });
  });

  describe('#509 review fixes', () => {
    const ORIGIN = 'http://localhost:5173';
    const cookie = (session: string) => ({ Cookie: `crewflow_session=${session}`, Origin: ORIGIN });

    it('M1: an admin refused by the proxy can still sign out (bearer + refresh); afterwards the same bearer and refresh get 401, while /auth/me stays 403', async () => {
      turnOn();
      const { accessToken, refreshToken } = await factory.loginTokens(admin);
      expect((await get(ORDINARY_ROUTE, accessToken)).status).toBe(403); // refused without an assertion…
      const out = await http().post('/rest/v1/auth/logout').set('Authorization', `Bearer ${accessToken}`).set('X-Client-Platform', 'mobile').send({ refreshToken });
      expect(out.status).toBe(204); // …but logout works
      expect((await get(ORDINARY_ROUTE, accessToken, assertion({ email: admin.email }))).status).toBe(401);
      expect((await http().post('/rest/v1/auth/refresh').set('X-Client-Platform', 'mobile').send({ refreshToken })).status).toBe(401);
      // The exemption is logout only: another live session of the same admin is still refused on /auth/me.
      expect((await get(ORDINARY_ROUTE, adminToken)).status).toBe(403);
    });

    it('M1: the same for a web cookie session: logout 204 and clears the cookies, then the cookie is 401', async () => {
      turnOn();
      const login = await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: admin.email, password: admin.password, applicationTarget: 'manager_web' });
      expect(login.status).toBe(200);
      const session = ([] as string[]).concat(login.headers['set-cookie'] ?? []).find((c) => c.startsWith('crewflow_session='))!.split(';')[0]!.split('=')[1]!;
      expect((await http().get(ORDINARY_ROUTE).set(cookie(session))).status).toBe(403);
      const out = await http().post('/rest/v1/auth/logout').set(cookie(session)).send({});
      expect(out.status).toBe(204);
      expect(([] as string[]).concat(out.headers['set-cookie'] ?? []).some((c) => c.startsWith('crewflow_session=;'))).toBe(true);
      expect((await http().get(ORDINARY_ROUTE).set(cookie(session)).set(HEADER, assertion({ email: admin.email }))).status).toBe(401);
    });

    it('Admin Inspect: starting one and using one are both refused without an assertion (checked before inspect runs)', async () => {
      turnOn();
      const { managers } = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'pr7-inspect' });
      const start = await http().post(`/rest/v1/admin/inspect/${managers[0]!.userId}`).set('Authorization', `Bearer ${adminToken}`).send({});
      expect(start.status).toBe(403);
      expect(start.body).toMatchObject({ code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED' });
      const use = await get(ORDINARY_ROUTE, adminToken).set('x-inspect-session-id', '00000000-0000-4000-8000-000000000000');
      expect(use.status).toBe(403);
      expect(use.body).toMatchObject({ code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED' });
      // With the assertion the same requests get past the proxy check (start then meets its own step-up rule; an unknown
      // inspect id is ignored and the admin's own /auth/me answers).
      const started = await http().post(`/rest/v1/admin/inspect/${managers[0]!.userId}`).set('Authorization', `Bearer ${adminToken}`).set(HEADER, assertion({ email: admin.email })).send({});
      expect(started.body?.code).not.toBe('ADMIN_IDENTITY_ASSERTION_REQUIRED');
      expect((await get(ORDINARY_ROUTE, adminToken, assertion({ email: admin.email })).set('x-inspect-session-id', '00000000-0000-4000-8000-000000000000')).status).toBe(200);
    });

    it('realtime: connecting to the stream is refused without an assertion, before any stream opens', async () => {
      turnOn();
      Object.assign(overrides, { REALTIME_ENABLED: false }); // a passing request then gets the plain 204, never a held-open stream
      const refused = await http().get('/rest/v1/realtime/stream').set('Authorization', `Bearer ${adminToken}`);
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED' });
      expect((await http().get('/rest/v1/realtime/stream').set('Authorization', `Bearer ${adminToken}`).set(HEADER, assertion({ email: admin.email }))).status).toBe(204);
    });

    it('L5: a refusal writes a real audit_log row in PostgreSQL: the reason code and the admin’s id, no token and no email', async () => {
      turnOn();
      const token = assertion({ email: 'audit-probe-other@example.test' });
      expect((await get(ORDINARY_ROUTE, adminToken, token)).status).toBe(403);
      const rows = await owner.query<Array<{ actor_user_id: string; organisation_id: string; metadata: Record<string, unknown>; row: string }>>(
        `SELECT actor_user_id, organisation_id, metadata, row_to_json(a)::text AS row
           FROM core.audit_log a
          WHERE action = 'admin.identity_assertion_refused' AND actor_user_id = $1
          ORDER BY created_at DESC`,
        [admin.userId],
      );
      const mismatch = rows.find((r) => r.metadata?.reason === 'EMAIL_MISMATCH');
      expect(mismatch).toBeDefined();
      expect(mismatch!.organisation_id).toBe(admin.organisationId);
      expect(mismatch!.metadata).toEqual({ reason: 'EMAIL_MISMATCH' });
      for (const r of rows) {
        expect(r.row).not.toContain(token);
        expect(r.row).not.toContain('audit-probe-other');
        expect(r.row.toLowerCase()).not.toContain(admin.email.toLowerCase());
      }
    });
  });
});
