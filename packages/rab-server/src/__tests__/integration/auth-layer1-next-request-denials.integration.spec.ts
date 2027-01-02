import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import type { SecurityAuditEvent } from '../../engine/core-modules/audit-sink/security-audit-sink';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import {
  AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE,
  AuthContextCacheNotClearedException,
  clearAuthContextCacheAfterWrite,
  currentAuthContextCacheInvalidatorForTests,
  setAuthContextCacheReportSinkForTests,
} from '../../engine/core-modules/auth/services/auth-context-cache-invalidation';
import { AuthContextCacheService } from '../../engine/core-modules/auth/services/auth-context-cache.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { resetCacheDeleteBreakerForTests } from '../../engine/core-modules/session-snapshot-cache/cache-delete-breaker';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { scanKeys } from './helpers/test-redis';

/**
 * Auth-cache layer 1 (2026-12-17: M1-M7, statement merges, window 0): every change to the auth path is a merge of statements
 * that still run on EVERY request, never a cache. These are the owner's required denial tests, through the real HTTP stack
 * on real PostgreSQL: a revoked permission, a revoked session and a suspended user each fail on the VERY NEXT request, after
 * that same credential succeeded on the request before.
 *
 * Each case runs for the two shapes the merged security statement (M3, SQL-3) now has:
 *   - 'bump not due' (fresh session, last seen under 5 minutes ago): the merged statement's liveness flags alone decide, and
 *     SessionValidityService.assertActive (the bump) does not run;
 *   - 'bump due' (last seen 10 minutes ago, not background): the merged statement decides, then assertActive re-checks and bumps;
 *   - 'background' (x-crewflow-background: 1, last seen 10 minutes ago): never bumps (CF-20), so only the merged flags decide;
 * and for both credential kinds (Bearer, the mobile / API token; the web session cookie, whose hash is also checked, F-06).
 * Caches are ON (the production defaults since 1 Jan 2027, AUTH_CONTEXT included since L2): a status-only change is a new
 * AUTH_CONTEXT key (readVector's userState), so a warm entry can never answer for the changed account.
 */
const RUN = integrationTestDatabaseReady();
const describeIfReady = RUN ? describe : describe.skip;
jest.setTimeout(300_000);

type Shape = 'bump not due' | 'bump due' | 'background';
type Kind = 'bearer' | 'cookie';
const SHAPES: Shape[] = ['bump not due', 'bump due', 'background'];
const KINDS: Kind[] = ['bearer', 'cookie'];

