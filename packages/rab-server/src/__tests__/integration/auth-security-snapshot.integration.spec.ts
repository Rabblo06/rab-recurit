import 'reflect-metadata';
import { PermissionFlag } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { SchemaResolverService } from '../../engine/core-modules/tenant/schema-resolver.service';
import { PG_PINNED_SEARCH_PATH } from '../../database/postgres/create-pg-pool';
import { RUNTIME_SEARCH_PATH_READ_SQL } from '../../database/postgres/runtime-search-path';
import { Organisation } from '../../modules/identity/entities';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * P1C (FULL-ARCHITECTURE-UPGRADE-PLAN.md — P1 program): `AuthSecuritySnapshotService` — the ONE
 * consolidated, request-local PostgreSQL security snapshot that replaced seven separate
 * `runInTenantContext` transactions (session validity, roles, platform-admin, active-account,
 * must-reset-password, maintenance-mode) plus `PermissionGuard`'s own per-route transaction.
 *
 * This suite proves the required security matrix (P1C §25) for everything NEW or NEWLY SHARED
 * by that consolidation — role/permission/platform-admin/workspace revocation taking effect on
 * the VERY NEXT request (never the current one, never retroactively) — plus the authorization
 * linearization point's own concurrency semantics (§26). Session/account-status/RLS-no-context
 * cases are already covered exhaustively by `user-session-correctness`, `session-auth-
 * correctness`, `auth-abuse-cases` and `application-access` (all re-run, unaffected, see the P1C
 * final report) — not duplicated here.
 *
 * Every test gets its OWN fresh organisation: `TestIdentityFactory.provisionRole` enforces one
 * canonical, fixed permission set per (organisation, role key) — reusing one organisation across
 * tests that each need a DIFFERENTLY-permissioned "manager" role throws by design (a real, useful
 * guard against two identities silently drifting apart), so sharing is wrong here, not a bug to
 * route around.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

