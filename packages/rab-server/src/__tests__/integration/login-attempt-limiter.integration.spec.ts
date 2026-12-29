import 'reflect-metadata';

// Wave 1 lane A (finding D-A1); Twenty's three buckets since 2026-12-26 (ADMIN-SIGNIN-LIKE-TWENTY.md row 6). This file
// runs the REAL password sign-in limiter (jest-setup.ts disables it, together with the route throttler, for every other
// suite). The bucket SHAPES are production's; the sizes are scaled down so every edge is reachable quickly: per
// (email, IP) a burst of 3 refilling one token per second, per IP a burst of 8 across all emails (one token per 75 s),
// and an account-wide ceiling of 6 across all IPs (one token per 100 s). The production defaults (10 / 50 / 100 per
// 15 minutes) are pinned by env.validation.spec.ts and login-attempt-limiter.service.spec.ts. Set before AppModule is
// loaded (ConfigModule validates then); restored in afterAll because Jest reuses the worker for the next file.
const ORIGINAL = {
  RAB_DISABLE_RATE_LIMIT: process.env.RAB_DISABLE_RATE_LIMIT,
  AUTH_LOGIN_EMAIL_IP_BURST: process.env.AUTH_LOGIN_EMAIL_IP_BURST,
  AUTH_LOGIN_EMAIL_IP_WINDOW_SECONDS: process.env.AUTH_LOGIN_EMAIL_IP_WINDOW_SECONDS,
  AUTH_LOGIN_IP_BURST: process.env.AUTH_LOGIN_IP_BURST,
  AUTH_LOGIN_IP_WINDOW_SECONDS: process.env.AUTH_LOGIN_IP_WINDOW_SECONDS,
  AUTH_LOGIN_ACCOUNT_BURST: process.env.AUTH_LOGIN_ACCOUNT_BURST,
  AUTH_LOGIN_ACCOUNT_WINDOW_SECONDS: process.env.AUTH_LOGIN_ACCOUNT_WINDOW_SECONDS,
};
const EMAIL_IP_BURST = 3;
const IP_BURST = 8;
const ACCOUNT_BURST = 6;
process.env.RAB_DISABLE_RATE_LIMIT = 'false';
process.env.AUTH_LOGIN_EMAIL_IP_BURST = String(EMAIL_IP_BURST);
process.env.AUTH_LOGIN_EMAIL_IP_WINDOW_SECONDS = '3';
process.env.AUTH_LOGIN_IP_BURST = String(IP_BURST);
process.env.AUTH_LOGIN_IP_WINDOW_SECONDS = '600';
process.env.AUTH_LOGIN_ACCOUNT_BURST = String(ACCOUNT_BURST);
process.env.AUTH_LOGIN_ACCOUNT_WINDOW_SECONDS = '600';

