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
      PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER: HEADER,
      PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL: jwksUrl,
      PLATFORM_ADMIN_IDENTITY_ASSERTION_ISSUER: ISSUER,
      PLATFORM_ADMIN_IDENTITY_ASSERTION_AUDIENCE: AUDIENCE,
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
      PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER: HEADER,
      // Nothing listens here (port 9 is discard): the fetch fails.
      PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL: 'http://127.0.0.1:9/cdn-cgi/access/certs',
      PLATFORM_ADMIN_IDENTITY_ASSERTION_ISSUER: ISSUER,
      PLATFORM_ADMIN_IDENTITY_ASSERTION_AUDIENCE: AUDIENCE,
    });
    const res = await get(ADMIN_ROUTE, adminToken, assertion({ email: admin.email }));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'AUTH_UNAVAILABLE' });
  });
});