describeIfDb('AuthSecuritySnapshotService — consolidated security snapshot correctness (P1C)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;

  const http = () => request(app.getHttpServer());
  const staffView = (token: string) => http().get('/rest/v1/staff').set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  /** Every write below targets a FORCE RLS table from the owner connection — bind the row's own
   * expected (organisation, user) identity first, in the same transaction, honestly satisfying
   * the policy rather than bypassing it (the same established technique `UserSessionBackfillService`
   * and every P1B/P1B.1 test helper already uses for exactly this reason). */
  async function withOrgUser<T>(organisationId: string, userId: string, fn: (manager: EntityManager) => Promise<T>): Promise<T> {
    return adminDataSource.transaction(async (manager) => {
      await manager.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.user_id', $2, true)`, [organisationId, userId]);
      return fn(manager);
    });
  }

  function decodeSid(token: string): string {
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return payload.sid as string;
  }

  // ======================================================================================= H144 (b), review I-1
  describe('H144 (b): the membership bind pins search_path for its transaction, on a session opened WITHOUT the startup pin', () => {
    it('resolveMembershipAndBindCoreIdentity: inside, search_path is pg_catalog,pg_temp; after COMMIT the session value is back', async () => {
      const org = await factory.createOrganisation('h144-membership-pin');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'h144-membership-pin' });
      const sid = decodeSid(await factory.login(manager));
      // A pool that opens WITHOUT `-c search_path=...` (a pooler that dropped the startup option), same login as the app.
      const unpinned = new DataSource({ type: 'postgres', url: process.env.TEST_DATABASE_URL, entities: [], synchronize: false, logging: false, extra: { max: 1 } });
      await unpinned.initialize();
      try {
        const service = new TenantContextService(unpinned, {} as SchemaResolverService); // the membership bind reads no registry
        const pathOf = async (q: { query: (sql: string) => Promise<unknown> }) =>
          String(((await q.query(RUNTIME_SEARCH_PATH_READ_SQL)) as Array<{ search_path: string }>)[0]!.search_path).replace(/\s/g, '');
        const outside = await pathOf(unpinned);
        expect(outside).not.toBe(PG_PINNED_SEARCH_PATH);
        const inside = await unpinned.transaction(async (m) => {
          const bound = await service.resolveMembershipAndBindCoreIdentity(m, sid, { userId: manager.userId, organisationId: org.id });
          return { bound, path: await pathOf(m) };
        });
        expect(inside.bound).toMatchObject({ userId: manager.userId, organisationId: org.id });
        expect(inside.path).toBe(PG_PINNED_SEARCH_PATH);
        expect(await pathOf(unpinned)).toBe(outside); // transaction-local: the session value is back after COMMIT
        // No membership row: nothing is bound (the caller answers 401), so no item runs and the session path is unchanged.
        const none = await unpinned.transaction(async (m) => ({
          bound: await service.resolveMembershipAndBindCoreIdentity(m, sid, { userId: manager.userId, organisationId: '00000000-0000-4000-8000-0000000000ff' }),
          path: await pathOf(m),
        }));
        expect(none).toEqual({ bound: null, path: outside });
      } finally {
        await unpinned.destroy();
      }
    });
  });

  // ================================================================================================ ROLES
  describe('roles', () => {
    it('a role removed from the user denies the VERY NEXT request — never the current token\'s remaining lifetime', async () => {
      const org = await factory.createOrganisation('p1c-role-removed');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'role-removed' });
      const token = await factory.login(manager);
      await staffView(token).expect(200);

      const [{ id: roleId }] = await withOrgUser(org.id, manager.userId, (m) =>
        m.query<Array<{ id: string }>>(`SELECT role_id AS id FROM core.user_role WHERE user_id = $1 LIMIT 1`, [manager.userId]),
      );
      await withOrgUser(org.id, manager.userId, (m) => m.query(`DELETE FROM core.user_role WHERE user_id = $1 AND role_id = $2`, [manager.userId, roleId]));

      // Same still-valid, unexpired access token — the ONLY thing that changed is server-side state.
      await staffView(token).expect(403);
    });
  });

  // ================================================================================================ PERMISSIONS
  describe('permissions', () => {
    it('a permission removed from the role denies the very next request', async () => {
      const org = await factory.createOrganisation('p1c-perm-removed');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'perm-removed' });
      const token = await factory.login(manager);
      await staffView(token).expect(200);

      // Mirrors RoleService.setPermissions() — the ONE real write path for core.role_permission —
      // which always bumps role.permission_version in the same call (by explicit, enforced design).
      // Now that the P1E AuthContext cache is on by default, a bare DELETE with no version bump is
      // not a path any real code takes and would not invalidate a cached snapshot.
      await withOrgUser(org.id, manager.userId, async (m) => {
        const [{ role_id: roleId }] = await m.query<Array<{ role_id: string }>>(
          `SELECT ur.role_id FROM core.user_role ur WHERE ur.user_id = $1`,
          [manager.userId],
        );
        await m.query(
          `DELETE FROM core.role_permission rp USING core.permission p WHERE rp.role_id = $1 AND rp.permission_id = p.id AND p.key = $2`,
          [roleId, PermissionFlag.STAFF_VIEW],
        );
        await m.query(`UPDATE core.role SET permission_version = permission_version + 1 WHERE id = $1`, [roleId]);
      });

      await staffView(token).expect(403);
    });

    it('a per-user GRANT override is honoured even without the underlying role permission', async () => {
      // NOTE: no production service creates/deletes core.user_permission_override today (confirmed
      // by repository search — the entity is read-only in real code, cleaned up on user deletion,
      // never written by any admin action). This raw insert is the ONLY way to exercise this read
      // path at all. Bumping user.security_version here models what a real future write-service
      // MUST do to invalidate the cache correctly — flagging this as an explicit assumption about
      // not-yet-built functionality, not a verified production behaviour.
      const org = await factory.createOrganisation('p1c-override-grant');
      const manager = await factory.createInternalManager(org, { permissions: [], label: 'override-grant' });
      const token = await factory.login(manager);
      await staffView(token).expect(403);

      const [{ id: permissionId }] = await adminDataSource.query<Array<{ id: string }>>(
        `SELECT id FROM core.permission WHERE key = $1`,
        [PermissionFlag.STAFF_VIEW],
      );
      await withOrgUser(org.id, manager.userId, async (m) => {
        await m.query(
          `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) VALUES ($1, $2, $3, 'grant')`,
          [manager.userId, permissionId, org.id],
        );
        await m.query(`UPDATE core."user" SET security_version = security_version + 1 WHERE id = $1`, [manager.userId]);
      });

      await staffView(token).expect(200);
    });

    it('a per-user REVOKE override denies even though the role itself still grants it — and takes effect on the next request', async () => {
      // Same NOTE as the GRANT-override test above — no production write path exists yet.
      const org = await factory.createOrganisation('p1c-override-revoke');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'override-revoke' });
      const token = await factory.login(manager);
      await staffView(token).expect(200);

      const [{ id: permissionId }] = await adminDataSource.query<Array<{ id: string }>>(
        `SELECT id FROM core.permission WHERE key = $1`,
        [PermissionFlag.STAFF_VIEW],
      );
      await withOrgUser(org.id, manager.userId, async (m) => {
        await m.query(
          `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) VALUES ($1, $2, $3, 'revoke')`,
          [manager.userId, permissionId, org.id],
        );
        await m.query(`UPDATE core."user" SET security_version = security_version + 1 WHERE id = $1`, [manager.userId]);
      });

      await staffView(token).expect(403);
    });

    it('a required permission entirely absent (no role, no override) is denied, never defaulted to allow', async () => {
      const org = await factory.createOrganisation('p1c-no-perm');
      const manager = await factory.createInternalManager(org, { permissions: [], label: 'no-perm' });
      const token = await factory.login(manager);
      await staffView(token).expect(403);
    });
  });

  // ================================================================================================ PLATFORM ADMIN
  describe('platform admin', () => {
    it('platform-admin status is resolved fresh every request, never from a stale JWT claim — revoking it removes the bypass on the next request', async () => {
      const org = await factory.createOrganisation('p1c-platform-admin');
      const manager = await factory.createInternalManager(org, { permissions: [], label: 'platform-admin-revoke' });
      await factory.grantPlatformAdmin(manager.userId);
      const token = await factory.login(manager);

      // Platform-admin bypasses the ordinary permission check entirely (applicationAllowed's own
      // platformAdmin=true short-circuit covers application access; here we confirm maintenance
      // mode specifically, since that is the ONE path that still asks `isPlatformAdmin` fresh on
      // every request even post-P1C — see maintenance-mode.guard.ts's own P1C comment for why).
      await withOrgUser(org.id, manager.userId, (m) =>
        m.query(
          `INSERT INTO core.platform_config (organisation_id, maintenance_mode_enabled) VALUES ($1, true)
           ON CONFLICT (organisation_id) DO UPDATE SET maintenance_mode_enabled = true`,
          [org.id],
        ),
      );
      const res1 = await staffView(token);
      expect(res1.status).toBe(403); // platform admin still has no STAFF_VIEW permission, but is never blocked by maintenance mode

      await adminDataSource.query(`UPDATE core.platform_admin SET revoked_at = now() WHERE user_id = $1`, [manager.userId]);

      // Same token. Maintenance mode now applies to this user on the very next request.
      const res2 = await staffView(token);
      expect(res2.status).toBe(503);
    });
  });

  // ================================================================================================ WORKSPACE MEMBERSHIP
  describe('workspace membership', () => {
    it('membership suspended (removed) denies the workspace-authority behind it on the very next request', async () => {
      const org = await factory.createOrganisation('p1c-membership-removed');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_CREATE, PermissionFlag.STAFF_VIEW], label: 'membership-removed' });
      const token = await factory.login(manager);
      await staffView(token).expect(200);

      await withOrgUser(org.id, manager.userId, (m) =>
        m.query(`UPDATE core.workspace_membership SET status = 'suspended' WHERE user_id = $1`, [manager.userId]),
      );

      // The security snapshot resolves workspaceId fresh every request via the same live
      // `core.resolve_membership_for_session` this suite's whole design point is to never bypass.
      // With no active membership, workspaceId resolves null; the staff-list route requires a
      // bound workspace (`runInWorkspaceContext` fails closed with no workspace bound).
      const res = await staffView(token);
      expect(res.status).not.toBe(200);
      expect([401, 403, 404]).toContain(res.status);
    });
  });

  // ================================================================================================ ACCOUNT / MUST-RESET
  describe('account status', () => {
    it('suspending the account denies the very next request, same still-valid token', async () => {
      const org = await factory.createOrganisation('p1c-account-suspend');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'account-suspend' });
      const token = await factory.login(manager);
      await staffView(token).expect(200);

      // core."user" is in the NOT_FORCED_ALLOWLIST (pre-auth identity lookup) — the owner
      // connection may write it with no bound context, same as every other P1B/P1B.2 test using it.
      // Mirrors ManagerService/StaffService's real suspend path, which always bumps
      // user.security_version in the same call (confirmed in both services) — now that the P1E
      // AuthContext cache is on by default, a bare status UPDATE with no version bump is not a
      // path any real code takes.
      await adminDataSource.query(`UPDATE core."user" SET status = 'suspended', security_version = security_version + 1 WHERE id = $1`, [
        manager.userId,
      ]);

      await staffView(token).expect(401);
    });

    it('setting must-reset-password denies a non-exempt route on the very next request', async () => {
      const org = await factory.createOrganisation('p1c-must-reset');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'must-reset' });
      const token = await factory.login(manager);
      await staffView(token).expect(200);

      // Mirrors AccountLifecycleService's real must-reset-password path, which always bumps
      // user.security_version in the same call.
      await adminDataSource.query(`UPDATE core."user" SET must_reset_password = true, security_version = security_version + 1 WHERE id = $1`, [
        manager.userId,
      ]);

      await staffView(token).expect(403);
    });
  });

  // ================================================================================================ CONCURRENCY / LINEARIZATION (§26)
  describe('authorization linearization point (concurrency barrier)', () => {
    it('CASE A: a permission revoke that commits AFTER a request has already acquired its security snapshot does not retroactively affect that in-flight request; CASE B: the very next request observes it immediately', async () => {
      const org = await factory.createOrganisation('p1c-barrier-permission');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'barrier-case-a' });
      const token = await factory.login(manager);

      const [{ id: permissionId }] = await adminDataSource.query<Array<{ id: string }>>(
        `SELECT id FROM core.permission WHERE key = $1`,
        [PermissionFlag.STAFF_VIEW],
      );

      // A request's security snapshot is acquired, held open, and only released after we commit
      // the revoke "underneath" it — modelling "a revoke commits after the snapshot was already
      // acquired". Real HTTP requests complete too fast to race deterministically from outside, so
      // this proves the same guarantee directly against the REAL AuthSecuritySnapshotService query
      // shape via a server-side gate, the same technique `session-race.spec.ts` already uses for
      // its own browser-level races. Bound to the SAME identity a real request would bind, so the
      // FORCE RLS read below sees exactly what the real snapshot query would.
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      // The revoke below must start only once the snapshot EXISTS: dataSource.transaction runs its callback asynchronously
      // (pool checkout + START TRANSACTION first), so without this signal the revoke could commit before the snapshot's first
      // statement and the snapshot would — correctly — see it (a race in the test, not in the guarantee; seen on CI).
      let snapshotTaken!: () => void;
      const taken = new Promise<void>((resolve) => { snapshotTaken = resolve; });
      const snapshotPromise = dataSource.transaction('REPEATABLE READ', async (manager2) => {
        await manager2.query(
          `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.user_id', $2, true)`,
          [org.id, manager.userId],
        ); // opens the REPEATABLE READ snapshot with this transaction's first statement
        snapshotTaken();
        await gate; // hold the snapshot open while the revoke below commits in a DIFFERENT transaction
        const row = await manager2.query<Array<{ exists: boolean }>>(
          `SELECT EXISTS (
             SELECT 1 FROM core.user_role ur
             JOIN core.role_permission rp ON rp.role_id = ur.role_id
             WHERE ur.user_id = $1 AND rp.permission_id = $2
           ) AS exists`,
          [manager.userId, permissionId],
        );
        return row[0]!.exists;
      });

      // Commits in a SEPARATE, already-finished transaction while the snapshot above is still open.
      // Race with the transaction itself: if it fails before the signal (pool, DB error), surface THAT error instead of a
      // 60 s timeout (the transaction stays pending while the gate is held, so this settles only on the signal or a failure).
      await Promise.race([taken, snapshotPromise]);
      try {
        await withOrgUser(org.id, manager.userId, (m) =>
          m.query(
            `DELETE FROM core.role_permission rp USING core.user_role ur
              WHERE rp.role_id = ur.role_id AND ur.user_id = $1 AND rp.permission_id = $2`,
            [manager.userId, permissionId],
          ),
        );
      } finally {
        releaseGate(); // never leave the snapshot transaction (and its connection) open if the revoke throws
      }
      const sawPermissionWithinSnapshot = await snapshotPromise;

      // REPEATABLE READ: the already-open snapshot still sees its OWN consistent view, unaffected
      // by the revoke that committed after it started.
      expect(sawPermissionWithinSnapshot).toBe(true);

      // CASE B: a fresh request/snapshot taken AFTER the revoke has committed MUST observe it immediately.
      await staffView(token).expect(403);
    });

    it('session-revoke variant: a session revoked after being resolved live is denied on the very next request', async () => {
      const org = await factory.createOrganisation('p1c-barrier-session');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'barrier-session' });
      const token = await factory.login(manager);
      await staffView(token).expect(200);

      const sid = decodeSid(token);
      await withOrgUser(org.id, manager.userId, (m) =>
        m.query(
          `UPDATE core.user_session SET revoked_at = now(), revoked_reason = 'test_barrier', security_version = security_version + 1 WHERE id = $1 AND revoked_at IS NULL`,
          [sid],
        ),
      );
      await staffView(token).expect(401);
    });
  });

  // ================================================================================================ LAYER 1 (M2 / M4)
  // M2 (SQL-2): membership resolution, the transaction-local role reset (TO-1) and the core identity bind are ONE statement.
  // On real PostgreSQL: the bound GUCs are the membership function's values (never overwritten by its own internal
  // set/restore), the claim only filters, and on the owner login a poisoned session-level role is reset inside the
  // transaction and is back after COMMIT (transaction-local; the pool checkout RESET ROLE cleans the connection).
  describe('layer 1: the merged membership + identity bind (M2)', () => {
    const bound = (m: EntityManager) =>
      m.query(
        `SELECT current_setting('rab.organisation_id', true) AS org, current_setting('rab.workspace_id', true) AS ws, current_setting('rab.user_id', true) AS uid,
                current_setting('rab.role', true) AS role, current_setting('rab.actor_type', true) AS actor, current_setting('jit') AS jit,
                current_user::text AS cu, session_user::text AS su`,
      ) as Promise<Array<Record<string, string>>>;

    it('binds exactly the membership row (organisation, workspace, user; role and actor type empty) and returns it', async () => {
      const org = await factory.createOrganisation('l1-m2-bind');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'm2-bind' });
      const sid = decodeSid(await factory.login(manager));
      const out = await dataSource.transaction(async (m) => {
        const membership = await tenantContext.resolveMembershipAndBindCoreIdentity(m, sid, { userId: manager.userId, organisationId: org.id });
        return { membership, gucs: (await bound(m))[0]! };
      });
      expect(out.membership).toEqual({ userId: manager.userId, organisationId: org.id, workspaceId: manager.workspaceId ?? null });
      expect(out.gucs).toMatchObject({ org: org.id, ws: manager.workspaceId ?? '', uid: manager.userId, role: '', actor: '', jit: 'off' });
      expect(out.gucs.cu).toBe(out.gucs.su);
    });

    it('a claim that does not name the membership binds nothing and returns null (the guard answers 401)', async () => {
      const org = await factory.createOrganisation('l1-m2-claim');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'm2-claim' });
      const other = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'm2-claim-other' });
      const sid = decodeSid(await factory.login(manager));
      for (const claim of [
        { userId: other.userId, organisationId: org.id },
        { userId: manager.userId, organisationId: '00000000-0000-4000-8000-00000000dead' },
        { userId: manager.userId.toUpperCase(), organisationId: org.id }, // exact text, as the JavaScript comparison was
      ]) {
        const out = await dataSource.transaction(async (m) => ({
          membership: await tenantContext.resolveMembershipAndBindCoreIdentity(m, sid, claim),
          gucs: (await bound(m))[0]!,
        }));
        expect(out.membership).toBeNull();
        expect(out.gucs.uid ?? '').toBe('');
        expect(out.gucs.org ?? '').toBe('');
      }
      // An unknown session: null too.
      await expect(
        dataSource.transaction((m) => tenantContext.resolveMembershipAndBindCoreIdentity(m, '00000000-0000-4000-8000-00000000beef', { userId: manager.userId, organisationId: org.id })),
      ).resolves.toBeNull();
    });

    it('owner login, poisoned session role: reset inside the statement (transaction-local), back after COMMIT', async () => {
      const [{ login }] = (await dataSource.query(`SELECT session_user::text AS login`)) as Array<{ login: string }>;
      if (login !== 'crewflow_owner') {
        // Only the owner login can hold another role; the runtime login has nothing to poison. Covered for the binders on
        // every PG version by tenant-context-framing.integration.spec.ts (owner login). The CI step that proves TO-1 on
        // PG 16 / 17 / 18 sets TO1_REQUIRE_OWNER_LOGIN=true, so there a non-owner login fails instead of passing silently.
        if (process.env.TO1_REQUIRE_OWNER_LOGIN === 'true') throw new Error(`TO1_REQUIRE_OWNER_LOGIN: the login is ${login}, not crewflow_owner`);
        console.warn('[layer 1 M2 poison] not the owner login: the poisoned-role half is not exercised here (NOT a pass).'); // eslint-disable-line no-console
        return;
      }
      const org = await factory.createOrganisation('l1-m2-poison');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'm2-poison' });
      const sid = decodeSid(await factory.login(manager));
      const runner = dataSource.createQueryRunner();
      await runner.connect(); // one connection for the whole case
      try {
        await runner.query(`SELECT set_config('role', 'rab_secure_owner', false)`); // session level, outside a transaction
        expect((await runner.query(`SELECT current_user::text AS cu`))[0].cu).toBe('rab_secure_owner');
        await runner.startTransaction('REPEATABLE READ');
        const membership = await tenantContext.resolveMembershipAndBindCoreIdentity(runner.manager, sid, { userId: manager.userId, organisationId: org.id });
        const inside = (await bound(runner.manager))[0]!;
        await runner.commitTransaction();
        expect(membership).toEqual(expect.objectContaining({ userId: manager.userId, organisationId: org.id }));
        expect(inside).toMatchObject({ cu: 'crewflow_owner', su: 'crewflow_owner', uid: manager.userId });
        expect((await runner.query(`SELECT current_user::text AS cu`))[0].cu).toBe('rab_secure_owner'); // transaction-local
      } finally {
        await runner.query('RESET ROLE').catch(() => undefined);
        await runner.release();
      }
    });

    it('M4: the security snapshot transaction is REPEATABLE READ, opened by one statement', async () => {
      const org = await factory.createOrganisation('l1-m4');
      const manager = await factory.createInternalManager(org, { permissions: [PermissionFlag.STAFF_VIEW], label: 'm4' });
      const token = await factory.login(manager);
      /* eslint-disable @typescript-eslint/no-var-requires */
      const pg = require('pg');
      /* eslint-enable @typescript-eslint/no-var-requires */
      const sent: string[] = [];
      const original = pg.Client.prototype.query;
      pg.Client.prototype.query = function (this: unknown, config: unknown, ...rest: unknown[]) {
        const text = typeof config === 'string' ? config : (config as { text?: string } | null)?.text;
        if (typeof text === 'string') sent.push(text.replace(/\s+/g, ' ').trim());
        return original.call(this, config, ...rest);
      };
      try {
        await staffView(token).expect(200);
      } finally {
        pg.Client.prototype.query = original;
      }
      const start = sent.indexOf('START TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      expect(start).toBeGreaterThanOrEqual(0);
      expect(sent[start + 1]).toMatch(/core\.resolve_membership_for_session\(\$1\)/);
      expect(sent).not.toContain('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      // The checkout reset (layer 1) is not a transaction statement: it is never between a START and its COMMIT.
      let inTx = false;
      for (const s of sent) {
        if (/^START TRANSACTION/.test(s)) inTx = true;
        else if (/^(COMMIT|ROLLBACK)/.test(s)) inTx = false;
        else if (s === 'RESET ROLE') expect(inTx).toBe(false);
      }
    });
  });
});
