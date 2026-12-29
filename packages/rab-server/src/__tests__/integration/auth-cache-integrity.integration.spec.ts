import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Redis from 'ioredis';
import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * F-06 (SECURITY_FINDINGS.md): "Redis is inside the authentication trust boundary". Both auth caches ON, real Redis (an isolated
 * DB index), real PostgreSQL. An attacker who can WRITE Redis but holds neither a victim's cookie nor APP_SECRET must gain nothing:
 *  - cache 1 (usersession): a forged entry mapping an attacker-chosen cookie to a victim's live session id → 401, because the
 *    authoritative session check now binds the presented cookie hash to the session row;
 *  - cache 2 (authctx): a forged snapshot under the current version key claiming platform admin → ignored (HMAC fails), the
 *    snapshot is rebuilt from PostgreSQL, and no privilege is granted.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const ORIGIN = 'http://localhost:5173';

describeIfDb('auth cache integrity with Redis caches enabled (F-06)', () => {
  jest.setTimeout(240_000);

  let app: INestApplication;
  let owner: DataSource;
  let redis: Redis;
  let factory: TestIdentityFactory;
  let victim: TestIdentity;
  let victimSession: string;
  // C1: entry keys are HMAC-named (key from HKDF of the auth-context MAC key). These tests take the WORST case — an attacker
  // who can write Redis AND name keys — by naming keys through the application's own service.
  let sessionKey: (session: string) => string;

  const http = () => request(app.getHttpServer());
  const cookie = (session: string) => ({ Cookie: `crewflow_session=${session}`, Origin: ORIGIN });
  const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
  // SCAN, never KEYS: this suite also runs as the restricted `crewflow` ACL user (KEYS is denied; owner answers R1/R2).
  const authctxKeys = async (): Promise<string[]> => {
    const found: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = await redis.scan(cursor, 'MATCH', 'crewflow:test:authctx:*', 'COUNT', 500);
      cursor = next;
      found.push(...batch);
    } while (cursor !== '0');
    return found;
  };

  beforeAll(async () => {
    process.env.USER_SESSION_CACHE_ENABLED = 'true';
    process.env.AUTH_CONTEXT_CACHE_ENABLED = 'true';
    redis = new Redis(process.env.REDIS_URL!, { disableClientInfo: true });
    const { AppModule } = await import('../../app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    const { TenantContextService } = await import('../../engine/core-modules/tenant/tenant-context.service');
    const { PasswordHashingService } = await import('../../engine/core-modules/auth/services/password-hashing.service');
    const { UserSessionCacheService } = await import('../../engine/core-modules/auth/services/user-session-cache.service');
    const sessionCache = app.get(UserSessionCacheService);
    sessionKey = (session: string) => sessionCache.tokenEntryKey(sha256(session));
    factory = new TestIdentityFactory({
      app,
      dataSource: app.get(DataSource),
      adminDataSource: owner,
      tenantContext: app.get(TenantContextService),
      passwordHashing: app.get(PasswordHashingService),
    });
    victim = await factory.createInternalManager(await factory.createOrganisation('f06'), { permissions: 'production' });
    const login = await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: victim.email, password: victim.password, applicationTarget: 'manager_web' });
    expect(login.status).toBe(200);
    victimSession = ([] as string[]).concat(login.headers['set-cookie'] ?? []).find((c) => c.startsWith('crewflow_session='))!.split(';')[0]!.split('=')[1]!;
  });

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
    await redis?.quit();
  });

  it('the genuine cookie path works and really populates both caches (the protections below are not vacuous)', async () => {
    expect((await http().get('/rest/v1/auth/me').set(cookie(victimSession))).status).toBe(200);
    expect((await http().get('/rest/v1/auth/me').set(cookie(victimSession))).status).toBe(200);
    expect(await redis.exists(sessionKey(victimSession))).toBe(1);
    expect((await authctxKeys()).length).toBeGreaterThan(0);
  });

  it('cache 1: a forged entry mapping an attacker-chosen cookie to the victim’s LIVE session is refused (401)', async () => {
    const genuine = JSON.parse((await redis.get(sessionKey(victimSession)))!);
    const attackerCookie = `crewflow_sess_${randomBytes(32).toString('base64url')}`;
    await redis.set(sessionKey(attackerCookie), JSON.stringify(genuine), 'EX', 300);

    const res = await http().get('/rest/v1/auth/me').set(cookie(attackerCookie));
    expect(res.status).toBe(401);
    expect(res.body.id).toBeUndefined();
    // The victim's own session is unaffected (the mismatch denies without touching or bumping their row).
    expect((await http().get('/rest/v1/auth/me').set(cookie(victimSession))).status).toBe(200);
  });

  it('cache 2: a forged snapshot under the CURRENT version key claiming platform admin is ignored — no privilege is granted', async () => {
    expect((await http().get('/rest/v1/admin/organisations').set(cookie(victimSession))).status).toBe(403);
    const keys = await authctxKeys();
    expect(keys.length).toBeGreaterThan(0);
    const forged = {
      accountStatus: 'active', mustResetPassword: false, roles: ['manager'], isPlatformAdmin: true,
      maintenanceModeEnabled: false, organisationSuspended: false, effectivePermissions: ['manager.manage', 'role.manage'],
    };
    // `/auth/me` reports the SNAPSHOT's own isPlatformAdmin (PlatformAdminGuard re-checks PostgreSQL separately), so it shows
    // directly whether a forged snapshot was trusted. Both the legacy plain format and an envelope with a made-up MAC are tried.
    for (const forge of [(k: string) => JSON.stringify(forged), (k: string) => JSON.stringify({ d: JSON.stringify(forged), m: k.length ? 'ab'.repeat(32) : '' })]) {
      for (const key of await authctxKeys()) await redis.set(key, forge(key), 'EX', 300);
      const me = await http().get('/rest/v1/auth/me').set(cookie(victimSession));
      expect(me.status).toBe(200);
      expect(me.body.isPlatformAdmin).toBe(false);
      expect((await http().get('/rest/v1/admin/organisations').set(cookie(victimSession))).status).toBe(403);
    }
  });

  it('after logout the session cannot be revived through any cache entry', async () => {
    const login = await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: victim.email, password: victim.password, applicationTarget: 'manager_web' });
    const session = ([] as string[]).concat(login.headers['set-cookie'] ?? []).find((c) => c.startsWith('crewflow_session='))!.split(';')[0]!.split('=')[1]!;
    expect((await http().get('/rest/v1/auth/me').set(cookie(session))).status).toBe(200);
    const cached = await redis.get(sessionKey(session));
    expect((await http().post('/rest/v1/auth/logout').set(cookie(session)).send({})).status).toBeLessThan(300);
    await new Promise((r) => setTimeout(r, 300)); // C1: logout's own after-commit delete is detached; let it finish first
    if (cached) await redis.set(sessionKey(session), cached, 'EX', 300); // re-plant the old entry (logout deleted it, C1)
    expect((await http().get('/rest/v1/auth/me').set(cookie(session))).status).toBe(401);
  });

  it('Step 6 (#430): the audited cache:flush CLI never grants access — refusals touch nothing, a run writes one audit row, a revoked session stays revoked', async () => {
    const { CacheFlushCommand } = await import('../../command/cache-flush.command');
    const { AuditService } = await import('../../engine/core-modules/audit/audit.service');
    const { TenantContextService } = await import('../../engine/core-modules/tenant/tenant-context.service');
    // The real command class with the API's real DataSource, tenant context and AuditService (the same three providers the
    // CommandModule injects): the pre-auth actor lookup, the platform-admin check, the identity check and the RLS-bound audit
    // insert all run against PostgreSQL, and the flush against this suite's Redis.
    const command = new CacheFlushCommand(app.get(DataSource), app.get(TenantContextService), app.get(AuditService, { strict: false }));
    const org = victim.organisationId;
    const admin = await factory.createOrgAdmin({ id: org }, { platformAdmin: true });
    const foreignOrg = await factory.createOrganisation('f06-foreign');
    const flushAudits = async (organisationId: string): Promise<Array<{ actor_user_id: string; metadata: Record<string, unknown> }>> =>
      owner.query(`SELECT actor_user_id, metadata FROM core.audit_log WHERE organisation_id = $1 AND action = 'ops.cache_flushed' ORDER BY created_at, id`, [organisationId]);

    // A session that is cached, then revoked; its stale cache entry is planted back so the flush has something real to remove.
    const login = await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: victim.email, password: victim.password, applicationTarget: 'manager_web' });
    expect(login.status).toBe(200);
    const revoked = ([] as string[]).concat(login.headers['set-cookie'] ?? []).find((c) => c.startsWith('crewflow_session='))!.split(';')[0]!.split('=')[1]!;
    expect((await http().get('/rest/v1/auth/me').set(cookie(revoked))).status).toBe(200);
    const stale = await redis.get(sessionKey(revoked));
    expect(stale).not.toBeNull(); // the cache really held it (not vacuous)
    expect((await http().post('/rest/v1/auth/logout').set(cookie(revoked)).send({})).status).toBeLessThan(300);
    expect((await http().get('/rest/v1/auth/me').set(cookie(revoked))).status).toBe(401);
    await new Promise((r) => setTimeout(r, 300)); // C1: logout's own after-commit delete is detached; let it finish first
    await redis.set(sessionKey(revoked), stale!, 'EX', 300); // planted after the 401, so nothing else can have removed it
    expect((await http().get('/rest/v1/auth/me').set(cookie(victimSession))).status).toBe(200);
    expect(await redis.exists(sessionKey(revoked))).toBe(1);
    expect(await redis.exists(sessionKey(victimSession))).toBe(1);
    expect((await authctxKeys()).length).toBeGreaterThan(0);
    const auditsBefore = (await flushAudits(org)).length;

    // ABUSE: an actor who is not an active platform admin, and a platform admin naming a foreign organisation, are refused
    // before Redis is touched: both keys survive and no audit row is written anywhere.
    await expect(command.run(['usersession'], { actorEmail: victim.email.toLowerCase(), organisation: org, environment: 'test' })).rejects.toThrow(/not an active platform admin/);
    await expect(command.run(['usersession'], { actorEmail: admin.email, organisation: foreignOrg.id, environment: 'test' })).rejects.toThrow(/not the actor's own organisation/);
    await expect(command.run(['*'], { actorEmail: admin.email, organisation: org, environment: 'test' })).rejects.toThrow();
    await expect(command.run(['usersession'], { actorEmail: admin.email, organisation: org, environment: 'production' })).rejects.toThrow(/does not match this process's NODE_ENV/); // R4
    expect(await redis.exists(sessionKey(revoked))).toBe(1);
    expect(await redis.exists(sessionKey(victimSession))).toBe(1);
    expect(await flushAudits(org)).toHaveLength(auditsBefore);
    expect(await flushAudits(foreignOrg.id)).toHaveLength(0);

    // The real run, both auth namespaces: counts only on stdout (never the URL), one audit row per run naming the actor.
    const printed: string[] = [];
    const spy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void printed.push(args.map(String).join(' ')));
    try {
      await command.run(['usersession'], { actorEmail: admin.email, organisation: org, environment: 'test' });
      await command.run(['authctx'], { actorEmail: admin.email, organisation: org, environment: 'test' });
    } finally {
      spy.mockRestore();
    }
    expect(printed.join('\n')).not.toContain(process.env.REDIS_URL!);
    expect(await redis.exists(sessionKey(revoked))).toBe(0);
    expect(await redis.exists(sessionKey(victimSession))).toBe(0);
    expect(await authctxKeys()).toHaveLength(0);
    const audits = (await flushAudits(org)).slice(auditsBefore);
    expect(audits).toHaveLength(2);
    expect(audits.map((a) => a.actor_user_id)).toEqual([admin.userId, admin.userId]);
    expect(audits[0]!.metadata).toMatchObject({ namespace: 'usersession', env: 'test', via: 'cli', outcome: 'flushed' });
    expect(audits[0]!.metadata.deletedKeys as number).toBeGreaterThanOrEqual(2);
    expect(audits[1]!.metadata).toMatchObject({ namespace: 'authctx', env: 'test', via: 'cli', outcome: 'flushed' });

    // Revoked stays revoked (PostgreSQL is re-read, not the flushed cache); the live session is rebuilt, not lost or widened.
    expect((await http().get('/rest/v1/auth/me').set(cookie(revoked))).status).toBe(401);
    expect((await http().get('/rest/v1/auth/me').set(cookie(revoked))).status).toBe(401);
    // Not asserted: that the revoked cookie's usersession entry stays gone. That cache is an identity lookup only (cookie
    // hash -> session row; user-session-cache.service.ts), so the 401 request may rebuild it; liveness is decided in
    // PostgreSQL on every request, which is why the answer stays 401.
    const live = await http().get('/rest/v1/auth/me').set(cookie(victimSession));
    expect(live.status).toBe(200);
    expect(live.body.isPlatformAdmin).toBe(false);
    expect(await redis.exists(sessionKey(victimSession))).toBe(1);
    expect((await http().get('/rest/v1/admin/organisations').set(cookie(victimSession))).status).toBe(403);
  });
});
