// USER_SESSION_CACHE_ENABLED must be set before Nest's ConfigModule reads process.env at module
// compile time — same constraint P1E's own cache suite documents for AUTH_CONTEXT_CACHE_ENABLED.
process.env.USER_SESSION_CACHE_ENABLED = 'true';

import 'reflect-metadata';
import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../app.module';
import type { Organisation } from '../../modules/identity/entities';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import {
  USER_SESSION_CACHE_INDEX_TTL_SECONDS,
  USER_SESSION_CACHE_MAX_TTL_SECONDS,
  UserSessionCacheService,
} from '../../engine/core-modules/auth/services/user-session-cache.service';
import { AuthService } from '../../engine/core-modules/auth/services/auth.service';
import { SecurityVersionService } from '../../engine/core-modules/auth/services/security-version.service';
import { RefreshTokenService } from '../../engine/core-modules/auth/token/services/refresh-token.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { getRequestContext, subscribeToRequestMetrics, type RequestCompletePayload } from '../../engine/observability/request-context';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { scanKeys } from './helpers/test-redis';
import { TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { resetCacheDeleteBreakerForTests } from '../../engine/core-modules/session-snapshot-cache/cache-delete-breaker';

/**
 * Redis checkpoint — the Twenty-style UserSession cache, exercised with `USER_SESSION_CACHE_ENABLED=true`
 * through genuine HTTP requests against a real `crewflow_session` cookie, the same proof standard
 * `p1c1c-cookie-authentication.integration.spec.ts` already established for the uncached path.
 *
 * The central property under test throughout: a Redis HIT for identity resolution is never itself
 * an authorization decision — `SessionValidityService.assertActive()` still runs on every single
 * request regardless of cache state, so a revoked/expired session must be denied exactly as
 * reliably whether the identity lookup that preceded it was a cache hit or a cache miss.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

const WEB_SESSION_COOKIE_NAME = 'crewflow_session';

describeIfDb('Redis checkpoint — UserSession cache (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;
  let cacheService: UserSessionCacheService;
  let redisProvider: AuthCacheRedisClientProvider;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    cacheService = moduleRef.get(UserSessionCacheService);
    redisProvider = moduleRef.get(AuthCacheRedisClientProvider);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  function extractCookie(res: request.Response, name: string): string | undefined {
    const raw = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
    const line = raw.find((c) => c.startsWith(`${name}=`));
    if (!line) return undefined;
    return decodeURIComponent(line.split(';')[0]!.slice(name.length + 1));
  }

  const CORS_ORIGIN = 'http://localhost:5173';

  async function loginAndGetCookie(manager: Awaited<ReturnType<TestIdentityFactory['createInternalManager']>>) {
    const res = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
    if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
    const cookie = extractCookie(res, WEB_SESSION_COOKIE_NAME);
    if (!cookie) throw new Error('login did not set crewflow_session');
    return cookie;
  }

  async function loginFull(manager: Awaited<ReturnType<TestIdentityFactory['createInternalManager']>>) {
    const res = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
    if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
    const cookie = extractCookie(res, WEB_SESSION_COOKIE_NAME);
    const rabRt = extractCookie(res, 'rab_rt');
    if (!cookie || !rabRt) throw new Error('login did not set crewflow_session/rab_rt');
    return { cookie, rabRt, accessToken: (res.body as { accessToken: string }).accessToken };
  }

  async function logout(session: { rabRt: string; accessToken: string }) {
    return request(app.getHttpServer())
      .post('/rest/v1/auth/logout')
      .set('Origin', CORS_ORIGIN)
      .set('Authorization', `Bearer ${session.accessToken}`)
      .set('Cookie', [`rab_rt=${session.rabRt}`]);
  }

  const meWith = (cookie: string) => request(app.getHttpServer()).get('/rest/v1/auth/me').set('Cookie', [`${WEB_SESSION_COOKIE_NAME}=${cookie}`]);

  /** C1 after-commit deletes are detached from the revoke's own response: wait (bounded, 3 s) for the entry to go. */
  async function expectGone(hash: string): Promise<void> {
    const key = cacheService.tokenEntryKey(hash);
    const deadline = Date.now() + 3_000;
    while ((await redisProvider.client.exists(key)) === 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    expect(await redisProvider.client.exists(key)).toBe(0);
  }

  /** Writes an entry (and its index memberships) through the service, as a fill would — e.g. a delete that failed. */
  async function plant(hash: string, ids: { sessionId: string; userId: string; organisationId: string }): Promise<void> {
    expect(await cacheService.set(hash, { ...ids, applicationTarget: 'manager_web', absoluteExpiresAt: new Date(Date.now() + 3_600_000).toISOString() })).toBe(true);
  }

  it('sanity: the flag is actually on for this suite', () => {
    expect(cacheService.isEnabled()).toBe(true);
  });

  it('cold MISS populates Redis; the next request is a warm HIT reading the same projection, with no raw cookie value stored', async () => {
    const org = await factory.createOrganisation('usc-cold-warm');
    const manager = await factory.createInternalManager(org);
    const cookie = await loginAndGetCookie(manager);
    const hash = createHash('sha256').update(cookie).digest('hex');

    expect(await cacheService.get(hash)).toBeNull(); // nothing cached yet

    const first = await meWith(cookie);
    expect(first.status).toBe(200);

    const cached = await cacheService.get(hash);
    expect(cached).not.toBeNull();
    expect(cached!.userId).toBe(manager.userId);
    expect(cached!.organisationId).toBe(org.id);
    expect(JSON.stringify(cached)).not.toContain(cookie); // raw cookie never stored in the payload

    // Prove a key actually exists in Redis, not just that cacheService.get() can parse a plausible value. C1: its name is an
    // HMAC of the cookie hash (never the plain sha256 key of before), and no key anywhere in the namespace contains the hash.
    expect(await redisProvider.client.exists(cacheService.tokenEntryKey(hash))).toBe(1);
    expect(cacheService.tokenEntryKey(hash)).not.toContain(hash);
    expect(await scanKeys(redisProvider.client, `crewflow:*:usersession:*${hash}*`)).toEqual([]);

    const second = await meWith(cookie);
    expect(second.status).toBe(200);
    expect(second.body.id ?? second.body.userId).toBeDefined();
  });

  it('a revoked session is denied on the request immediately following logout, even though its identity was already cached by the login itself', async () => {
    const org = await factory.createOrganisation('usc-revoke-despite-hit');
    const manager = await factory.createInternalManager(org);
    const session = await loginFull(manager);
    const hash = createHash('sha256').update(session.cookie).digest('hex');

    // Warm the cache.
    expect((await meWith(session.cookie)).status).toBe(200);
    const { sessionId } = (await cacheService.get(hash))!;

    const logoutRes = await logout(session);
    expect(logoutRes.status).toBe(204);

    // C1 (L3 immediate deletes): logout deletes the entry right after its commit...
    await expectGone(hash);
    // ...and even with the entry planted straight back (a delete that failed), PostgreSQL refuses the session: the cache is
    // never what authorises a request.
    await plant(hash, { sessionId, userId: manager.userId, organisationId: org.id });
    const deniedRes = await meWith(session.cookie);
    expect(deniedRes.status).toBe(401);
    // ...and the refused request deleted the planted entry (the guard's L3 re-check).
    expect(await redisProvider.client.exists(cacheService.tokenEntryKey(hash))).toBe(0);
  });

  it('a cache entry past its own absoluteExpiresAt is never served as a HIT, even if Redis has not evicted it yet — and the still-valid real session is unaffected', async () => {
    // `absolute_expires_at` is immutable after creation at the database level (a real guard this
    // codebase already enforces, confirmed by hitting it directly), so a genuinely-expired real
    // session can't be manufactured by mutating an existing row. This test instead proves the
    // narrower, directly-testable property: the cache's OWN defensive expiry check, independent of
    // whatever Redis's TTL bookkeeping believes — forging a stale-looking entry under a real
    // session's hash must never be trusted, and falling through to Postgres must reach the correct
    // answer for whatever the real session's actual state is (still valid, here).
    const org = await factory.createOrganisation('usc-absolute-expiry');
    const manager = await factory.createInternalManager(org);
    const cookie = await loginAndGetCookie(manager);
    const hash = createHash('sha256').update(cookie).digest('hex');
    expect((await meWith(cookie)).status).toBe(200); // warms the cache with the real, correct entry

    // `cacheService.set()` itself already refuses to write an already-expired entry (confirmed: it
    // is a no-op in that case) — a SEPARATE, also-correct write-time guard, but not what THIS test
    // probes. To exercise the READ-time check in get(), the stale entry has to be forced into Redis
    // directly, bypassing that write-time guard — simulating how one could genuinely appear there
    // in production despite it (clock skew between a writer and a reader, or any other path that
    // doesn't go through this service's own set()).
    expect(await redisProvider.client.exists(cacheService.tokenEntryKey(hash))).toBe(1);
    await redisProvider.client.set(
      cacheService.tokenEntryKey(hash),
      JSON.stringify({
        sessionId: 'irrelevant',
        userId: 'wrong-user-would-indicate-a-stale-entry-was-trusted',
        organisationId: org.id,
        applicationTarget: 'manager_web',
        absoluteExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
      'EX',
      60,
    );

    expect(await cacheService.get(hash)).toBeNull(); // treated as a miss despite a raw Redis entry existing
    const res = await meWith(cookie);
    expect(res.status).toBe(200); // falls through to Postgres, which correctly reports the session is still live
  });

  it('two different sessions never cross-resolve — cookie A always yields identity A, cookie B always yields identity B, cache warm or cold', async () => {
    const orgA = await factory.createOrganisation('usc-isolation-a');
    const managerA = await factory.createInternalManager(orgA);
    const orgB = await factory.createOrganisation('usc-isolation-b');
    const managerB = await factory.createInternalManager(orgB);
    const cookieA = await loginAndGetCookie(managerA);
    const cookieB = await loginAndGetCookie(managerB);

    for (const round of [1, 2]) {
      void round;
      const resA = await meWith(cookieA);
      const resB = await meWith(cookieB);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(resA.body.organisationId ?? resA.body.id).not.toEqual(resB.body.organisationId ?? resB.body.id);
    }

    const hashA = createHash('sha256').update(cookieA).digest('hex');
    const hashB = createHash('sha256').update(cookieB).digest('hex');
    expect((await cacheService.get(hashA))!.userId).toBe(managerA.userId);
    expect((await cacheService.get(hashB))!.userId).toBe(managerB.userId);
  });

  it('Redis outage: requests still succeed via Postgres fallback, bounded in time, never hung', async () => {
    const org = await factory.createOrganisation('usc-outage');
    const manager = await factory.createInternalManager(org);
    const cookie = await loginAndGetCookie(manager);

    const unreachable = new (await import('ioredis')).default('redis://127.0.0.1:1', { lazyConnect: true, maxRetriesPerRequest: 1, commandTimeout: 150 });
    const realClient = (redisProvider as unknown as { client: unknown }).client;
    (redisProvider as unknown as { client: unknown }).client = unreachable;
    try {
      const started = Date.now();
      const res = await meWith(cookie);
      const elapsedMs = Date.now() - started;
      expect(res.status).toBe(200);
      expect(elapsedMs).toBeLessThan(5000);
    } finally {
      (redisProvider as unknown as { client: unknown }).client = realClient;
      unreachable.disconnect();
    }
  });

  it('concurrent cold requests for the SAME brand-new session all succeed and end up agreeing on one correct cache entry', async () => {
    const org = await factory.createOrganisation('usc-concurrent-fill');
    const manager = await factory.createInternalManager(org);
    const cookie = await loginAndGetCookie(manager);
    const hash = createHash('sha256').update(cookie).digest('hex');
    expect(await cacheService.get(hash)).toBeNull();

    const results = await Promise.all([meWith(cookie), meWith(cookie), meWith(cookie), meWith(cookie), meWith(cookie)]);
    for (const res of results) expect(res.status).toBe(200);

    const final = await cacheService.get(hash);
    expect(final).not.toBeNull();
    expect(final!.userId).toBe(manager.userId);
    expect(final!.organisationId).toBe(org.id);
  });

  it('mobile JWT sessions never populate or consult the UserSession cache (cookie-only mechanism)', async () => {
    const org = await factory.createOrganisation('usc-mobile-unaffected');
    const manager = await factory.createInternalManager(org);
    const staff = await factory.createStaff(org, { owner: manager });
    const res = await factory.loginRaw(staff, { mobile: true });
    expect(res.status).toBe(200);
    const accessToken = (res.body as { accessToken: string }).accessToken;

    const meRes = await request(app.getHttpServer()).get('/rest/v1/auth/me').set('Authorization', `Bearer ${accessToken}`);
    expect(meRes.status).toBe(200);

    // No crewflow_session cookie was ever issued for this login, so there is no hash this cache
    // could have been asked about — nothing to assert beyond "the request succeeded via the JWT
    // path alone," which the 200 above already proves.
  });
  describe('C1: immediate deletes on every revoke path, the L3 re-check after caching, index TTLs, failure modes, statements', () => {
    let refreshTokens: RefreshTokenService;
    let securityVersion: SecurityVersionService;
    let authService: AuthService;
    const sha = (value: string) => createHash('sha256').update(value).digest('hex');

    beforeAll(() => {
      refreshTokens = app.get(RefreshTokenService);
      securityVersion = app.get(SecurityVersionService);
      authService = app.get(AuthService);
    });

    type Warm = { org: Organisation; manager: Awaited<ReturnType<TestIdentityFactory['createInternalManager']>>; cookie: string; hash: string; sessionId: string };

    /** A signed-in web session whose cookie lookup is in the cache (proved, so no assertion below is vacuous). */
    async function warm(label: string, existing?: Pick<Warm, 'org' | 'manager'>): Promise<Warm> {
      const org = existing?.org ?? (await factory.createOrganisation(label));
      const manager = existing?.manager ?? (await factory.createInternalManager(org));
      const cookie = await loginAndGetCookie(manager);
      const hash = sha(cookie);
      expect((await meWith(cookie)).status).toBe(200);
      const entry = await cacheService.get(hash);
      expect(entry).not.toBeNull();
      return { org, manager, cookie, hash, sessionId: entry!.sessionId };
    }

    const inTenant = <T>(w: Pick<Warm, 'org' | 'manager'>, fn: (m: EntityManager) => Promise<T>) =>
      tenantContext.runInTenantContext({ organisationId: w.org.id, workspaceId: null, userId: w.manager.userId, role: '' }, fn);

    async function withRedisDown<T>(fn: () => Promise<T>): Promise<T> {
      const unreachable = new (await import('ioredis')).default('redis://127.0.0.1:1', { lazyConnect: true, maxRetriesPerRequest: 1, commandTimeout: 150, enableOfflineQueue: false });
      unreachable.on('error', () => undefined);
      const holder = redisProvider as unknown as { client: unknown };
      const real = holder.client;
      holder.client = unreachable;
      try {
        return await fn();
      } finally {
        holder.client = real;
        unreachable.disconnect();
      }
    }

    it('the entry TTL is <= 60 s and the session / user / organisation index keys carry a longer TTL (H13)', async () => {
      const w = await warm('c1-ttl');
      const entryTtl = await redisProvider.client.ttl(cacheService.tokenEntryKey(w.hash));
      expect(entryTtl).toBeGreaterThan(0);
      expect(entryTtl).toBeLessThanOrEqual(USER_SESSION_CACHE_MAX_TTL_SECONDS);
      for (const target of [
        { kind: 'session' as const, sessionId: w.sessionId },
        { kind: 'user' as const, userId: w.manager.userId },
        { kind: 'organisation' as const, organisationId: w.org.id },
      ]) {
        const key = cacheService.indexKey(target);
        expect(await redisProvider.client.sismember(key, cacheService.tokenEntryKey(w.hash))).toBe(1);
        const ttl = await redisProvider.client.ttl(key);
        expect(ttl).toBeGreaterThan(entryTtl);
        expect(ttl).toBeLessThanOrEqual(USER_SESSION_CACHE_INDEX_TTL_SECONDS);
      }
    });

    it('single-session revoke (by session id, C2 (b)): that session’s entry goes, the same user’s other session keeps its entry', async () => {
      const a = await warm('c1-single');
      const b = await warm('c1-single', a);
      await inTenant(a, (m) => refreshTokens.revokeFamily(m, a.sessionId, 'revoked_by_user'));
      await expectGone(a.hash);
      expect(await redisProvider.client.exists(cacheService.tokenEntryKey(b.hash))).toBe(1);
      expect((await meWith(a.cookie)).status).toBe(401);
      expect((await meWith(b.cookie)).status).toBe(200);
    });

    it('a revoke that rolls back deletes nothing, and nothing is deleted before the commit', async () => {
      const w = await warm('c1-rollback');
      await expect(
        inTenant(w, async (m) => {
          await refreshTokens.revokeFamily(m, w.sessionId, 'logout');
          await new Promise((r) => setTimeout(r, 100));
          expect(await redisProvider.client.exists(cacheService.tokenEntryKey(w.hash))).toBe(1); // not before the commit
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      await new Promise((r) => setTimeout(r, 200));
      expect(await redisProvider.client.exists(cacheService.tokenEntryKey(w.hash))).toBe(1);
      expect((await meWith(w.cookie)).status).toBe(200);
    });

    it('user-wide revoke (password reset, deletion, sign-out everywhere): every session of the user goes; a colleague in the same organisation keeps theirs', async () => {
      const a1 = await warm('c1-user');
      const a2 = await warm('c1-user', a1);
      const colleague = await warm('c1-user', { org: a1.org, manager: await factory.createInternalManager(a1.org) });
      await inTenant(a1, (m) => refreshTokens.revokeAllForUser(m, a1.manager.userId, 'password_reset'));
      await expectGone(a1.hash);
      await expectGone(a2.hash);
      expect(await redisProvider.client.exists(cacheService.tokenEntryKey(colleague.hash))).toBe(1);
      expect((await meWith(a1.cookie)).status).toBe(401);
      expect((await meWith(a2.cookie)).status).toBe(401);
      expect((await meWith(colleague.cookie)).status).toBe(200);
    });

    it('password change (AuthService.setPassword, the real path): the entry goes and the next request is refused', async () => {
      const w = await warm('c1-password');
      await adminDataSource.query(`UPDATE core."user" SET must_reset_password = true WHERE id = $1`, [w.manager.userId]);
      await authService.setPassword(
        { organisationId: w.org.id, workspaceId: w.manager.workspaceId, userId: w.manager.userId, role: '', sessionId: w.sessionId },
        `C1-${randomBytes(12).toString('base64url')}-Aa9!`,
      );
      await expectGone(w.hash);
      expect((await meWith(w.cookie)).status).toBe(401);
    });

    it('log out other devices (all-except): both entries go (user index); the kept session still works and is cached again', async () => {
      const keep = await warm('c1-except');
      const other = await warm('c1-except', keep);
      await inTenant(keep, (m) => refreshTokens.revokeAllForUserExcept(m, keep.manager.userId, keep.sessionId, 'revoked_by_user'));
      await expectGone(keep.hash);
      await expectGone(other.hash);
      expect((await meWith(other.cookie)).status).toBe(401);
      expect((await meWith(keep.cookie)).status).toBe(200);
      expect(await redisProvider.client.exists(cacheService.tokenEntryKey(keep.hash))).toBe(1);
    });

    it('TENANT ISOLATION — organisation-wide revoke (suspension): every entry of organisation A goes, organisation B’s are untouched', async () => {
      const a = await warm('c1-org-a');
      const a2 = await warm('c1-org-a', { org: a.org, manager: await factory.createInternalManager(a.org) });
      const b = await warm('c1-org-b');
      await inTenant(a, (m) => refreshTokens.revokeAllForOrganisation(m, a.org.id, 'organisation_suspended'));
      await expectGone(a.hash);
      await expectGone(a2.hash);
      expect(await redisProvider.client.exists(cacheService.tokenEntryKey(b.hash))).toBe(1);
      expect(await redisProvider.client.scard(cacheService.indexKey({ kind: 'organisation', organisationId: b.org.id }))).toBeGreaterThan(0);
      expect((await meWith(a.cookie)).status).toBe(401);
      expect((await meWith(b.cookie)).status).toBe(200);
      // Different organisations never share an index key, and a user id never names an organisation index.
      expect(cacheService.indexKey({ kind: 'organisation', organisationId: a.org.id })).not.toBe(cacheService.indexKey({ kind: 'organisation', organisationId: b.org.id }));
      expect(cacheService.indexKey({ kind: 'user', userId: a.org.id })).not.toBe(cacheService.indexKey({ kind: 'organisation', organisationId: a.org.id }));
    });

    it('security-version bump alone (role set, membership, status): the entry goes at once; the still-live session is served again from PostgreSQL', async () => {
      const w = await warm('c1-bump');
      await inTenant(w, (m) => securityVersion.bumpUser(m, w.manager.userId));
      await expectGone(w.hash);
      expect((await meWith(w.cookie)).status).toBe(200);
    });

    it.each([
      ['account suspension (staff / manager / member paths)', 'account_suspended'],
      ['MFA change (enable, disable, reset: mfa-login / mfa-management)', 'mfa_enabled'],
      ['email change', 'email_changed'],
    ])('%s — bumpUser + revokeAllForUser in one transaction, as those services do: the entry goes, the next request is refused', async (_label, reason) => {
      const w = await warm(`c1-${reason}`);
      await inTenant(w, async (m) => {
        await securityVersion.bumpUser(m, w.manager.userId);
        await refreshTokens.revokeAllForUser(m, w.manager.userId, reason);
      });
      await expectGone(w.hash);
      expect((await meWith(w.cookie)).status).toBe(401);
    });

    it('L3 RACE — a revoke commits (and its delete runs) while a request is filling the cache: the fill’s liveness re-read refuses it and deletes the entry', async () => {
      const w = await warm('c1-race');
      await cacheService.invalidateEntry(w.hash, { sessionId: w.sessionId, userId: w.manager.userId, organisationId: w.org.id });
      const realSet = cacheService.set.bind(cacheService);
      const spy = jest.spyOn(cacheService, 'set').mockImplementation(async (hash, data) => {
        // The lookup already read the live row; the revoke commits now, and its after-commit delete finds nothing yet.
        await inTenant(w, (m) => refreshTokens.revokeFamily(m, w.sessionId, 'logout'));
        await new Promise((r) => setTimeout(r, 150));
        return realSet(hash, data); // the stale fill lands AFTER the revoke's delete
      });
      try {
        expect((await meWith(w.cookie)).status).toBe(401);
      } finally {
        spy.mockRestore();
      }
      expect(await redisProvider.client.exists(cacheService.tokenEntryKey(w.hash))).toBe(0);
      expect((await meWith(w.cookie)).status).toBe(401);
    });

    it('revoke, then a request within 60 s, even with the entry planted back: refused (401) by PostgreSQL, and the entry deleted', async () => {
      const w = await warm('c1-within-60s');
      await inTenant(w, (m) => refreshTokens.revokeFamily(m, w.sessionId, 'revoked_by_user'));
      await expectGone(w.hash);
      await plant(w.hash, { sessionId: w.sessionId, userId: w.manager.userId, organisationId: w.org.id });
      expect((await cacheService.get(w.hash))!.sessionId).toBe(w.sessionId); // a real HIT is served to the guard
      expect((await meWith(w.cookie)).status).toBe(401);
      expect(await redisProvider.client.exists(cacheService.tokenEntryKey(w.hash))).toBe(0);
    });

    it('a failed delete is logged (warn, never silent), the revoke still succeeds, and the request is still refused by PostgreSQL', async () => {
      const w = await warm('c1-delete-fails');
      const warn = jest.spyOn(Logger.prototype, 'warn');
      try {
        await withRedisDown(async () => {
          await inTenant(w, (m) => refreshTokens.revokeFamily(m, w.sessionId, 'logout')); // resolves: the revoke committed
          const deadline = Date.now() + 3_000;
          while (!warn.mock.calls.some((c) => /user session cache delete failed \(session, after logout\)/.test(String(c[0]))) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
        });
        const lines = warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(lines).toMatch(/user session cache delete failed \(session, after logout\)/);
        for (const value of [w.hash, w.cookie, w.sessionId, w.manager.userId]) expect(lines).not.toContain(value);
      } finally {
        warn.mockRestore();
      }
      expect(await redisProvider.client.exists(cacheService.tokenEntryKey(w.hash))).toBe(1); // the stale entry survived the failed delete
      expect((await meWith(w.cookie)).status).toBe(401); // PostgreSQL refuses it
      expect(await redisProvider.client.exists(cacheService.tokenEntryKey(w.hash))).toBe(0); // and the refusal removed it
    });

    describe('owner H153 / review-552-H153 L-2: the real chain (revoke → AfterCommitPublisher → afterCommit → request tracking)', () => {
      async function withFailingDeletes<T>(fn: () => Promise<T>): Promise<T> {
        const smembers = jest.spyOn(redisProvider.client, 'smembers').mockRejectedValue(new Error('simulated Redis failure'));
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        try {
          return await fn();
        } finally {
          smembers.mockRestore();
          warn.mockRestore();
          error.mockRestore();
          resetCacheDeleteBreakerForTests();
        }
      }

      it('POST /auth/logout whose cache delete fails: 503 SIGN_OUT_CACHE_NOT_CLEARED, every cookie cleared, the session dead', async () => {
        const org = await factory.createOrganisation('h153-logout-delete-fails');
        const manager = await factory.createInternalManager(org);
        const session = await loginFull(manager);
        const res = await withFailingDeletes(() => logout(session));
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ code: 'SIGN_OUT_CACHE_NOT_CLEARED' });
        const cleared = ((res.headers['set-cookie'] as unknown as string[] | undefined) ?? []).map((c) => c.split(';')[0]);
        expect(cleared).toEqual(expect.arrayContaining([`${WEB_SESSION_COOKIE_NAME}=`, 'rab_rt=']));
        expect(res.headers['clear-site-data']).toBe('"cache", "storage"');
        expect((await meWith(session.cookie)).status).toBe(401); // revoked in PostgreSQL either way
      });

      it('the same sign-out with a healthy Redis: 204', async () => {
        const org = await factory.createOrganisation('h153-logout-healthy');
        const manager = await factory.createInternalManager(org);
        expect((await logout(await loginFull(manager))).status).toBe(204);
      });

      it('POST /profile/sessions/logout-all and DELETE /profile/sessions whose cache delete fails: 503, not 200 (review M-1)', async () => {
        const org = await factory.createOrganisation('h153-profile-delete-fails');
        const manager = await factory.createInternalManager(org);
        const a = await loginFull(manager);
        const b = await loginFull(manager);
        const others = await withFailingDeletes(() =>
          request(app.getHttpServer()).delete('/rest/v1/profile/sessions').set('Authorization', `Bearer ${a.accessToken}`),
        );
        expect(others.status).toBe(503);
        expect(others.body).toMatchObject({ code: 'SIGN_OUT_CACHE_NOT_CLEARED' });
        expect((await meWith(b.cookie)).status).toBe(401); // b was revoked
        const everywhere = await withFailingDeletes(() =>
          request(app.getHttpServer()).post('/rest/v1/profile/sessions/logout-all').set('Authorization', `Bearer ${a.accessToken}`).send({}),
        );
        expect(everywhere.status).toBe(503);
        expect(everywhere.body).toMatchObject({ code: 'SIGN_OUT_CACHE_NOT_CLEARED' });
        expect((await meWith(a.cookie)).status).toBe(401);
      });
    });

    it('Redis down: a revoked session is refused and a live one is served, both from PostgreSQL (never fail open)', async () => {
      const live = await warm('c1-redis-down');
      const revoked = await warm('c1-redis-down', live);
      await inTenant(live, (m) => refreshTokens.revokeFamily(m, revoked.sessionId, 'logout'));
      await expectGone(revoked.hash);
      await withRedisDown(async () => {
        expect((await meWith(revoked.cookie)).status).toBe(401);
        expect((await meWith(live.cookie)).status).toBe(200);
      });
    });

    describe('owner H19 (2026-12-23): at most 60 s; every revoke deletes the key, then re-checks; Redis down falls back to PostgreSQL', () => {
      async function withTtlConfig<T>(seconds: unknown, fn: () => Promise<T>): Promise<T> {
        const env = app.get(EnvironmentService);
        const real = env.get.bind(env);
        const spy = jest.spyOn(env, 'get').mockImplementation(((key: string) => (key === 'USER_SESSION_CACHE_TTL_SECONDS' ? seconds : real(key as never))) as never);
        try {
          return await fn();
        } finally {
          spy.mockRestore();
        }
      }

      it('TTL: a configured 600 s (validation bypassed) still gives an entry of at most 60 s; a configured 5 s gives at most 5 s', async () => {
        await withTtlConfig(600, async () => {
          const w = await warm('h19-ttl-600');
          const ttl = await redisProvider.client.ttl(cacheService.tokenEntryKey(w.hash));
          expect(ttl).toBeGreaterThan(0);
          expect(ttl).toBeLessThanOrEqual(60);
        });
        await withTtlConfig(5, async () => {
          const w = await warm('h19-ttl-5');
          const ttl = await redisProvider.client.ttl(cacheService.tokenEntryKey(w.hash));
          expect(ttl).toBeGreaterThan(0);
          expect(ttl).toBeLessThanOrEqual(5);
        });
      });

      it('revoke re-check: an entry a concurrent fill writes while the revoke’s delete runs is deleted too, and the next request is refused', async () => {
        const w = await warm('h19-recheck');
        const lateHash = sha(`late-fill-${randomBytes(8).toString('hex')}`);
        const client = redisProvider.client;
        const realSmembers = client.smembers.bind(client) as unknown as (key: string) => Promise<string[]>;
        let planted = false;
        const spy = jest.spyOn(client, 'smembers').mockImplementation((async (key: string) => {
          const members = await realSmembers(key);
          if (!planted) {
            planted = true;
            // A request that read the session before the revoke committed lands its SET now, after this pass's read.
            await plant(lateHash, { sessionId: w.sessionId, userId: w.manager.userId, organisationId: w.org.id });
          }
          return members;
        }) as never);
        try {
          await inTenant(w, (m) => refreshTokens.revokeFamily(m, w.sessionId, 'logout'));
          await expectGone(w.hash);
          await expectGone(lateHash);
        } finally {
          spy.mockRestore();
        }
        expect(planted).toBe(true);
        expect(await client.exists(cacheService.indexKey({ kind: 'session', sessionId: w.sessionId }))).toBe(0);
        expect((await meWith(w.cookie)).status).toBe(401);
      });

      it('L3 RACE with the guard’s own delete failing too: the stale entry survives, yet the next request is still refused by PostgreSQL', async () => {
        const w = await warm('h19-race-drop-fails');
        await cacheService.invalidateEntry(w.hash, { sessionId: w.sessionId, userId: w.manager.userId, organisationId: w.org.id });
        const realSet = cacheService.set.bind(cacheService);
        const setSpy = jest.spyOn(cacheService, 'set').mockImplementationOnce(async (hash, data) => {
          await inTenant(w, (m) => refreshTokens.revokeFamily(m, w.sessionId, 'logout'));
          await new Promise((r) => setTimeout(r, 150));
          return realSet(hash, data);
        });
        const dropSpy = jest.spyOn(cacheService, 'invalidateEntry').mockResolvedValueOnce(false);
        try {
          expect((await meWith(w.cookie)).status).toBe(401);
          expect(await redisProvider.client.exists(cacheService.tokenEntryKey(w.hash))).toBe(1); // resurrected entry, delete failed
          expect((await cacheService.get(w.hash))!.sessionId).toBe(w.sessionId); // the next request is a real HIT
          expect((await meWith(w.cookie)).status).toBe(401); // refused by PostgreSQL all the same
        } finally {
          setSpy.mockRestore();
          dropSpy.mockRestore();
        }
        expect(await redisProvider.client.exists(cacheService.tokenEntryKey(w.hash))).toBe(0); // and that refusal removed it
      });

      it('Redis down for the revoke AND the next request: the revoke commits, the request is checked against PostgreSQL and refused', async () => {
        const w = await warm('h19-redis-down-throughout');
        const other = await warm('h19-redis-down-throughout', w);
        await withRedisDown(async () => {
          await inTenant(w, (m) => refreshTokens.revokeFamily(m, w.sessionId, 'logout')); // commits; its delete fails (logged)
          const started = Date.now();
          expect((await meWith(w.cookie)).status).toBe(401);
          expect((await meWith(other.cookie)).status).toBe(200);
          expect(Date.now() - started).toBeLessThan(5_000);
        });
        expect((await meWith(w.cookie)).status).toBe(401); // Redis back, the stale entry a HIT: PostgreSQL still refuses it
      });
    });

    it('statements: a HIT skips exactly the cookie lookup and its pool checkout (2); the PostgreSQL liveness statement runs on hit and miss alike', async () => {
      const w = await warm('c1-statements');
      /* eslint-disable-next-line @typescript-eslint/no-var-requires */
      const pg = require('pg');
      const texts = new Map<string, string[]>();
      const origQuery = pg.Client.prototype.query;
      pg.Client.prototype.query = function recordingQuery(this: unknown, config: unknown, ...rest: unknown[]) {
        const text = typeof config === 'string' ? config : (config as { text?: string } | null)?.text;
        const ctx = getRequestContext();
        if (ctx && typeof text === 'string') texts.set(ctx.requestId, [...(texts.get(ctx.requestId) ?? []), text.replace(/\s+/g, ' ').trim()]);
        return origQuery.call(this, config, ...rest);
      };
      const measure = async () => {
        let done: RequestCompletePayload | undefined;
        const unsubscribe = subscribeToRequestMetrics((p) => {
          if (!done) done = p;
        });
        // Background traffic never bumps last_seen_at, so the statement list is the same on every run.
        const res = await request(app.getHttpServer()).get('/rest/v1/auth/me').set('Cookie', [`${WEB_SESSION_COOKIE_NAME}=${w.cookie}`]).set('x-crewflow-background', '1');
        unsubscribe();
        expect(res.status).toBe(200);
        return { sqlCount: done!.sqlCount, statements: texts.get(done!.requestId) ?? [] };
      };
      try {
        const hit = await measure();
        // Flag off (the emergency off; the default is on): every cookie request reads PostgreSQL for the lookup.
        const miss = await (async () => {
          const off = jest.spyOn(cacheService, 'isEnabled').mockReturnValue(false);
          try {
            return await measure();
          } finally {
            off.mockRestore();
          }
        })();
        const lookups = (list: string[]) => list.filter((t) => t.includes('auth_find_session_by_web_token_hash')).length;
        const liveness = (list: string[]) => list.filter((t) => /core\.refresh_token/.test(t) && /family_id/.test(t)).length;
        expect(lookups(miss.statements)).toBe(1);
        expect(lookups(hit.statements)).toBe(0);
        expect(liveness(miss.statements)).toBeGreaterThanOrEqual(1);
        expect(liveness(hit.statements)).toBe(liveness(miss.statements)); // liveness is never what the cache saves
        expect(miss.statements.length - hit.statements.length).toBe(2);
        expect(miss.sqlCount - hit.sqlCount).toBe(2);
        // eslint-disable-next-line no-console
        console.log(`[c1-statements] GET /auth/me (cookie, background): flag off ${miss.statements.length} wire statements (sqlCount ${miss.sqlCount}); flag on, hit ${hit.statements.length} (sqlCount ${hit.sqlCount})`);
      } finally {
        pg.Client.prototype.query = origQuery;
      }
    });
  });
});
