import 'reflect-metadata';

// H243 (owner 2027-01-01 21:55, approved 2027-01-02 05:30): sign-in renewal on a shared venue Wi-Fi, end to end, with the
// REAL route throttler and the REAL renewal limiter (jest-setup.ts turns both off for every other suite). Production
// sizes: per-address ceiling 600 a minute (guard, before any database read), 5 a minute per (address, user) for a token
// that matches a stored row, 5 a minute per address (IPv6 /64) for anything else. Setup (sign-ins) runs with the switch
// on; every assertion runs with it off. Client addresses come from CF-Connecting-IP, honoured because loopback is a
// trusted proxy in this file (set before AppModule loads; restored in afterAll because Jest reuses the worker).
const ORIGINAL = {
  RAB_DISABLE_RATE_LIMIT: process.env.RAB_DISABLE_RATE_LIMIT,
  TRUSTED_PROXY_CIDRS: process.env.TRUSTED_PROXY_CIDRS,
};
process.env.TRUSTED_PROXY_CIDRS = '127.0.0.1/32,::1/128,::ffff:127.0.0.1/128';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { ThrottlerRedisClientProvider } from '../../engine/core-modules/throttler/throttler-redis-client.provider';
import { createAdminDataSource } from './helpers/admin-datasource';
import { clearLoginLimiterState, clearThrottleState } from './helpers/throttle-state';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

/** See login-attempt-limiter.integration.spec.ts: the auth-cache client's 150 ms budget flakes on a busy CI worker. */
const TEST_COMMAND_TIMEOUT_MS = 5_000;
const CEILING = 600;
const BURST = 5;

