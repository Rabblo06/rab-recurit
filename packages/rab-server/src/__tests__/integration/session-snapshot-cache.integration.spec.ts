// Both flags must be set before Nest's ConfigModule reads process.env at module compile time (each test file gets its own
// process.env copy, so this never leaks into another file).
process.env.USER_SESSION_CACHE_ENABLED = 'true';
process.env.USER_SESSION_SNAPSHOT_CACHE_ENABLED = 'true';

import 'reflect-metadata';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../app.module';
import type { Organisation } from '../../modules/identity/entities';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { AuthSecuritySnapshotService } from '../../engine/core-modules/auth/services/auth-security-snapshot.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { SecurityVersionService } from '../../engine/core-modules/auth/services/security-version.service';
import { SessionValidityService } from '../../engine/core-modules/auth/services/session-validity.service';
import { UserSessionCacheService } from '../../engine/core-modules/auth/services/user-session-cache.service';
import { cacheDeleteBreakerOpen, resetCacheDeleteBreakerForTests, tripCacheDeleteBreaker } from '../../engine/core-modules/session-snapshot-cache/cache-delete-breaker';
import { SessionSnapshotCacheService, type SessionSnapshotEntry } from '../../engine/core-modules/session-snapshot-cache/session-snapshot-cache.service';
import { getRequestContext } from '../../engine/observability/request-context';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentityFactory } from './helpers/test-identities';