import { HttpException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { AuthService } from '../../engine/core-modules/auth/services/auth.service';
import { LIMITER_EMAIL_KEY_SQL, LoginAttemptLimiterService, limiterEmailIdentifier, limiterIpIdentifier } from '../../engine/core-modules/auth/services/login-attempt-limiter.service';
import { MfaLoginService } from '../../engine/core-modules/auth/services/mfa-login.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TOKEN_BUCKET_SCRIPT } from '../../engine/core-modules/rate-limit/token-bucket';
import { PasswordResetTokenService } from '../../engine/core-modules/auth/token/services/password-reset-token.service';
import { PasswordResetTokenPurpose } from '@rab/shared';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { ThrottlerRedisClientProvider } from '../../engine/core-modules/throttler/throttler-redis-client.provider';
import { createAdminDataSource } from './helpers/admin-datasource';
import { clearLoginLimiterState, clearThrottleState } from './helpers/throttle-state';
import { codeAt, earlyInStep, secretFromOtpauth } from './helpers/mfa-test-kit';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

type Outcome = { status: number; body: Record<string, unknown> };

/**
 * The limiter shares `AuthCacheRedisClientProvider`'s client, whose production `commandTimeout` is 150 ms today (a cache read must
 * never make a request wait). ioredis arms that timer when the command is WRITTEN, and Node runs expired timers before it
 * reads the socket, so any event-loop stall longer than 150 ms between the write and the reply (a major GC of a Jest worker
 * that has already run a whole shard of AppModule suites, a busy CI host) fails the command with "Command timed out" and
 * the limiter correctly fails closed with 503 — on an attempt this file expects to be 401 or 429. Run alone the heap is
 * small and it passes; in a full shard it flaked. This file tests the limiter's bucket arithmetic and its fail-closed
 * behaviour when Redis is GONE, not the latency budget, so the timeout is raised for the timing-sensitive tests below and
 * restored to the production value before the "Redis unavailable" test, which therefore still runs the exact production
 * client configuration. Every assertion is unchanged.
 */
const TEST_COMMAND_TIMEOUT_MS = 5_000;

describeIfDb('password sign-in limiter — Twenty\'s buckets: per (email, IP), per IP, per email account-wide (REAL limiter)', () => {
  jest.setTimeout(180_000);

  let app: INestApplication;
  let owner: DataSource;
  let auth: AuthService;
  let authRedis: AuthCacheRedisClientProvider;
  let throttlerRedis: ThrottlerRedisClientProvider;
  let factory: TestIdentityFactory;
  let tenantContext: TenantContextService;
  let resetTokens: PasswordResetTokenService;
  let limiter: LoginAttemptLimiterService;
  let mfaLogin: MfaLoginService;
  let organisationId: string;
  let productionCommandTimeout: number | undefined;
  const managers: TestIdentity[] = [];
  let next = 0;
  const freshManager = () => managers[next++]!;

  /** Service-level call (CLAUDE.md layer 2): what every transport reaches. Never throws; returns the HTTP outcome. */
  const attempt = async (email: string, password: string, ip: string): Promise<Outcome> => {
    try {
      await auth.login({ email, password }, { ip, userAgent: 'jest-limiter' });
      return { status: 200, body: {} };
    } catch (error) {
      if (error instanceof HttpException) return { status: error.getStatus(), body: error.getResponse() as Record<string, unknown> };
      throw error;
    }
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** The stored level of an IP bucket (a missing key is a full bucket). Read straight from Redis, so a lower bound. */
  const ipLevel = async (ip: string) => {
    const level = await authRedis.client.hget(limiter.keyFor('ip', limiterIpIdentifier(ip)), 'level');
    return level === null ? IP_BURST : Number(level);
  };
  const resetPasswordOf = async (who: TestIdentity, ip: string) => {
    const { token } = await tenantContext.runInTenantContext({ organisationId, workspaceId: null, userId: who.userId, role: '' }, (manager) =>
      resetTokens.issue(manager, { organisationId, userId: who.userId, purpose: PasswordResetTokenPurpose.FORGOT_PASSWORD }),
    );
    const newPassword = `Fresh-${randomUUID().slice(0, 8)}-Aa1`;
    await auth.resetPassword({ token, newPassword }, { ip });
    who.password = newPassword;
  };
  /** Enrols TOTP through the real self-service routes (the sign-in for the bearer token runs from its own address). */
  const enrol = async (who: TestIdentity): Promise<Buffer> => {
    const signedIn = await auth.login({ email: who.email, password: who.password }, { ip: `192.0.2.${200 + next}`, userAgent: 'jest-limiter' });
    const http = () => request(app.getHttpServer());
    const started = await http().post('/rest/v1/auth/mfa/enrolment').set('Authorization', `Bearer ${signedIn.accessToken}`).send({ currentPassword: who.password });
    if (started.status !== 200) throw new Error(`enrolment start returned ${started.status} ${JSON.stringify(started.body)}`);
    const secret = secretFromOtpauth(started.body.otpauthUri);
    const confirmed = await http().post('/rest/v1/auth/mfa/enrolment/confirm').set('Authorization', `Bearer ${signedIn.accessToken}`).send({ code: codeAt(secret, -1) });
    if (confirmed.status !== 200) throw new Error(`enrolment confirm returned ${confirmed.status} ${JSON.stringify(confirmed.body)}`);
    return secret;
  };
  const sessionsFor = async (userId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.user_session WHERE user_id = $1`, [userId]))[0].n as number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    auth = moduleRef.get(AuthService);
    authRedis = moduleRef.get(AuthCacheRedisClientProvider);
    throttlerRedis = moduleRef.get(ThrottlerRedisClientProvider);
    tenantContext = moduleRef.get(TenantContextService);
    resetTokens = moduleRef.get(PasswordResetTokenService);
    limiter = moduleRef.get(LoginAttemptLimiterService);
    mfaLogin = moduleRef.get(MfaLoginService);
    productionCommandTimeout = authRedis.client.options.commandTimeout;
    expect(productionCommandTimeout).toBeGreaterThan(0); // the production budget the last test restores
    authRedis.client.options.commandTimeout = TEST_COMMAND_TIMEOUT_MS;
    await clearLoginLimiterState(authRedis.client);
    await clearThrottleState(throttlerRedis);
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext,
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    const seeded = await factory.createOrganisationWithManagers(26, { permissions: 'production', workspace: true, label: 'w1lim' });
    organisationId = seeded.organisation.id;
    managers.push(...seeded.managers);
  });

  // A client that dropped its connection between tests would refuse every command at once (no offline queue): wait for it
  // to be connected again instead of reading that as a limiter decision. The last test disconnects it on purpose, after this.
  beforeEach(async () => {
    const deadline = Date.now() + 10_000;
    while (authRedis.client.status !== 'ready' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(authRedis.client.status).toBe('ready');
  });

  afterAll(async () => {
    if (authRedis?.client.status === 'ready') await clearLoginLimiterState(authRedis.client);
    if (throttlerRedis) await clearThrottleState(throttlerRedis).catch(() => undefined);
    if (owner?.isInitialized && organisationId) {
      await owner.query(`UPDATE core.organisation SET password_auth_enabled = true WHERE id = $1`, [organisationId]);
    }
    await owner?.destroy();
    await app?.close();
    for (const [key, value] of Object.entries(ORIGINAL)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('repeated bad passwords from one address are slowed down after the burst — and the RIGHT password is refused too while slowed (no bypass, no oracle)', async () => {
    const victim = freshManager();
    const ip = '203.0.113.10';
    for (let i = 0; i < 3; i++) expect((await attempt(victim.email, 'wrong-password', ip)).status).toBe(401);
    const slowed = await attempt(victim.email, 'wrong-password', ip);
    expect(slowed.status).toBe(429);
    expect(slowed.body).toMatchObject({ code: 'LOGIN_RATE_LIMITED' });
    expect(Number(slowed.body.retryAfter)).toBeGreaterThanOrEqual(1);
    expect((await attempt(victim.email, victim.password, ip)).status).toBe(429);
  });

  it('success after the delay: one token refills, the correct password then signs in, and that clears the address\'s own counters', async () => {
    const user = freshManager();
    const ip = '203.0.113.11';
    for (let i = 0; i < 3; i++) expect((await attempt(user.email, 'wrong-password', ip)).status).toBe(401);
    expect((await attempt(user.email, user.password, ip)).status).toBe(429);
    await sleep(1_300);
    expect((await attempt(user.email, user.password, ip)).status).toBe(200);
    // Counters for this (email, IP) were cleared by the success: a full burst of mistakes is available again.
    for (let i = 0; i < 3; i++) expect((await attempt(user.email, 'wrong-password', ip)).status).toBe(401);
  });

  it('targeted-lockout abuse case (D-A1): an attacker hammering a victim\'s email from their own address never locks the victim out elsewhere', async () => {
    const victim = freshManager();
    const attackerIp = '198.51.100.66';
    for (let i = 0; i < 12; i++) await attempt(victim.email, `guess-${i}`, attackerIp);
    expect((await attempt(victim.email, 'another-guess', attackerIp)).status).toBe(429);
    // Before wave 1, 10 failures refused EVERY address for 15 minutes. The victim signs in normally from their own address.
    const before = await sessionsFor(victim.userId);
    expect((await attempt(victim.email, victim.password, '192.0.2.20')).status).toBe(200);
    expect(await sessionsFor(victim.userId)).toBe(before + 1);
  });

  it('concurrent failures are counted atomically: of 10 simultaneous bad attempts exactly the burst (3) reach the password check', async () => {
    const user = freshManager();
    const ip = '203.0.113.12';
    const results = await Promise.all(Array.from({ length: 10 }, () => attempt(user.email, 'wrong-password', ip)));
    expect(results.filter((r) => r.status === 401)).toHaveLength(3);
    expect(results.filter((r) => r.status === 429)).toHaveLength(7);
  });

  it('edge, per (email, IP): the burst-th attempt is allowed, the next is 429 — the 30-per-day tier is gone', async () => {
    const user = freshManager();
    const ip = '203.0.113.13';
    // Sign in once first, so this (email, IP) is a known pair and the account-wide ceiling (6 here) cannot be the bucket
    // that refuses below — this test is about the (email, IP) bucket alone.
    expect((await attempt(user.email, user.password, ip)).status).toBe(200);
    for (let i = 0; i < EMAIL_IP_BURST; i++) expect((await attempt(user.email, 'wrong-password', ip)).status).toBe(401);
    expect((await attempt(user.email, 'wrong-password', ip)).status).toBe(429);
    // Before 2026-12-26 a 24 h tier (6 here) took over after a few refills with a multi-hour wait. Now only the burst
    // bucket applies: each refill (one token per second here) admits one more attempt, past the old daily ceiling.
    for (let round = 0; round < 4; round++) {
      await sleep(1_100);
      const outcome = await attempt(user.email, 'wrong-password', ip);
      expect(outcome.status).toBe(401);
    }
    const slowed = await attempt(user.email, 'wrong-password', ip);
    expect(slowed.status).toBe(429);
    expect(Number(slowed.body.retryAfter)).toBe(1);
  });

  it('edge, per IP across emails (Twenty\'s IP bucket): one address spraying many accounts — the burst-th email is allowed, the next is 429', async () => {
    const ip = '203.0.113.40';
    // One guess per address, so no (email, IP) bucket is ever short: only the per-IP bucket can refuse.
    for (let i = 0; i < IP_BURST; i++) expect((await attempt(`spray-${i}-${randomUUID()}@example.test`, 'guess', ip)).status).toBe(401);
    const refused = await attempt(`spray-next-${randomUUID()}@example.test`, 'guess', ip);
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ code: 'LOGIN_RATE_LIMITED' });
    // 600 s / 8 = 75 s per token: the wait is the IP bucket's, not the 1-second (email, IP) refill.
    expect(Number(refused.body.retryAfter)).toBeGreaterThan(60);
    // Even a real user's correct password from that address waits (the bucket is checked before any lookup).
    const real = freshManager();
    expect((await attempt(real.email, real.password, ip)).status).toBe(429);
    // Another address is untouched.
    expect((await attempt(real.email, real.password, '203.0.113.41')).status).toBe(200);
  });

  it('IPv6: addresses in the same /64 share one per-IP bucket; another /64 does not', async () => {
    const prefix = '2001:db8:4:7';
    for (let i = 0; i < IP_BURST; i++) {
      // A different host address (and spelling) inside the same /64 every time.
      const ip = i % 2 === 0 ? `${prefix}::${(i + 1).toString(16)}` : `${prefix}:0:0:0:${(i + 100).toString(16)}`;
      expect((await attempt(`v6-${i}-${randomUUID()}@example.test`, 'guess', ip)).status).toBe(401);
    }
    expect((await attempt(`v6-next-${randomUUID()}@example.test`, 'guess', `${prefix}:ffff:ffff:ffff:ffff`)).status).toBe(429);
    expect((await attempt(`v6-other-${randomUUID()}@example.test`, 'guess', '2001:db8:4:8::1')).status).toBe(401);
  });

  it('refund on success (Twenty): successful sign-ins give their IP token back, so a busy shared address is never slowed by them', async () => {
    const user = freshManager();
    const ip = '203.0.113.42';
    // More successes from one address than the per-IP burst: without the refund the (IP_BURST + 1)-th would be 429.
    for (let i = 0; i < IP_BURST + 3; i++) expect((await attempt(user.email, user.password, ip)).status).toBe(200);
    // And the address still has its whole IP burst for mistakes.
    for (let i = 0; i < EMAIL_IP_BURST; i++) expect((await attempt(user.email, 'wrong-password', ip)).status).toBe(401);
  });

  it('refund on success (Twenty): a successful sign-in from a new address gives back the account-wide token it spent', async () => {
    const victim = freshManager();
    // Distributed guesses spend all but one account-wide token.
    for (let i = 0; i < ACCOUNT_BURST - 1; i++) expect((await attempt(victim.email, `guess-${i}`, `198.51.100.${150 + i}`)).status).toBe(401);
    // The owner signs in from a never-seen address: spends the last token, then the success refunds it.
    expect((await attempt(victim.email, victim.password, '192.0.2.60')).status).toBe(200);
    // So one more never-seen address is still admitted (without the refund this would be 429)…
    expect((await attempt(victim.email, 'guess-x', '198.51.100.170')).status).toBe(401);
    // …and the one after that is at the ceiling.
    expect((await attempt(victim.email, 'guess-y', '198.51.100.171')).status).toBe(429);
  });

  it('a completed password reset refills the account-wide bucket (Twenty); a reset that fails refills nothing', async () => {
    const victim = freshManager();
    for (let i = 0; i < ACCOUNT_BURST; i++) expect((await attempt(victim.email, `guess-${i}`, `198.51.100.${180 + i}`)).status).toBe(401);
    expect((await attempt(victim.email, victim.password, '192.0.2.70')).status).toBe(429);

    const issue = () =>
      tenantContext.runInTenantContext({ organisationId, workspaceId: null, userId: victim.userId, role: '' }, (manager) =>
        resetTokens.issue(manager, { organisationId, userId: victim.userId, purpose: PasswordResetTokenPurpose.FORGOT_PASSWORD }),
      );
    // A reset refused inside the transaction (too-weak password) rolls back and leaves the ceiling in place.
    const { token: weakToken } = await issue();
    await expect(auth.resetPassword({ token: weakToken, newPassword: 'short' })).rejects.toMatchObject({ status: 400 });
    expect((await attempt(victim.email, victim.password, '192.0.2.71')).status).toBe(429);

    const newPassword = `Fresh-${randomUUID().slice(0, 8)}-Aa1`;
    const { token } = await issue();
    await auth.resetPassword({ token, newPassword });
    victim.password = newPassword;
    expect((await attempt(victim.email, newPassword, '192.0.2.72')).status).toBe(200);
  });

  it('distributed guessing (many IPs, one account) hits the account-wide ceiling for unknown addresses, while the owner\'s known address still signs in', async () => {
    const victim = freshManager();
    // The owner has signed in before from their usual address (marks it known for this account).
    const ownerIp = '192.0.2.30';
    expect((await attempt(victim.email, victim.password, ownerIp)).status).toBe(200);
    // The owner's first (then still unknown) sign-in spent 1 of the 6 account-wide tokens and, being a success, refunded
    // it (Twenty). Six different attacker addresses, one guess each: each is under its own per-address limit and together
    // they spend the account ceiling.
    for (let i = 0; i < ACCOUNT_BURST; i++) expect((await attempt(victim.email, `guess-${i}`, `198.51.100.${100 + i}`)).status).toBe(401);
    // The next new address is slowed by the ACCOUNT-wide ceiling, not by its own (untouched) per-address bucket.
    const ceiling = await attempt(victim.email, 'guess-7', '198.51.100.120');
    expect(ceiling.status).toBe(429);
    expect(ceiling.body).toMatchObject({ code: 'LOGIN_RATE_LIMITED' });
    // The owner's known address is exempt from the account ceiling and signs in.
    expect((await attempt(victim.email, victim.password, ownerIp)).status).toBe(200);
    // Residual (documented): a NEVER-seen address of the real owner is slowed while the distributed attack lasts.
    expect((await attempt(victim.email, victim.password, '192.0.2.31')).status).toBe(429);
  });

  /**
   * Review requirement (PR 3, ADMIN-SIGNIN-LIKE-TWENTY.md §7.4c / C1): unknown and real addresses are limited
   * identically at EVERY bucket, so a 429 never reveals whether an account exists. The limiter runs before the account
   * lookup and keys only on the submitted address. Each sequence uses its own addresses, so both start from the same
   * empty state. The known-IP exemption cannot differ here either: an address is "known" only after a successful
   * sign-in, which an unknown email can never have and a real one has not had from these addresses.
   */
  it('uniformity (denial test): the same sequence against a real and an unknown address gives identical status codes, retryAfter values and messages', async () => {
    const real = freshManager();
    const unknown = `nobody-${randomUUID()}@example.test`;
    const run = async (email: string, tag: number) => {
      const outcomes: Outcome[] = [];
      // (email, IP) bucket: burst + 1 from one address.
      for (let i = 0; i <= EMAIL_IP_BURST; i++) outcomes.push(await attempt(email, 'wrong-password', `203.0.113.${50 + tag}`));
      // Account-wide bucket: one guess each from fresh addresses until the ceiling (the burst above already spent 3).
      for (let i = 0; i <= ACCOUNT_BURST - EMAIL_IP_BURST; i++) outcomes.push(await attempt(email, 'wrong-password', `198.51.${100 + tag}.${i + 1}`));
      return outcomes;
    };
    const realOutcomes = await run(real.email, 0);
    const unknownOutcomes = await run(unknown, 1);
    const expected = [...Array(EMAIL_IP_BURST).fill(401), 429, ...Array(ACCOUNT_BURST - EMAIL_IP_BURST).fill(401), 429];
    expect(realOutcomes.map((o) => o.status)).toEqual(expected);
    expect(unknownOutcomes.map((o) => o.status)).toEqual(expected);
    // Identical bodies (code, message, retryAfter) at every step. The per-(email, IP) wait is exactly 1 s in both runs.
    // The account-wide wait (~100 s) is computed from Redis' clock a few hundred milliseconds apart, so it is compared
    // to within one second; its message (whole minutes) must match exactly.
    for (let i = 0; i < expected.length; i++) {
      const r = realOutcomes[i]!.body;
      const u = unknownOutcomes[i]!.body;
      expect({ ...u, retryAfter: 0 }).toEqual({ ...r, retryAfter: 0 });
      if (i === EMAIL_IP_BURST) expect(u.retryAfter).toBe(r.retryAfter);
      else if (r.retryAfter !== undefined) expect(Math.abs(Number(u.retryAfter) - Number(r.retryAfter))).toBeLessThanOrEqual(1);
    }
  });

  it('a refusal AFTER a correct password (password sign-in disabled) clears nothing, so the 429 behaviour cannot reveal the password was right', async () => {
    const user = freshManager();
    const ip = '203.0.113.15';
    await owner.query(`UPDATE core.organisation SET password_auth_enabled = false, google_auth_enabled = true WHERE id = $1`, [organisationId]);
    try {
      expect((await attempt(user.email, 'wrong-password', ip)).status).toBe(401);
      expect((await attempt(user.email, 'wrong-password', ip)).status).toBe(401);
      const refusedCorrect = await attempt(user.email, user.password, ip);
      expect(refusedCorrect.status).toBe(401);
      // Had the correct-but-refused attempt cleared the counters, this would be 401.
      expect((await attempt(user.email, 'wrong-password', ip)).status).toBe(429);
    } finally {
      await owner.query(`UPDATE core.organisation SET password_auth_enabled = true WHERE id = $1`, [organisationId]);
    }
  });

  it('#503 review M1 (denial): a reset on a look-alike account (ädmin@ for admin@) refills nothing of the victim\'s', async () => {
    const victim = freshManager();
    const attacker = freshManager();
    const tag = randomUUID().slice(0, 8);
    victim.email = `admin-${tag}@corp.test`;
    attacker.email = `ädmin-${tag}@corp.test`;
    await owner.query(`UPDATE core."user" SET email = $2 WHERE id = $1`, [victim.userId, victim.email]);
    await owner.query(`UPDATE core."user" SET email = $2 WHERE id = $1`, [attacker.userId, attacker.email]);
    // Distributed guessing drains the victim's account-wide bucket.
    for (let i = 0; i < ACCOUNT_BURST; i++) expect((await attempt(victim.email, `guess-${i}`, `198.51.100.${200 + i}`)).status).toBe(401);
    expect((await attempt(victim.email, 'guess-x', '198.51.100.220')).status).toBe(429);
    // The attacker completes a real reset of their OWN look-alike account (from one of the guessing addresses).
    await resetPasswordOf(attacker, '198.51.100.200');
    expect((await attempt(attacker.email, attacker.password, '192.0.2.90')).status).toBe(200);
    // The victim's ceiling is untouched: a new address is still refused, and so is the address the reset came from.
    expect((await attempt(victim.email, 'guess-y', '198.51.100.221')).status).toBe(429);
    expect((await attempt(victim.email, 'guess-z', '198.51.100.200')).status).toBe(429);
  });

  it('#503 review L3: a password reset ends every known-address exemption; the address known before it is charged again', async () => {
    const victim = freshManager();
    const known = '192.0.2.40';
    expect((await attempt(victim.email, victim.password, known)).status).toBe(200);
    await resetPasswordOf(victim, '192.0.2.41');
    // After the reset (which refilled the account bucket), distributed guessing drains it again.
    for (let i = 0; i < ACCOUNT_BURST; i++) expect((await attempt(victim.email, `guess-${i}`, `198.51.100.${230 + i}`)).status).toBe(401);
    // The pre-reset known address is no longer exempt: the account-wide ceiling refuses it, even with the right password.
    expect((await attempt(victim.email, victim.password, known)).status).toBe(429);
  });

  it('#503 review L5 (refund abuse): interleaving own-account successes with a spray never buys extra guesses — the IP_BURST-th failure is 401, the next 429', async () => {
    const own = freshManager();
    const ip = '203.0.113.120';
    const outcomes: number[] = [];
    for (let i = 0; i < IP_BURST; i++) {
      expect((await attempt(own.email, own.password, ip)).status).toBe(200);
      outcomes.push((await attempt(`spray-${i}-${randomUUID()}@example.test`, 'wrong-password', ip)).status);
    }
    expect(outcomes).toEqual(Array(IP_BURST).fill(401));
    expect((await attempt(`spray-x-${randomUUID()}@example.test`, 'wrong-password', ip)).status).toBe(429);
  });

  it('#503 review L5: a correct password answered with 409 SECOND_FACTOR_REQUIRED refunds and clears nothing', async () => {
    const who = freshManager();
    await earlyInStep(8);
    await enrol(who);
    const ip = '203.0.113.121';
    const before = await ipLevel(ip);
    const challenged = await attempt(who.email, who.password, ip);
    expect(challenged.status).toBe(409);
    expect(challenged.body).toMatchObject({ code: 'SECOND_FACTOR_REQUIRED', requirement: 'verify' });
    // The IP token stays spent, and the (email, IP) bucket was not cleared (a success would delete its key).
    expect(await ipLevel(ip)).toBeLessThanOrEqual(before - 0.99);
    expect(await authRedis.client.exists(limiter.keyFor('email-ip', `${who.email.toLowerCase()}\n${limiterIpIdentifier(ip)}`))).toBe(1);
  });

  it('#503 review L2: a sign-in finished from another address refunds the address that paid the password step, never the verifier', async () => {
    const who = freshManager();
    await earlyInStep(8);
    const secret = await enrol(who);
    const paid = '203.0.113.130';
    const verifier = '203.0.113.131';
    const challenged = await attempt(who.email, who.password, paid);
    expect(challenged.status).toBe(409);
    // The verifying address is drained by a spray first.
    for (let i = 0; i < IP_BURST; i++) expect((await attempt(`drain-${i}-${randomUUID()}@example.test`, 'wrong-password', verifier)).status).toBe(401);
    expect((await attempt(`drain-x-${randomUUID()}@example.test`, 'wrong-password', verifier)).status).toBe(429);
    const paidBefore = await ipLevel(paid);
    expect(paidBefore).toBeLessThanOrEqual(IP_BURST - 0.99);
    await mfaLogin.verifyChallenge(challenged.body.challengeToken, codeAt(secret, 0), false, { ip: verifier, userAgent: 'jest-limiter' });
    // The address that paid got its token back…
    expect(await ipLevel(paid)).toBeGreaterThanOrEqual(paidBefore + 0.99);
    // …and the verifier got nothing: its next failure is still refused.
    expect((await attempt(`drain-y-${randomUUID()}@example.test`, 'wrong-password', verifier)).status).toBe(429);
  });

  it('HTTP: a slowed sign-in returns 429 with a Retry-After header and sets no cookie', async () => {
    await clearThrottleState(throttlerRedis); // the route's own 5/min/IP throttle is also live in this file
    const user = freshManager();
    const http = () => request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email: user.email, password: 'wrong-password' });
    for (let i = 0; i < 3; i++) expect((await http()).status).toBe(401);
    const res = await http();
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('LOGIN_RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('token bucket: a refund (negative cost) is capped at capacity and never refused; positive costs are unchanged', async () => {
    const key = `crewflow:test:login-rate:refund-cap:${randomUUID()}`;
    const run = async (cost: number) =>
      (await authRedis.client.eval(TOKEN_BUCKET_SCRIPT, 1, key, JSON.stringify([{ capacity: 3, windowMs: 600_000, cost }]))) as number[];
    const level = async () => Number(await authRedis.client.hget(key, 'level'));
    expect(await run(-1)).toEqual([1, 0, 0]); // refund on a missing (full) bucket
    expect(await level()).toBe(3); // not 4
    for (let i = 0; i < 3; i++) expect((await run(1))[0]).toBe(1);
    expect((await run(1))[0]).toBe(0); // empty: refused
    expect((await run(-1))[0]).toBe(1); // a refund is admitted even on an empty bucket
    expect(await level()).toBeGreaterThanOrEqual(1);
    expect(await level()).toBeLessThan(1.1);
    expect((await run(1))[0]).toBe(1); // the refunded token can be spent again
    await authRedis.client.del(key);
  });

  it('H75 (a), TW-6: the limiter key is the database fold, so two addresses share buckets exactly when the citext lookup treats them as one', async () => {
    const pairs: Array<[string, string]> = [
      ['Person@Example.test', 'person@example.test'],
      ['admİn@corp.test', 'admin@corp.test'],
      ['ΟΔΥΣΣΕΥΣ@corp.test', 'οδυσσευσ@corp.test'],
      ['josé@corp.test', 'jose@corp.test'],
      ['ÅNGSTRÖM@corp.test', 'ångström@corp.test'],
    ];
    const emailKey = (email: string) => (limiter as unknown as { emailKey(e: string): Promise<string> }).emailKey(email);
    // #503 review L2: the operator is schema-qualified so the comparison is citext's own `=` whatever the search_path,
    // never text equality on the cast values. Control: two raw strings that differ only in ASCII case are equal under it.
    const CITEXT_EQUAL_SQL = 'SELECT $1::public.citext OPERATOR(public.=) $2::public.citext AS same';
    const [{ same: control }] = await owner.query(CITEXT_EQUAL_SQL, ['Person.Name@Example.TEST', 'person.name@example.test']);
    expect(control).toBe(true);
    for (const [a, b] of pairs) {
      // The lookup's own comparison, on the same normalised strings AuthService.login passes to it.
      const [{ same }] = await owner.query(CITEXT_EQUAL_SQL, [limiterEmailIdentifier(a), limiterEmailIdentifier(b)]);
      expect({ a, b, keysEqual: (await emailKey(a)) === (await emailKey(b)) }).toEqual({ a, b, keysEqual: same });
    }
  });

  it('H75: an address that differs from a real account only in case drains that account\'s (email, IP) bucket', async () => {
    const user = freshManager();
    const ip = '203.0.113.75';
    const shouted = user.email.toUpperCase();
    for (let i = 0; i < EMAIL_IP_BURST; i++) expect((await attempt(shouted, 'wrong-password', ip)).status).toBe(401);
    expect((await attempt(user.email, user.password, ip)).status).toBe(429);
  });

  it('#503 review L1 (residual, documented in THREAT-MODEL): a full per-IP bucket refuses even a KNOWN (email, IP) pair with the correct password — the known-address exemption covers only the account-wide bucket', async () => {
    const user = freshManager();
    const sharedIp = '203.0.113.152'; // one NAT / CGNAT address (or IPv6 /64) used by the account owner and a stranger
    // The owner signs in from it: the pair becomes known, and the success refunds its IP token (the bucket is full again).
    expect((await attempt(user.email, user.password, sharedIp)).status).toBe(200);
    // A stranger behind the same address sprays IP_BURST different, made-up accounts: each one guess, all 401.
    for (let i = 0; i < IP_BURST; i++) expect((await attempt(`nat-${i}-${randomUUID()}@example.test`, 'guess', sharedIp)).status).toBe(401);
    // The owner's known pair with the right password is now refused too, until the IP bucket refills.
    const refused = await attempt(user.email, user.password, sharedIp);
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ code: 'LOGIN_RATE_LIMITED' });
    // From any other address the owner signs in at once: only that one address is held up.
    expect((await attempt(user.email, user.password, '203.0.113.153')).status).toBe(200);
  });

  it('#503 review I4: the database email fold failing refuses sign-in with 503 RATE_LIMIT_UNAVAILABLE, before any account lookup, password check or login_history row, for a real or unknown email', async () => {
    const user = freshManager();
    const unknownEmail = `nobody-fold-${randomUUID()}@example.test`;
    const runtime = app.get(DataSource);
    const passThrough = runtime.query.bind(runtime) as (sql: string, ...rest: unknown[]) => Promise<unknown>;
    const seen: string[] = [];
    const querySpy = jest.spyOn(runtime, 'query').mockImplementation(((sql: string, ...rest: unknown[]) => {
      seen.push(sql);
      if (sql === LIMITER_EMAIL_KEY_SQL) return Promise.reject(Object.assign(new Error('terminating connection'), { code: '57P01' }));
      return passThrough(sql, ...rest);
    }) as never);
    const verifySpy = jest.spyOn(app.get(PasswordHashingService), 'verify');
    const countHistory = async (email: string) =>
      (await owner.query(`SELECT count(*)::int AS n FROM core.login_history WHERE email = $1`, [email]))[0].n as number;
    const before = [await countHistory(user.email), await countHistory(unknownEmail)];
    const outcomes: Outcome[] = [];
    try {
      outcomes.push(await attempt(user.email, user.password, '203.0.113.154'));
      outcomes.push(await attempt(unknownEmail, 'x', '203.0.113.154'));
    } finally {
      querySpy.mockRestore();
      verifySpy.mockRestore();
    }
    for (const outcome of outcomes) {
      expect(outcome.status).toBe(503);
      expect(outcome.body).toMatchObject({ code: 'RATE_LIMIT_UNAVAILABLE' });
    }
    expect(seen.filter((sql) => sql === LIMITER_EMAIL_KEY_SQL)).toHaveLength(2);
    expect(seen.filter((sql) => sql.includes('auth_find_users_by_email'))).toEqual([]); // no candidate lookup
    expect(verifySpy).not.toHaveBeenCalled(); // no argon2 verify (not even the dummy hash)
    expect([await countHistory(user.email), await countHistory(unknownEmail)]).toEqual(before);
    // The fold is back: the same real sign-in now succeeds (the failure charged and recorded nothing).
    expect((await attempt(user.email, user.password, '203.0.113.154')).status).toBe(200);
  });

  // Last: takes the limiter's Redis away for the rest of this file.
  it('Redis unavailable: sign-in fails closed with 503 RATE_LIMIT_UNAVAILABLE within bounded time, for a real or unknown email, with no login_history row', async () => {
    await clearThrottleState(throttlerRedis);
    const user = freshManager();
    authRedis.client.options.commandTimeout = productionCommandTimeout; // this test runs the exact production client settings
    authRedis.client.disconnect(); // manual disconnect: ioredis does not reconnect
    const countHistory = async (email: string) =>
      (await owner.query(`SELECT count(*)::int AS n FROM core.login_history WHERE email = $1`, [email]))[0].n as number;
    const before = await countHistory(user.email);

    const started = Date.now();
    const correct = await attempt(user.email, user.password, '203.0.113.16');
    const unknown = await attempt(`nobody-${randomUUID()}@example.test`, 'x', '203.0.113.16');
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(correct.status).toBe(503);
    expect(correct.body).toMatchObject({ code: 'RATE_LIMIT_UNAVAILABLE' });
    expect(unknown.status).toBe(503);
    expect(await countHistory(user.email)).toBe(before);

    const res = await request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email: user.email, password: user.password });
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});