describeIfDb('H243 sign-in renewal on venue Wi-Fi: per address + user, unverified per address, ceiling first (REAL limits)', () => {
  jest.setTimeout(180_000);

  let app: INestApplication;
  let owner: DataSource;
  let dataSource: DataSource;
  let authRedis: AuthCacheRedisClientProvider;
  let throttlerRedis: ThrottlerRedisClientProvider;
  let productionCommandTimeout: number | undefined;
  /** Each staff member's mobile sign-in tokens; two sessions for `twoSessions`. */
  const staff: Array<TestIdentity & { tokens: { accessToken: string; refreshToken: string } }> = [];
  let twoSessions: { first: { accessToken: string; refreshToken: string }; second: { accessToken: string; refreshToken: string } };
  /** #654 review M2: one more session of another person, signed out during its test. */
  let signedOutLater: { accessToken: string; refreshToken: string };

  let lastOctet = 10;
  /** A fresh documentation address per test, so no bucket is shared with another test. */
  const freshIp = () => `198.51.100.${lastOctet++}`;
  const refresh = (ip: string, refreshToken: string) =>
    request(app.getHttpServer())
      .post('/rest/v1/auth/refresh')
      .set('CF-Connecting-IP', ip)
      .set('X-Client-Platform', 'mobile')
      .send({ refreshToken });
  const junk = () => randomBytes(32).toString('hex');
  const lookups = () => {
    const spy = jest.spyOn(dataSource, 'query');
    return {
      count: () => spy.mock.calls.filter(([sql]) => String(sql).includes('auth_find_refresh_token_org')).length,
      restore: () => spy.mockRestore(),
    };
  };

  beforeAll(async () => {
    process.env.RAB_DISABLE_RATE_LIMIT = 'true';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    dataSource = moduleRef.get(DataSource);
    authRedis = moduleRef.get(AuthCacheRedisClientProvider);
    throttlerRedis = moduleRef.get(ThrottlerRedisClientProvider);
    productionCommandTimeout = authRedis.client.options.commandTimeout;
    expect(productionCommandTimeout).toBeGreaterThan(0); // restored for the outage test, which runs production settings
    authRedis.client.options.commandTimeout = TEST_COMMAND_TIMEOUT_MS;

    const factory = new TestIdentityFactory({
      app,
      dataSource,
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h243' });
    const manager = seeded.managers[0]!;
    for (let i = 0; i < 3; i++) {
      const person = await factory.createStaff(seeded.organisation, { owner: manager, label: `h243s${i}` });
      staff.push({ ...person, tokens: await factory.loginTokens(person) });
    }
    const person = await factory.createStaff(seeded.organisation, { owner: manager, label: 'h243two' });
    twoSessions = { first: await factory.loginTokens(person), second: await factory.loginTokens(person) };
    signedOutLater = await factory.loginTokens(await factory.createStaff(seeded.organisation, { owner: manager, label: 'h243m2' }));

    await clearLoginLimiterState(authRedis.client);
    await clearThrottleState(throttlerRedis);
    process.env.RAB_DISABLE_RATE_LIMIT = 'false';
  });

  afterAll(async () => {
    process.env.RAB_DISABLE_RATE_LIMIT = 'true';
    if (authRedis?.client.status === 'ready') await clearLoginLimiterState(authRedis.client);
    if (throttlerRedis) await clearThrottleState(throttlerRedis);
    process.env.RAB_DISABLE_RATE_LIMIT = ORIGINAL.RAB_DISABLE_RATE_LIMIT;
    process.env.TRUSTED_PROXY_CIDRS = ORIGINAL.TRUSTED_PROXY_CIDRS;
    await owner?.destroy();
    await app?.close();
  });

  it('venue Wi-Fi: behind ONE address each verified person has their own 5 a minute; the 6th is 429 with Retry-After; the next person is unaffected', async () => {
    const ip = freshIp();
    const [a, b, c] = staff;
    for (let i = 0; i < BURST; i++) expect((await refresh(ip, a!.tokens.refreshToken)).status).toBe(200);
    const limited = await refresh(ip, a!.tokens.refreshToken);
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: 'REFRESH_RATE_LIMITED' });
    const retryAfter = Number(limited.headers['retry-after']);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect((await refresh(ip, b!.tokens.refreshToken)).status).toBe(200);
    expect((await refresh(ip, c!.tokens.refreshToken)).status).toBe(200);
  });

  it('abuse: a junk sender on the same address cannot lock out verified people (and no guessed value buys a fresh counter)', async () => {
    const ip = freshIp();
    // Five DIFFERENT made-up values: each is refused 401 and spends the address's one unverified budget.
    for (let i = 0; i < BURST; i++) expect((await refresh(ip, junk())).status).toBe(401);
    const sixth = await refresh(ip, junk());
    expect(sixth.status).toBe(429);
    expect(sixth.body).toMatchObject({ code: 'REFRESH_RATE_LIMITED' });
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(0);
    // Keeps sending: still 429. The people on that Wi-Fi keep renewing.
    for (let i = 0; i < 5; i++) expect((await refresh(ip, junk())).status).toBe(429);
    for (const person of staff) expect((await refresh(ip, person.tokens.refreshToken)).status).toBe(200);
  });

  it('abuse: the unverified budget is per /64 — another address in the same /64 is refused, another /64 is not, and verified people in the /64 still renew', async () => {
    const prefix = `2001:db8:${(0x100 + lastOctet++).toString(16)}:7`;
    for (let i = 0; i < BURST; i++) expect((await refresh(`${prefix}::${i + 1}`, junk())).status).toBe(401);
    expect((await refresh(`${prefix}:aaaa:bbbb:cccc:dddd`, junk())).status).toBe(429);
    expect((await refresh(`2001:db8:${(0x100 + lastOctet++).toString(16)}:8::1`, junk())).status).toBe(401);
    expect((await refresh(`${prefix}::99`, staff[0]!.tokens.refreshToken)).status).toBe(200);
  });

  it('abuse: a dead (signed-out) token spends its own budget at the address, never the real person\'s; their live session still renews', async () => {
    const ip = freshIp();
    const out = await request(app.getHttpServer())
      .post('/rest/v1/auth/logout')
      .set('Authorization', `Bearer ${twoSessions.first.accessToken}`)
      .set('X-Client-Platform', 'mobile')
      .send({ refreshToken: twoSessions.first.refreshToken });
    expect(out.status).toBe(204);
    for (let i = 0; i < BURST; i++) expect((await refresh(ip, twoSessions.first.refreshToken)).status).toBe(401);
    expect((await refresh(ip, twoSessions.first.refreshToken)).status).toBe(429);
    // Same person, same address, their other (live) session: the dead token's attempts were given back to them.
    for (let i = 0; i < BURST; i++) expect((await refresh(ip, twoSessions.second.refreshToken)).status).toBe(200);
  });

  it('#654 review M2: a junk sender emptying the address\'s unknown-value budget never turns a signed-out phone\'s 401 into a 429; that token backs off on its own', async () => {
    const ip = freshIp();
    for (let i = 0; i < BURST; i++) expect((await refresh(ip, junk())).status).toBe(401);
    expect((await refresh(ip, junk())).status).toBe(429); // the unknown-value budget at this address is now empty
    const out = await request(app.getHttpServer())
      .post('/rest/v1/auth/logout')
      .set('Authorization', `Bearer ${signedOutLater.accessToken}`)
      .set('X-Client-Platform', 'mobile')
      .send({ refreshToken: signedOutLater.refreshToken });
    expect(out.status).toBe(204);
    // The phone whose session ended gets its 401 ("sign in again"), not the junk sender's 429.
    expect((await refresh(ip, signedOutLater.refreshToken)).status).toBe(401);
    // The same signed-out token used 6 times in all: the 6th is 429 (its own bucket, 5 a minute).
    for (let i = 2; i <= BURST; i++) expect((await refresh(ip, signedOutLater.refreshToken)).status).toBe(401);
    const sixth = await refresh(ip, signedOutLater.refreshToken);
    expect(sixth.status).toBe(429);
    expect(sixth.body).toMatchObject({ code: 'REFRESH_RATE_LIMITED' });
  });

  it('abuse: the address ceiling (600 a minute) answers before any database read — even a valid token gets 429 and no lookup runs', async () => {
    const ip = freshIp();
    const counter = lookups();
    try {
      // Cheap unknown values fill the ceiling (after 5 they are 429 from the unverified bucket, after a lookup each).
      for (let i = 0; i < CEILING; i++) {
        const res = await refresh(ip, junk());
        expect([401, 429]).toContain(res.status);
      }
      expect(counter.count()).toBe(CEILING);
      const overJunk = await refresh(ip, junk());
      const overValid = await refresh(ip, staff[1]!.tokens.refreshToken);
      expect(overJunk.status).toBe(429);
      expect(overValid.status).toBe(429);
      expect(Number(overValid.headers['retry-after'])).toBeGreaterThan(0);
      expect(counter.count()).toBe(CEILING); // the guard refused both before the hash lookup
    } finally {
      counter.restore();
    }
  });

  it('a stolen live token used from a second address gets that address\'s own budget and never touches the first address\'s', async () => {
    const [home, elsewhere] = [freshIp(), freshIp()];
    const token = staff[2]!.tokens.refreshToken;
    for (let i = 0; i < BURST; i++) expect((await refresh(elsewhere, token)).status).toBe(200);
    expect((await refresh(elsewhere, token)).status).toBe(429);
    expect((await refresh(home, token)).status).toBe(200);
  });

  // Last: it takes the auth-cache Redis away for good (manual disconnect, no reconnect).
  it('Redis unavailable: every renewal fails closed with 503 RATE_LIMIT_UNAVAILABLE and Retry-After 5, renews nothing and revokes nothing', async () => {
    authRedis.client.options.commandTimeout = productionCommandTimeout;
    authRedis.client.disconnect();
    const ip = freshIp();
    const token = staff[0]!.tokens.refreshToken;
    for (const value of [token, junk()]) {
      const t0 = Date.now();
      const res = await refresh(ip, value);
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ code: 'RATE_LIMIT_UNAVAILABLE' });
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body.accessToken).toBeUndefined();
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    const [row] = await owner.query(`SELECT revoked_at FROM core.refresh_token WHERE token_hash = $1`, [createHash('sha256').update(token).digest('hex')]);
    expect(row).toBeDefined();
    expect(row.revoked_at).toBeNull();
  });
});