/**
 * Recruit §7 PR B: the session-snapshot cache ("v2", owner H47 Y1–Y11, plus the F-1 generation fence), through real HTTP
 * requests against real PostgreSQL and Redis. The property under test: a hit answers the sign-in check with no PostgreSQL
 * statement, and NOTHING that changes the answer (logout, a revoke, a status change, a role edit) is ever served from the
 * cache after the change's own response.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

const COOKIE = 'crewflow_session';
const CORS_ORIGIN = 'http://localhost:5173';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

describeIfDb('Recruit §7 PR B — session-snapshot cache (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;
  let snapshotCache: SessionSnapshotCacheService;
  let userSessionCache: UserSessionCacheService;
  let securitySnapshot: AuthSecuritySnapshotService;
  let securityVersion: SecurityVersionService;
  let sessionValidity: SessionValidityService;
  let redis: AuthCacheRedisClientProvider;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    snapshotCache = moduleRef.get(SessionSnapshotCacheService);
    userSessionCache = moduleRef.get(UserSessionCacheService);
    securitySnapshot = moduleRef.get(AuthSecuritySnapshotService);
    securityVersion = moduleRef.get(SecurityVersionService);
    sessionValidity = moduleRef.get(SessionValidityService);
    redis = moduleRef.get(AuthCacheRedisClientProvider);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  beforeEach(() => resetCacheDeleteBreakerForTests());
  afterEach(() => {
    jest.restoreAllMocks();
    resetCacheDeleteBreakerForTests();
  });

  type Manager = Awaited<ReturnType<TestIdentityFactory['createInternalManager']>>;
  type Signed = { org: Organisation; manager: Manager; cookie: string; hash: string; rabRt: string; accessToken: string; sessionId: string };

  function cookieFrom(res: request.Response, name: string): string | undefined {
    const raw = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
    const line = raw.find((c) => c.startsWith(`${name}=`));
    return line ? decodeURIComponent(line.split(';')[0]!.slice(name.length + 1)) : undefined;
  }

  const me = (cookie: string) => request(app.getHttpServer()).get('/rest/v1/auth/me').set('Cookie', [`${COOKIE}=${cookie}`]).set('x-crewflow-background', '1');
  const meBearer = (token: string) => request(app.getHttpServer()).get('/rest/v1/auth/me').set('Authorization', `Bearer ${token}`).set('x-crewflow-background', '1');

  async function signIn(label: string, existing?: { org: Organisation; manager: Manager }): Promise<Signed> {
    const org = existing?.org ?? (await factory.createOrganisation(label));
    const manager = existing?.manager ?? (await factory.createInternalManager(org));
    const res = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
    if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
    const cookie = cookieFrom(res, COOKIE);
    const rabRt = cookieFrom(res, 'rab_rt');
    if (!cookie || !rabRt) throw new Error('login did not set its cookies');
    const hash = sha(cookie);
    const [row] = await adminDataSource.query<Array<{ id: string }>>('SELECT id FROM core.user_session WHERE web_session_token_hash = $1', [hash]);
    return { org, manager, cookie, hash, rabRt, accessToken: (res.body as { accessToken: string }).accessToken, sessionId: row!.id };
  }

  /** Signed in, and the cookie's v2 entry proved present (so no assertion below is vacuous). */
  async function warm(label: string, existing?: { org: Organisation; manager: Manager }): Promise<Signed> {
    const s = await signIn(label, existing);
    expect((await me(s.cookie)).status).toBe(200);
    expect(await redis.client.exists(snapshotCache.entryKey({ kind: 'cookie', hash: s.hash }))).toBe(1);
    return s;
  }

  const ids = (s: Signed) => ({ sessionId: s.sessionId, userId: s.manager.userId, organisationId: s.org.id });
  const inTenant = <T>(s: Signed, fn: (m: EntityManager) => Promise<T>) =>
    tenantContext.runInTenantContext({ organisationId: s.org.id, workspaceId: null, userId: s.manager.userId, role: '' }, fn);

  it('sanity: both flags are on and the cache is active', () => {
    expect(snapshotCache.isEnabled()).toBe(true);
    expect(snapshotCache.isActive()).toBe(true);
  });

  it('miss fills (TTL ≤ 60 s); a hit runs no PostgreSQL statement for sign-in and gives the same identity', async () => {
    const s = await signIn('ssc-hit');
    const build = jest.spyOn(securitySnapshot, 'buildWithDeadlines');
    expect((await me(s.cookie)).status).toBe(200);
    expect(build).toHaveBeenCalledTimes(1);
    const key = snapshotCache.entryKey({ kind: 'cookie', hash: s.hash });
    const ttl = await redis.client.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    // Never stored: the cookie, its hash.
    const raw = (await redis.client.get(key))!;
    expect(raw).not.toContain(s.cookie);
    expect(raw).not.toContain(s.hash);

    /* eslint-disable-next-line @typescript-eslint/no-var-requires */
    const pg = require('pg');
    const statements: string[] = [];
    const orig = pg.Client.prototype.query;
    pg.Client.prototype.query = function recording(this: unknown, config: unknown, ...rest: unknown[]) {
      const text = typeof config === 'string' ? config : (config as { text?: string } | null)?.text;
      if (getRequestContext() && typeof text === 'string') statements.push(text.replace(/\s+/g, ' '));
      return orig.call(this, config, ...rest);
    };
    let res: request.Response;
    try {
      build.mockClear();
      const plainBuild = jest.spyOn(securitySnapshot, 'build');
      res = await me(s.cookie);
      expect(build).not.toHaveBeenCalled();
      expect(plainBuild).not.toHaveBeenCalled();
    } finally {
      pg.Client.prototype.query = orig;
    }
    expect(res.status).toBe(200);
    const signInStatements = statements.filter((t) =>
      /auth_find_session_by_web_token_hash|resolve_membership_for_session|core\.refresh_token|effective_permission_keys|is_active_platform_admin/.test(t),
    );
    expect(signInStatements).toEqual([]);
    // eslint-disable-next-line no-console
    console.log(`[cache7-statements] GET /auth/me cookie v2-hit wire=${statements.length} auth=${signInStatements.length}`);
  });

  it('logout: the very next request is 401 (the delete was awaited by the logout response), and the entry is gone', async () => {
    const s = await warm('ssc-logout');
    const out = await request(app.getHttpServer())
      .post('/rest/v1/auth/logout')
      .set('Origin', CORS_ORIGIN)
      .set('Authorization', `Bearer ${s.accessToken}`)
      .set('Cookie', [`rab_rt=${s.rabRt}`]);
    expect(out.status).toBeLessThan(300);
    expect(await redis.client.exists(snapshotCache.entryKey({ kind: 'cookie', hash: s.hash }))).toBe(0);
    expect((await me(s.cookie)).status).toBe(401);
  });

  it('a user security change (status + bumpUser) deletes the entry at commit: the next request reads PostgreSQL and is refused', async () => {
    const s = await warm('ssc-status');
    await adminDataSource.query(`UPDATE core."user" SET status = 'suspended' WHERE id = $1`, [s.manager.userId]);
    await inTenant(s, (m) => securityVersion.bumpUser(m, s.manager.userId));
    // The after-commit delete has no request context here: wait for it (bounded).
    const key = snapshotCache.entryKey({ kind: 'cookie', hash: s.hash });
    for (let i = 0; i < 100 && (await redis.client.exists(key)) === 1; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await redis.client.exists(key)).toBe(0);
    expect((await me(s.cookie)).status).toBe(401);
  });

  it('L1(c): a change made in another process whose delete failed after its INCR: the entry is still there, yet the next request reads PostgreSQL and is refused', async () => {
    const s = await warm('ssc-xproc');
    // Another process (a containment CLI run, the worker) committed the suspension and INCRed the user generation, then
    // its delete failed: its breaker opened, this process's did not. Only the counter moved.
    await adminDataSource.query(`UPDATE core."user" SET status = 'suspended' WHERE id = $1`, [s.manager.userId]);
    const [, userGen] = snapshotCache.generationKeys(ids(s));
    await redis.client.incr(userGen);
    expect(await redis.client.exists(snapshotCache.entryKey({ kind: 'cookie', hash: s.hash }))).toBe(1);
    expect(snapshotCache.isActive()).toBe(true);
    expect((await me(s.cookie)).status).toBe(401);
  });

  it("Y4: a role permission edit (bumpRole) deletes every entry of the role's organisation, and bumps its generation", async () => {
    const s = await warm('ssc-role');
    const [role] = await adminDataSource.query<Array<{ role_id: string }>>('SELECT role_id FROM core.user_role WHERE user_id = $1 LIMIT 1', [s.manager.userId]);
    expect(role).toBeDefined();
    const [, , orgGen] = snapshotCache.generationKeys(ids(s));
    const before = await redis.client.get(orgGen);
    await inTenant(s, (m) => securityVersion.bumpRole(m, role!.role_id, s.org.id));
    const key = snapshotCache.entryKey({ kind: 'cookie', hash: s.hash });
    for (let i = 0; i < 100 && (await redis.client.exists(key)) === 1; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await redis.client.exists(key)).toBe(0);
    expect(await redis.client.get(orgGen)).not.toBe(before);
  });

  it('F-1: a fill whose generations were read before an invalidation stores nothing; a clean fill stores', async () => {
    const s = await signIn('ssc-fence');
    const security = await securitySnapshot.buildWithDeadlines({ sid: s.sessionId, sub: s.manager.userId, org: s.org.id, webSessionTokenHash: s.hash, background: true });
    expect(security.snapshot).not.toBeNull();
    expect(security.deadlines).not.toBeNull();
    const credential = { kind: 'cookie' as const, hash: s.hash };
    const key = snapshotCache.entryKey(credential);

    for (const target of [
      { kind: 'organisation' as const, organisationId: s.org.id },
      { kind: 'user' as const, userId: s.manager.userId },
      { kind: 'session' as const, sessionId: s.sessionId },
    ]) {
      const ticket = (await snapshotCache.readGenerations(ids(s)))!;
      await userSessionCache.invalidate(target, 'test_fence');
      const outcome = await snapshotCache.fill(ticket, credential, { applicationTarget: 'manager_web', security: security.snapshot! }, security.deadlines!);
      expect(outcome).toBe('fenced');
      expect(await redis.client.exists(key)).toBe(0);
    }
    const ticket = (await snapshotCache.readGenerations(ids(s)))!;
    expect(await snapshotCache.fill(ticket, credential, { applicationTarget: 'manager_web', security: security.snapshot! }, security.deadlines!)).toBe('stored');
    expect(await redis.client.exists(key)).toBe(1);
  });

  it('Bearer: keyed by the verified session id; a cookie entry is never read for it; the second Bearer request is a hit', async () => {
    const s = await warm('ssc-bearer');
    const build = jest.spyOn(securitySnapshot, 'buildWithDeadlines');
    expect((await meBearer(s.accessToken)).status).toBe(200);
    expect(build).toHaveBeenCalledTimes(1); // the warm cookie entry was not used
    expect(await redis.client.exists(snapshotCache.entryKey({ kind: 'bearer', sessionId: s.sessionId }))).toBe(1);
    build.mockClear();
    expect((await meBearer(s.accessToken)).status).toBe(200);
    expect(build).not.toHaveBeenCalled();
  });

  it('integrity: an edited value, or a value moved to another session\'s key, is a miss; PostgreSQL then decides', async () => {
    const org = await factory.createOrganisation('ssc-mac');
    const a = await warm('ssc-mac-a', { org, manager: await factory.createInternalManager(org) });
    const b = await warm('ssc-mac-b', { org, manager: await factory.createInternalManager(org) });
    const keyA = snapshotCache.entryKey({ kind: 'cookie', hash: a.hash });
    const keyB = snapshotCache.entryKey({ kind: 'cookie', hash: b.hash });

    // Edited: isPlatformAdmin flipped inside the sealed data, MAC kept.
    const sealed = JSON.parse((await redis.client.get(keyA))!) as { d: string; m: string };
    const edited = { ...(JSON.parse(sealed.d) as SessionSnapshotEntry), isPlatformAdmin: true };
    await redis.client.set(keyA, JSON.stringify({ d: JSON.stringify(edited), m: sealed.m }), 'EX', 60);
    expect(await snapshotCache.get({ kind: 'cookie', hash: a.hash })).toBeNull();

    // Moved: A's genuine sealed value under B's key.
    await redis.client.set(keyB, JSON.stringify(sealed), 'EX', 60);
    expect(await snapshotCache.get({ kind: 'cookie', hash: b.hash })).toBeNull();
    const build = jest.spyOn(securitySnapshot, 'buildWithDeadlines');
    const res = await me(b.cookie);
    expect(res.status).toBe(200);
    expect(build).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(res.body)).toContain(b.manager.userId);
    expect(JSON.stringify(res.body)).not.toContain(a.manager.userId);
  });

  it('breaker open: nothing is read or stored; every request takes the full PostgreSQL path', async () => {
    const s = await warm('ssc-breaker');
    tripCacheDeleteBreaker('test');
    expect(cacheDeleteBreakerOpen()).toBe(true);
    const build = jest.spyOn(securitySnapshot, 'build');
    expect((await me(s.cookie)).status).toBe(200);
    expect(build).toHaveBeenCalledTimes(1);
    expect(await snapshotCache.readGenerations(ids(s))).toBeNull();
  });

  it('S6-2: a re-check that refuses the session deletes the new entry and answers 401; a re-check error deletes it and answers 503', async () => {
    const s = await signIn('ssc-recheck');
    const key = snapshotCache.entryKey({ kind: 'cookie', hash: s.hash });
    jest.spyOn(sessionValidity, 'assertActiveReadOnly').mockRejectedValueOnce(new UnauthorizedException('Please sign in again.'));
    expect((await me(s.cookie)).status).toBe(401);
    expect(await redis.client.exists(key)).toBe(0);

    jest.spyOn(sessionValidity, 'assertActiveReadOnly').mockRejectedValueOnce(new Error('connection reset'));
    expect((await me(s.cookie)).status).toBe(503);
    expect(await redis.client.exists(key)).toBe(0);
  });

  it("H106: assertActiveReadOnly gives the same answer with rab.workspace_id '' as with the session's real workspace id", async () => {
    const s = await signIn('ssc-h106');
    expect(s.manager.workspaceId).toBeTruthy();
    const check = (workspaceId: string | null) =>
      tenantContext
        .runInTenantContext({ organisationId: s.org.id, workspaceId, userId: s.manager.userId, role: '' }, (m) =>
          sessionValidity.assertActiveReadOnly(m, { sid: s.sessionId, userId: s.manager.userId, organisationId: s.org.id }),
        )
        .then(
          () => 'active',
          (error: unknown) => (error instanceof UnauthorizedException ? 'refused' : `error: ${String(error)}`),
        );
    expect(await check(null)).toBe('active');
    expect(await check(s.manager.workspaceId)).toBe('active');

    await adminDataSource.query('UPDATE core.user_session SET revoked_at = now() WHERE id = $1', [s.sessionId]);
    expect(await check(null)).toBe('refused');
    expect(await check(s.manager.workspaceId)).toBe('refused');
  });
});
