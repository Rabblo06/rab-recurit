import './helpers/notification-unread-cache-env';
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../app.module';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { NotificationService } from '../../modules/notification/services/notification.service';
import { NotificationUnreadCacheService } from '../../modules/notification/services/notification-unread-cache.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Step 9 (PR 9a): `core.notification_inbox_revision`, the conditional GET on the notification endpoints and the Redis
 * unread-badge cache, on the real AppModule, PostgreSQL (FORCE RLS, runtime login) and Redis.
 *
 *   - the revision moves in the SAME transaction as the notification write (insert, mark read), once per transaction,
 *     never for a rolled-back savepoint or transaction, and two notifiers in opposite order never deadlock;
 *   - the table: zero rows with no tenant context, another organisation reads nothing and cannot write;
 *   - ETag → 304 only for the same verified identity and an unchanged inbox; another user's tag, a revoked session, or a
 *     changed inbox never gets a 304;
 *   - the cache never decides access and never serves an older revision; Redis down = the PostgreSQL count.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const pgCode = (e: unknown) => (e as { driverError?: { code?: string }; code?: string })?.driverError?.code ?? (e as { code?: string })?.code;

describeIfDb('notification inbox revision, conditional GET and unread cache (integration)', () => {
  jest.setTimeout(240_000);
  let app: INestApplication;
  let moduleRef: TestingModule;
  let runtime: DataSource;
  let adminDataSource: DataSource;
  let factory: TestIdentityFactory;
  let tenant: TenantContextService;
  let redis: AuthCacheRedisClientProvider;
  let cache: NotificationUnreadCacheService;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    runtime = moduleRef.get(DataSource);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    tenant = moduleRef.get(TenantContextService);
    redis = moduleRef.get(AuthCacheRedisClientProvider);
    cache = moduleRef.get(NotificationUnreadCacheService);
    factory = new TestIdentityFactory({
      app,
      dataSource: runtime,
      adminDataSource,
      tenantContext: tenant,
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
  });

  afterAll(async () => {
    await app?.close();
    await adminDataSource?.destroy();
  });

  afterEach(() => jest.restoreAllMocks());

  const ctxOf = (who: Pick<TestIdentity, 'organisationId' | 'workspaceId' | 'userId'>): AuthContext => ({
    organisationId: who.organisationId,
    workspaceId: who.workspaceId,
    userId: who.userId,
    role: '',
  });
  const asTenant = <T>(who: Pick<TestIdentity, 'organisationId' | 'workspaceId' | 'userId'>, fn: (m: EntityManager) => Promise<T>) =>
    tenant.runInTenantContext(ctxOf(who), fn);
  const insertNotification = (m: EntityManager, recipient: Pick<TestIdentity, 'organisationId' | 'userId'>, title = 'Step 9 test') =>
    m.query(`INSERT INTO core.notification (organisation_id, user_id, type, title, message) VALUES ($1, $2, 'offer_sent', $3, 'm')`, [
      recipient.organisationId,
      recipient.userId,
      title,
    ]);
  const revisionOf = async (who: Pick<TestIdentity, 'organisationId' | 'userId'>): Promise<number> => {
    const rows = await adminDataSource.query(
      `SELECT revision::int AS revision FROM core.notification_inbox_revision WHERE organisation_id = $1 AND user_id = $2`,
      [who.organisationId, who.userId],
    );
    return rows[0]?.revision ?? 0;
  };
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function orgWithStaff(label: string, staffCount = 2) {
    const org = await factory.createOrganisation(label);
    const manager = await factory.createInternalManager(org, { permissions: 'production' });
    const staff: TestIdentity[] = [];
    for (let i = 0; i < staffCount; i++) staff.push(await factory.createStaff(org, { owner: manager, label: `${label}-staff-${i}` }));
    return { org, manager, staff };
  }

  describe('revision bump (same transaction)', () => {
    it('moves once per committed transaction that inserts or marks read, never for a rollback or a rolled-back savepoint', async () => {
      const { manager, staff } = await orgWithStaff('s9-rev');
      const [a] = staff as [TestIdentity];
      expect(await revisionOf(a)).toBe(0);

      // Through the real notify() path, inside the caller's transaction.
      await asTenant(manager, (m) =>
        moduleRef.get(NotificationService).notify(m, { organisationId: a.organisationId, userId: a.userId, type: 'offer_sent', title: 't', message: 'm' }),
      );
      expect(await revisionOf(a)).toBe(1);

      // Three inserts in ONE transaction: one bump.
      await asTenant(manager, async (m) => {
        await insertNotification(m, a);
        await insertNotification(m, a);
        await insertNotification(m, a);
      });
      expect(await revisionOf(a)).toBe(2);

      // A rolled-back transaction: no bump, and no notification either.
      await expect(
        asTenant(manager, async (m) => {
          await insertNotification(m, a, 'rolled back');
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect(await revisionOf(a)).toBe(2);

      // A rolled-back savepoint inside a committed transaction: no bump from it.
      await asTenant(manager, async (m) => {
        await m.query('SAVEPOINT s9');
        await insertNotification(m, a, 'savepoint');
        await m.query('ROLLBACK TO SAVEPOINT s9');
      });
      expect(await revisionOf(a)).toBe(2);
      expect((await adminDataSource.query(`SELECT count(*)::int AS n FROM core.notification WHERE user_id = $1 AND title IN ('rolled back', 'savepoint')`, [a.userId]))[0].n).toBe(0);

      // Mark one read, then mark all read (each a bump); mark-all with nothing unread changes nothing.
      const svc = moduleRef.get(NotificationService);
      const [one] = await adminDataSource.query(`SELECT id FROM core.notification WHERE user_id = $1 ORDER BY created_at LIMIT 1`, [a.userId]);
      await svc.markRead(ctxOf(a), one.id);
      expect(await revisionOf(a)).toBe(3);
      await svc.markAllRead(ctxOf(a));
      expect(await revisionOf(a)).toBe(4);
      await svc.markAllRead(ctxOf(a));
      expect(await revisionOf(a)).toBe(4);
    });

    it('two transactions notifying the same two people in opposite order both commit (no deadlock)', async () => {
      const { manager, staff } = await orgWithStaff('s9-lock');
      const [a, b] = staff as [TestIdentity, TestIdentity];
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      const firstInserted = new Promise<void>((r) => (releaseFirst = r));
      const secondInserted = new Promise<void>((r) => (releaseSecond = r));
      const t1 = asTenant(manager, async (m) => {
        await insertNotification(m, a);
        releaseFirst();
        await secondInserted;
        await insertNotification(m, b);
      });
      const t2 = asTenant(manager, async (m) => {
        await firstInserted;
        await insertNotification(m, b);
        releaseSecond();
        await insertNotification(m, a);
      });
      const results = await Promise.allSettled([t1, t2]);
      expect(results.map((r) => (r.status === 'rejected' ? pgCode(r.reason) ?? String(r.reason) : 'ok'))).toEqual(['ok', 'ok']);
      expect(await revisionOf(a)).toBe(2);
      expect(await revisionOf(b)).toBe(2);
    });

    it('a recipient deleted later in the same transaction never fails the COMMIT; the other recipients still bump', async () => {
      const { manager, staff } = await orgWithStaff('s9-del', 3);
      const [a, b, c] = staff as [TestIdentity, TestIdentity, TestIdentity];
      await asTenant(manager, async (m) => {
        await insertNotification(m, a);
        await insertNotification(m, b);
        await insertNotification(m, c);
        // Same shape as the worker's deletion-safety test: the user goes, and its notification with it (ON DELETE CASCADE).
        await m.query(`DELETE FROM core."user" WHERE id = $1`, [b.userId]);
      });
      expect(await revisionOf(a)).toBe(1);
      expect(await revisionOf(b)).toBe(0);
      expect(await revisionOf(c)).toBe(1);
      expect((await adminDataSource.query(`SELECT count(*)::int AS n FROM core."user" WHERE id = $1`, [b.userId]))[0].n).toBe(0);
      expect((await adminDataSource.query(`SELECT count(*)::int AS n FROM core.notification WHERE user_id = ANY($1)`, [[a.userId, c.userId]]))[0].n).toBe(2);

      // Only the recipient is deleted: still one commit, still no error.
      await asTenant(manager, async (m) => {
        await insertNotification(m, c);
        await m.query(`DELETE FROM core."user" WHERE id = $1`, [c.userId]);
      });
      expect(await revisionOf(c)).toBe(0);
      expect(await revisionOf(a)).toBe(1);
    });

    it('abuse: only a foreign-key violation is skipped; a forged pair for another organisation still fails the COMMIT (RLS)', async () => {
      const { manager, staff } = await orgWithStaff('s9-forge-a', 1);
      const other = await orgWithStaff('s9-forge-b', 1);
      const [a] = staff as [TestIdentity];
      const [victim] = other.staff as [TestIdentity];
      const outcome = await asTenant(manager, async (m) => {
        await m.query(`SELECT set_config('crewflow.notification_inbox_pending', $1, true)`, [`${victim.organisationId}:${victim.userId}`]);
        await insertNotification(m, a);
      }).then(
        () => 'committed',
        (e: unknown) => pgCode(e) ?? String(e),
      );
      expect(outcome).toBe('42501');
      expect(await revisionOf(victim)).toBe(0);
      expect(await revisionOf(a)).toBe(0);
    });
  });

  describe('table security (layers 3-5)', () => {
    it('zero rows with no tenant context bound; another organisation reads nothing and cannot write', async () => {
      const one = await orgWithStaff('s9-rls-a', 1);
      const other = await orgWithStaff('s9-rls-b', 1);
      const [a] = one.staff as [TestIdentity];
      await asTenant(one.manager, (m) => insertNotification(m, a));
      expect(await revisionOf(a)).toBe(1);

      // Runtime login, no tenant context bound: zero rows (FORCE RLS), never all rows.
      expect(await runtime.query(`SELECT count(*)::int AS n FROM core.notification_inbox_revision`)).toEqual([{ n: 0 }]);
      // Another organisation's context: A's row is invisible and cannot be written.
      expect(await asTenant(other.manager, (m) => m.query(`SELECT * FROM core.notification_inbox_revision WHERE user_id = $1`, [a.userId]))).toEqual([]);
      const forged = await asTenant(other.manager, (m) =>
        m.query(`INSERT INTO core.notification_inbox_revision (organisation_id, user_id) VALUES ($1, $2)`, [a.organisationId, a.userId]),
      ).catch((e) => e);
      expect(pgCode(forged)).toBe('42501');
      expect(
        await asTenant(other.manager, (m) => m.query(`UPDATE core.notification_inbox_revision SET revision = 99 WHERE user_id = $1 RETURNING revision`, [a.userId])),
      ).toEqual([[], 0]);
      expect(await revisionOf(a)).toBe(1);
    });
  });

  describe('conditional GET', () => {
    it('unread-count and list: same identity + unchanged inbox → 304 (no body); a change → 200 with a new tag', async () => {
      const { manager, staff } = await orgWithStaff('s9-etag', 1);
      const [a] = staff as [TestIdentity];
      const { accessToken } = await factory.loginTokens(a);
      await asTenant(manager, (m) => insertNotification(m, a));

      for (const path of ['/rest/v1/notifications/unread-count', '/rest/v1/notifications']) {
        const first = await http().get(path).set(bearer(accessToken));
        expect(first.status).toBe(200);
        expect(first.headers.etag).toMatch(/^"[A-Za-z0-9_-]{32}"$/);
        // Owner H24: every API response is no-store (was `private, no-cache`); the tag and the 304 still work below.
        expect(first.headers['cache-control']).toBe('no-store');
        expect(first.headers.vary).toMatch(/Authorization/);
        expect(first.headers.vary).toMatch(/Cookie/);

        const again = await http().get(path).set(bearer(accessToken)).set('If-None-Match', first.headers.etag!);
        expect(again.status).toBe(304);
        expect(again.text ?? '').toBe('');
        expect(again.headers.etag).toBe(first.headers.etag);
        // A weak-prefixed copy of the same tag also revalidates (RFC 9110 weak comparison); so does `*` (no body either way).
        expect((await http().get(path).set(bearer(accessToken)).set('If-None-Match', `W/${first.headers.etag}`)).status).toBe(304);
        expect((await http().get(path).set(bearer(accessToken)).set('If-None-Match', '*')).status).toBe(304);
        // An unrelated tag does not.
        expect((await http().get(path).set(bearer(accessToken)).set('If-None-Match', '"not-this-one"')).status).toBe(200);
      }

      const before = await http().get('/rest/v1/notifications/unread-count').set(bearer(accessToken));
      await asTenant(manager, (m) => insertNotification(m, a, 'new one'));
      const after = await http().get('/rest/v1/notifications/unread-count').set(bearer(accessToken)).set('If-None-Match', before.headers.etag!);
      expect(after.status).toBe(200);
      expect(after.body.count).toBe(before.body.count + 1);
      expect(after.headers.etag).not.toBe(before.headers.etag);

      const listBefore = await http().get('/rest/v1/notifications').set(bearer(accessToken));
      await http().post('/rest/v1/notifications/read-all').set(bearer(accessToken)).expect(204);
      const listAfter = await http().get('/rest/v1/notifications').set(bearer(accessToken)).set('If-None-Match', listBefore.headers.etag!);
      expect(listAfter.status).toBe(200);
      expect((listAfter.body as Array<{ readAt: string | null }>).every((n) => n.readAt !== null)).toBe(true);
    });

    it("abuse: another user's tag never gets a 304, in the same organisation or another one", async () => {
      const { manager, staff } = await orgWithStaff('s9-etag-x', 2);
      const other = await orgWithStaff('s9-etag-y', 1);
      const [a, b] = staff as [TestIdentity, TestIdentity];
      const [c] = other.staff as [TestIdentity];
      const tokenA = (await factory.loginTokens(a)).accessToken;
      const tokenB = (await factory.loginTokens(b)).accessToken;
      const tokenC = (await factory.loginTokens(c)).accessToken;
      await asTenant(manager, async (m) => {
        await insertNotification(m, a, 'for A only');
        await insertNotification(m, a, 'for A only');
      });

      for (const path of ['/rest/v1/notifications/unread-count', '/rest/v1/notifications']) {
        const aTag = (await http().get(path).set(bearer(tokenA))).headers.etag!;
        for (const [token, who] of [[tokenB, b], [tokenC, c]] as const) {
          const res = await http().get(path).set(bearer(token)).set('If-None-Match', aTag);
          expect({ path, user: who.userId, status: res.status }).toEqual({ path, user: who.userId, status: 200 });
          expect(res.headers.etag).not.toBe(aTag);
          // Their own inbox, never A's.
          if (path.endsWith('unread-count')) expect(res.body).toEqual({ count: 0 });
          else expect(res.body).toEqual([]);
        }
      }
    });

    it('abuse: a revoked session gets 401, never 304, even with its own last tag', async () => {
      const { manager, staff } = await orgWithStaff('s9-etag-revoked', 1);
      const [a] = staff as [TestIdentity];
      const tokens = await factory.loginTokens(a);
      await asTenant(manager, (m) => insertNotification(m, a));
      const tags: Record<string, string> = {};
      for (const path of ['/rest/v1/notifications/unread-count', '/rest/v1/notifications']) {
        tags[path] = (await http().get(path).set(bearer(tokens.accessToken))).headers.etag!;
      }
      await http().post('/rest/v1/auth/logout').set(bearer(tokens.accessToken)).send({ refreshToken: tokens.refreshToken }).expect(204);
      for (const path of Object.keys(tags)) {
        const res = await http().get(path).set(bearer(tokens.accessToken)).set('If-None-Match', tags[path]!);
        expect({ path, status: res.status }).toEqual({ path, status: 401 });
        // The 401 error body may carry Express's own weak tag of that error JSON, never the inbox tag.
        expect(res.headers.etag).not.toBe(tags[path]);
        expect(res.headers['cache-control']).toBe('no-store');
      }
    });
  });

  describe('unread cache', () => {
    it('serves the current revision from Redis, never an older one; a late fill is refused; Redis down reads PostgreSQL', async () => {
      const { manager, staff } = await orgWithStaff('s9-cache', 1);
      const [a] = staff as [TestIdentity];
      const { accessToken } = await factory.loginTokens(a);
      await asTenant(manager, (m) => insertNotification(m, a));
      const scope = { organisationId: a.organisationId, workspaceId: a.workspaceId, userId: a.userId };
      expect(cache.isEnabled()).toBe(true);

      // Miss → PostgreSQL → fill under the revision read with the count.
      const first = await http().get('/rest/v1/notifications/unread-count').set(bearer(accessToken));
      expect(first.body).toEqual({ count: 1 });
      const rev1 = String(await revisionOf(a));
      expect(await redis.client.get(cache.countKey(scope, rev1))).toBe('1');
      expect(cache.countKey(scope, rev1)).toBe(
        `crewflow:${process.env.NODE_ENV}:notifunread:${a.organisationId}:${a.workspaceId ?? 'none'}:${a.userId}:r${rev1}`,
      );

      // Hit: the endpoint answers from the key of the CURRENT revision (a sentinel proves it read Redis).
      await redis.client.set(cache.countKey(scope, rev1), '7', 'EX', 60);
      expect((await http().get('/rest/v1/notifications/unread-count').set(bearer(accessToken))).body).toEqual({ count: 7 });

      // A new notification moves the revision: the old key (sentinel) is unreachable, the count is PostgreSQL's.
      await asTenant(manager, (m) => insertNotification(m, a));
      expect((await http().get('/rest/v1/notifications/unread-count').set(bearer(accessToken))).body).toEqual({ count: 2 });
      const rev2 = String(await revisionOf(a));
      expect(Number(rev2)).toBeGreaterThan(Number(rev1));

      // A late fill from the older revision is refused (high-water mark), and does not touch the current key.
      expect(await cache.fill(scope, rev1, 42)).toBe(false);
      expect(await redis.client.get(cache.countKey(scope, rev2))).toBe('2');

      // Redis failing: the count still comes from PostgreSQL, no error.
      await redis.client.del(cache.countKey(scope, rev2));
      jest.spyOn(redis.client, 'get').mockRejectedValue(new Error('redis down'));
      jest.spyOn(redis.client, 'eval').mockRejectedValue(new Error('redis down'));
      const down = await http().get('/rest/v1/notifications/unread-count').set(bearer(accessToken));
      expect(down.status).toBe(200);
      expect(down.body).toEqual({ count: 2 });
    });

    it('never answers for another identity: each user has their own key, and the key carries no request value', async () => {
      const { manager, staff } = await orgWithStaff('s9-cache-x', 2);
      const [a, b] = staff as [TestIdentity, TestIdentity];
      const tokenB = (await factory.loginTokens(b)).accessToken;
      await asTenant(manager, (m) => insertNotification(m, a));
      const scopeA = { organisationId: a.organisationId, workspaceId: a.workspaceId, userId: a.userId };
      // Poison A's current key; B's badge is B's own count from B's own key.
      await redis.client.set(cache.countKey(scopeA, String(await revisionOf(a))), '9', 'EX', 60);
      expect((await http().get('/rest/v1/notifications/unread-count').set(bearer(tokenB))).body).toEqual({ count: 0 });
    });
  });
});