describeIfReady('layer 1: a revoked permission, a revoked session and a suspended user fail on the very next request', () => {
  let app: INestApplication;
  let adminDataSource: DataSource;
  let factory: TestIdentityFactory;
  let authContextCache: AuthContextCacheService;
  let authCacheRedis: AuthCacheRedisClientProvider;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    authContextCache = moduleRef.get(AuthContextCacheService);
    authCacheRedis = moduleRef.get(AuthCacheRedisClientProvider);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
  });

  afterAll(async () => {
    await app?.close();
    await adminDataSource?.destroy();
  });

  const sql = <T = Record<string, unknown>>(text: string, params: unknown[] = []) => adminDataSource.query(text, params) as Promise<T[]>;

  /** A Manager (production permissions) signed in with one fresh credential of `kind`; returns how to call as them. */
  async function signedIn(kind: Kind, label: string) {
    const org = await factory.createOrganisation(`l1-${label}`);
    const manager: TestIdentity = await factory.createInternalManager(org, { permissions: 'production' });
    let authorise: (req: request.Test) => request.Test;
    let sid: string;
    if (kind === 'bearer') {
      const token = await factory.login(manager, { applicationTarget: 'manager_web' });
      const payload = JSON.parse(Buffer.from(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      sid = payload.sid as string;
      authorise = (req) => req.set('Authorization', `Bearer ${token}`);
    } else {
      const res = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
      expect(res.status).toBe(200);
      const setCookie = (res.headers['set-cookie'] as unknown as string[]).find((c) => /^(__Host-)?crewflow_session=/.test(c))!;
      const cookie = setCookie.split(';')[0]!;
      const [row] = await sql<{ id: string }>(
        `SELECT id FROM core.user_session WHERE user_id = $1 AND web_session_token_hash IS NOT NULL AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        [manager.userId],
      );
      sid = row!.id;
      authorise = (req) => req.set('Cookie', [cookie]);
    }
    return { manager, sid, authorise };
  }

  /** Puts the session in `shape` and returns the GET for the very next request. */
  async function prepare(shape: Shape, sid: string) {
    if (shape !== 'bump not due') {
      await sql(`UPDATE core.user_session SET last_seen_at = now() - interval '10 minutes' WHERE id = $1`, [sid]);
    }
    return (path: string, authorise: (req: request.Test) => request.Test) => {
      const req = authorise(request(app.getHttpServer()).get(path));
      return shape === 'background' ? req.set('x-crewflow-background', '1') : req;
    };
  }

  const lastSeen = async (sid: string) => (await sql<{ t: Date }>(`SELECT last_seen_at AS t FROM core.user_session WHERE id = $1`, [sid]))[0]!.t.getTime();

  describe.each(KINDS)('%s', (kind) => {
    describe.each(SHAPES)('%s', (shape) => {
      it('control: the credential keeps working, and the bump happens exactly when due and not background', async () => {
        const { sid, authorise } = await signedIn(kind, 'control');
        const get = await prepare(shape, sid);
        const before = await lastSeen(sid);
        expect((await get('/rest/v1/venues', authorise)).status).toBe(200);
        expect((await get('/rest/v1/venues', authorise)).status).toBe(200);
        const after = await lastSeen(sid);
        if (shape === 'bump due') expect(after).toBeGreaterThan(before);
        else expect(after).toBe(before);
      });

      it('a revoked permission: 200, then the revoke, then 403 on the very next request', async () => {
        const { manager, sid, authorise } = await signedIn(kind, 'perm');
        const get = await prepare(shape, sid);
        expect((await get('/rest/v1/venues', authorise)).status).toBe(200);
        await sql(
          `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect)
           SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = 'venue.view'`,
          [manager.userId, manager.organisationId],
        );
        expect((await get('/rest/v1/venues', authorise)).status).toBe(403);
      });

      it('a revoked session (the core.user_session row; the refresh family still live): 401 on the very next request', async () => {
        const { sid, authorise } = await signedIn(kind, 'sess');
        const get = await prepare(shape, sid);
        expect((await get('/rest/v1/venues', authorise)).status).toBe(200);
        await sql(
          `UPDATE core.user_session SET revoked_at = now(), revoked_reason = 'test_layer1_revoke', security_version = security_version + 1 WHERE id = $1 AND revoked_at IS NULL`,
          [sid],
        );
        expect((await get('/rest/v1/venues', authorise)).status).toBe(401);
      });

      it('a revoked refresh family (logout everywhere; the session row untouched): 401 on the very next request', async () => {
        const { sid, authorise } = await signedIn(kind, 'family');
        const get = await prepare(shape, sid);
        expect((await get('/rest/v1/venues', authorise)).status).toBe(200);
        await sql(`UPDATE core.refresh_token SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`, [sid]);
        expect((await get('/rest/v1/venues', authorise)).status).toBe(401);
      });

      it('an idle-expired session: 401 on the very next request', async () => {
        const { sid, authorise } = await signedIn(kind, 'idle');
        const get = await prepare(shape, sid);
        expect((await get('/rest/v1/venues', authorise)).status).toBe(200);
        await sql(`UPDATE core.user_session SET idle_expires_at = now() - interval '1 second' WHERE id = $1`, [sid]);
        expect((await get('/rest/v1/venues', authorise)).status).toBe(401);
      });

      it('a suspended user (status only; sessions untouched): 401 on the very next request', async () => {
        const { manager, sid, authorise } = await signedIn(kind, 'susp');
        const get = await prepare(shape, sid);
        expect((await get('/rest/v1/venues', authorise)).status).toBe(200);
        await sql(`UPDATE core."user" SET status = 'suspended' WHERE id = $1`, [manager.userId]);
        expect((await get('/rest/v1/venues', authorise)).status).toBe(401);
      });
    });
  });
  // L2 abuse case (owner Q2, review of #643): the suspension commits, its AUTH_CONTEXT delete FAILS (the writer answers 503
  // AUTH_CONTEXT_CACHE_NOT_CLEARED and reports it; the warm entry stays in Redis), and the very next request is still 401.
  describe.each(KINDS)('%s: a suspension whose AUTH_CONTEXT delete FAILED', (kind) => {
    afterEach(() => {
      jest.restoreAllMocks();
      setAuthContextCacheReportSinkForTests(null);
      resetCacheDeleteBreakerForTests();
    });

    it('the writer answers 503 and reports it, the warm entry is still in Redis, and the very next request is 401', async () => {
      expect(authContextCache.isEnabled()).toBe(true);
      const reports: SecurityAuditEvent[] = [];
      setAuthContextCacheReportSinkForTests({ mode: 'stdout', emit: async (event) => (reports.push(event), true) });
      const { manager, sid, authorise } = await signedIn(kind, 'suspfail');
      const get = await prepare('bump not due', sid);
      expect((await get('/rest/v1/venues', authorise)).status).toBe(200);
      expect((await get('/rest/v1/venues', authorise)).status).toBe(200); // served from the warm AUTH_CONTEXT entry
      const warm = await scanKeys(authCacheRedis.client, `crewflow:*:authctx:${manager.organisationId}:*`);
      expect(warm.length).toBeGreaterThan(0);

      // The writer's steps: the suspension commits (status + security version), then its AUTH_CONTEXT delete, which fails.
      await sql(`UPDATE core."user" SET status = 'suspended', security_version = security_version + 1 WHERE id = $1`, [manager.userId]);
      const registered = currentAuthContextCacheInvalidatorForTests();
      expect(registered).not.toBeNull();
      jest.spyOn(registered!, 'invalidate').mockResolvedValue({ ok: false, deleted: 0 });
      const error = await clearAuthContextCacheAfterWrite([{ kind: 'user', userId: manager.userId }], 'account_suspended').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AuthContextCacheNotClearedException);
      expect((error as AuthContextCacheNotClearedException).getStatus()).toBe(503);
      expect(reports.map((a) => [a.type, a.severity])).toEqual([[AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE, 'critical']]);
      for (const key of warm) expect(await authCacheRedis.client.exists(key)).toBe(1); // nothing was deleted

      // The mocked failure trips no breaker, so this proves the key alone denies: the committed status is in the key.
      expect((await get('/rest/v1/venues', authorise)).status).toBe(401);
    });
  });
});
