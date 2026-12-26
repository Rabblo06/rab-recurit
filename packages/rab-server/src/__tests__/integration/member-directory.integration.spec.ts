import 'reflect-metadata';
import { ForbiddenException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { AdminUsersService } from '../../engine/core-modules/platform-admin/admin-users.service';
import { memberDirectorySearchHash, memberDirectorySearchKey } from '../../engine/core-modules/platform-admin/member-directory-search-hash';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { MembersService } from '../../modules/membership/services/members.service';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * AdminMemberDirectory1786723400000 — GET /rest/v1/members/directory (any active member of the caller's workspace) and
 * GET /rest/v1/admin/users/directory (active platform administrator only). Abuse cases: no session → 401; another
 * workspace's or organisation's members never appear; only userId/firstName/lastName/email leave the workspace directory;
 * a non-admin never reaches the cross-organisation directory (route 403, function 42501 with no context bound); out-of-range
 * paging and client-sent organisationId are 400.
 */
const describeIfDb = integrationTestDatabaseReady() && Boolean(process.env.REDIS_URL) ? describe : describe.skip;

describeIfDb('member directory (integration)', () => {
  jest.setTimeout(300_000);
  let app: INestApplication;
  let owner: DataSource;
  let runtime: DataSource;
  let factory: TestIdentityFactory;
  let a: TestIdentity;
  let aSameOrgOtherWorkspace: TestIdentity;
  let b: TestIdentity;
  let admin: TestIdentity;
  let members: MembersService;
  let adminUsers: AdminUsersService;
  let appSecret: string;
  let vm: TestIdentity;
  let withStaffView: string;
  let withoutStaffView: string;
  const ctxFor = (userId: string, organisationId: string, workspaceId: string | null) => ({ organisationId, workspaceId, userId, role: '' });
  /** A custom workspace member of `of`'s workspace (a user, a custom role of that workspace, an active membership). */
  const customMember = async (of: TestIdentity, permissionKey: string | null, label: string): Promise<string> => {
    const [user] = await owner.query(
      `INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'Custom', 'Member', 'active') RETURNING id`,
      [of.organisationId, `${label}-${randomUUID().slice(0, 8)}@mdir.invalid`],
    );
    const key = `custom_mdir_${randomUUID().slice(0, 8)}`;
    const [role] = await owner.query(`INSERT INTO core.role(organisation_id, key, name, is_system, workspace_id) VALUES ($1, $2, $2, false, $3) RETURNING id`, [
      of.organisationId,
      key,
      of.workspaceId,
    ]);
    if (permissionKey) {
      await owner.query(`INSERT INTO core.role_permission(role_id, permission_id, organisation_id) SELECT $1, id, $2 FROM core.permission WHERE key = $3`, [
        role.id,
        of.organisationId,
        permissionKey,
      ]);
    }
    await owner.query(`INSERT INTO core.user_role(user_id, role_id, organisation_id) VALUES ($1, $2, $3)`, [user.id, role.id, of.organisationId]);
    await owner.query(`INSERT INTO core.workspace_membership(organisation_id, user_id, workspace_id, status) VALUES ($1, $2, $3, 'active')`, [
      of.organisationId,
      user.id,
      of.workspaceId,
    ]);
    return user.id as string;
  };
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    runtime = moduleRef.get(DataSource);
    factory = new TestIdentityFactory({ app, dataSource: runtime, adminDataSource: owner, tenantContext: moduleRef.get(TenantContextService), passwordHashing: moduleRef.get(PasswordHashingService) });
    const orgA = await factory.createOrganisation('mdir-a');
    a = await factory.createInternalManager(orgA, { permissions: 'production', label: 'mdira' });
    aSameOrgOtherWorkspace = await factory.createInternalManager(orgA, { permissions: 'production', label: 'mdira2' });
    const orgB = await factory.createOrganisation('mdir-b');
    b = await factory.createInternalManager(orgB, { permissions: 'production', label: 'mdirb' });
    const adminOrg = await factory.createOrganisation('mdir-admin');
    admin = await factory.createInternalManager(adminOrg, { permissions: 'all', label: 'mdiradm', platformAdmin: true });
    members = moduleRef.get(MembersService);
    adminUsers = moduleRef.get(AdminUsersService);
    appSecret = String(moduleRef.get(EnvironmentService).get('APP_SECRET'));
    vm = await factory.createVenueManager(orgA, { owner: a, label: 'mdirvm' });
    withStaffView = await customMember(a, 'staff.view', 'mdir-sv');
    withoutStaffView = await customMember(a, null, 'mdir-nosv');
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it('ABUSE: no session is 401 on both routes', async () => {
    expect((await http().get('/rest/v1/members/directory')).status).toBe(401);
    expect((await http().get('/rest/v1/admin/users/directory')).status).toBe(401);
  });

  it('workspace directory lists only the caller workspace, with exactly four fields', async () => {
    const res = await http().get('/rest/v1/members/directory?page=1&limit=100').set(bearer(await factory.login(a, { applicationTarget: 'manager_web' })));
    expect(res.status).toBe(200);
    const emails = res.body.data.map((r: { email: string }) => r.email);
    expect(emails).toContain(a.email);
    expect(emails).not.toContain(aSameOrgOtherWorkspace.email);
    expect(emails).not.toContain(b.email);
    for (const row of res.body.data) expect(Object.keys(row).sort()).toEqual(['email', 'firstName', 'lastName', 'userId']);
  });

  it('ABUSE: out-of-range paging and client-sent organisationId are 400', async () => {
    const token = await factory.login(a, { applicationTarget: 'manager_web' });
    expect((await http().get('/rest/v1/members/directory?limit=101').set(bearer(token))).status).toBe(400);
    expect((await http().get('/rest/v1/members/directory?page=0').set(bearer(token))).status).toBe(400);
    expect((await http().get(`/rest/v1/members/directory?organisationId=${b.organisationId}`).set(bearer(token))).status).toBe(400);
    const adminToken = await factory.login(admin, { applicationTarget: 'manager_web' });
    expect((await http().get('/rest/v1/admin/users/directory?limit=101').set(bearer(adminToken))).status).toBe(400);
    expect((await http().get(`/rest/v1/admin/users/directory?organisationId=${b.organisationId}`).set(bearer(adminToken))).status).toBe(400);
  });

  it('ABUSE: a non-admin gets 403 on the cross-organisation directory', async () => {
    expect((await http().get('/rest/v1/admin/users/directory').set(bearer(await factory.login(a, { applicationTarget: 'manager_web' })))).status).toBe(403);
  });

  it('platform admin directory spans organisations and returns no credential fields', async () => {
    const res = await http().get(`/rest/v1/admin/users/directory?search=${encodeURIComponent(b.email)}`).set(bearer(await factory.login(admin, { applicationTarget: 'manager_web' })));
    expect(res.status).toBe(200);
    expect(res.body.data.map((r: { email: string }) => r.email)).toContain(b.email);
    for (const row of res.body.data) {
      expect(Object.keys(row).sort()).toEqual(['email', 'expiresAt', 'firstName', 'id', 'kind', 'lastName', 'organisationName', 'status', 'userId']);
    }
  });

  it('ABUSE: as the runtime role with no tenant context bound, both functions refuse (42501), never all rows', async () => {
    for (const fn of ['core.workspace_member_directory', 'core.admin_member_directory']) {
      const error = await runtime.transaction(async (m) => {
        await m.query(`SELECT pg_catalog.set_config('rab.user_id', '', true), pg_catalog.set_config('rab.organisation_id', '', true), pg_catalog.set_config('rab.workspace_id', '', true)`);
        return m.query(`SELECT ${fn}('', 1, 25) AS r`).then(() => null, (e: { code?: string }) => e);
      });
      expect(error?.code).toBe('42501');
    }
  });

  it('ABUSE: a workspace member with a foreign workspace bound is refused (42501)', async () => {
    const error = await runtime.transaction(async (m) => {
      await m.query(`SELECT pg_catalog.set_config('rab.user_id', $1, true), pg_catalog.set_config('rab.organisation_id', $2, true), pg_catalog.set_config('rab.workspace_id', $3, true)`, [a.userId, a.organisationId, randomUUID()]);
      return m.query(`SELECT core.workspace_member_directory('', 1, 25) AS r`).then(() => null, (e: { code?: string }) => e);
    });
    expect(error?.code).toBe('42501');
  });

  it('ABUSE: role.view is required (route and service): a Venue Manager and a custom member with or without staff.view get 403', async () => {
    const vmToken = await factory.login(vm);
    expect((await http().get('/rest/v1/members/directory').set(bearer(vmToken))).status).toBe(403);
    for (const userId of [vm.userId, withStaffView, withoutStaffView]) {
      await expect(members.directory(ctxFor(userId, a.organisationId, a.workspaceId), {})).rejects.toBeInstanceOf(ForbiddenException);
    }
    // The workspace owner (role.view) sees both custom members: the definer reads the bound workspace through the gated policy.
    const own = await members.directory(ctxFor(a.userId, a.organisationId, a.workspaceId), { limit: 100 });
    expect(own.data.map((m) => m.userId)).toEqual(expect.arrayContaining([a.userId, withStaffView, withoutStaffView]));
  });

  /** Calls the definer as the runtime login with `userId` bound in a's organisation and workspace; the error, or the row count. */
  const callDefinerAs = async (userId: string): Promise<{ code?: string; rows?: number }> =>
    runtime.transaction(async (m) => {
      await m.query(`SELECT pg_catalog.set_config('rab.user_id', $1, true), pg_catalog.set_config('rab.organisation_id', $2, true), pg_catalog.set_config('rab.workspace_id', $3, true)`, [userId, a.organisationId, a.workspaceId]);
      return m.query(`SELECT core.workspace_member_directory('', 1, 100) AS r`).then(
        (r: Array<{ r: { data: unknown[] } }>) => ({ rows: r[0]!.r.data.length }),
        (e: { code?: string }) => ({ code: e.code }),
      );
    });
  const override = async (userId: string, effect: 'grant' | 'revoke') =>
    owner.query(`INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) SELECT $1, id, $2, $3 FROM core.permission WHERE key = 'role.view'`, [
      userId,
      a.organisationId,
      effect,
    ]);
  const dropOverride = async (userId: string) => owner.query(`DELETE FROM core.user_permission_override WHERE user_id = $1 AND organisation_id = $2`, [userId, a.organisationId]);

  it('ABUSE (decision 103): Staff cannot browse everyone: route 403, service 403, and the definer itself refuses (42501)', async () => {
    const staff = await factory.createStaff({ id: a.organisationId }, { owner: a, label: 'mdirstaff' });
    expect((await http().get('/rest/v1/members/directory').set(bearer(await factory.login(staff)))).status).toBe(403);
    await expect(members.directory(ctxFor(staff.userId, a.organisationId, a.workspaceId), {})).rejects.toBeInstanceOf(ForbiddenException);
    // Layer 3: code that reaches the function directly with a Staff member's tenant context (an active member) gets nothing.
    expect(await callDefinerAs(staff.userId)).toEqual({ code: '42501' });
    for (const userId of [withStaffView, withoutStaffView]) expect(await callDefinerAs(userId)).toEqual({ code: '42501' });
    // The workspace owner (role.view through a role) is served.
    expect((await callDefinerAs(a.userId)).rows).toBeGreaterThanOrEqual(3);
  });

  it('ABUSE (decision 103): the definer follows the per-user override precedence: revoke denies a role holder, grant allows a member without it', async () => {
    try {
      await override(a.userId, 'revoke');
      expect(await callDefinerAs(a.userId)).toEqual({ code: '42501' });
      await expect(members.directory(ctxFor(a.userId, a.organisationId, a.workspaceId), {})).rejects.toBeInstanceOf(ForbiddenException);

      await override(withoutStaffView, 'grant');
      expect((await callDefinerAs(withoutStaffView)).rows).toBeGreaterThanOrEqual(3);
      expect((await members.directory(ctxFor(withoutStaffView, a.organisationId, a.workspaceId), { limit: 100 })).data.length).toBeGreaterThanOrEqual(3);
    } finally {
      await dropOverride(a.userId);
      await dropOverride(withoutStaffView);
    }
    expect((await callDefinerAs(a.userId)).rows).toBeGreaterThanOrEqual(3);
    expect(await callDefinerAs(withoutStaffView)).toEqual({ code: '42501' });
  });

  it('ABUSE (decision 103): rab_secure_owner reads zero override rows with no tenant context bound (FORCE RLS applies to it)', async () => {
    await override(a.userId, 'revoke');
    try {
      const counts = await owner.transaction(async (m) => {
        await m.query(`SELECT pg_catalog.set_config('rab.user_id', '', true), pg_catalog.set_config('rab.organisation_id', '', true), pg_catalog.set_config('rab.workspace_id', '', true)`);
        await m.query('SET LOCAL ROLE rab_secure_owner');
        const [none] = await m.query(`SELECT pg_catalog.count(*)::int AS n FROM core.user_permission_override`);
        await m.query(`SELECT pg_catalog.set_config('rab.organisation_id', $1, true)`, [a.organisationId]);
        const [bound] = await m.query(`SELECT pg_catalog.count(*)::int AS n FROM core.user_permission_override WHERE user_id = $1`, [a.userId]);
        return { none: none.n as number, bound: bound.n as number };
      });
      expect(counts).toEqual({ none: 0, bound: 1 });
    } finally {
      await dropOverride(a.userId);
    }
  });

  it('ABUSE (decision 103): an override in ANOTHER organisation never satisfies the check (and a foreign member is refused first)', async () => {
    // b holds role.view in organisation B only; bound to a's organisation and workspace it is refused at the membership check (42501).
    expect(await callDefinerAs(b.userId)).toEqual({ code: '42501' });
    // A grant override recorded for the member under organisation B does not count in organisation A.
    try {
      await owner.query(`INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) SELECT $1, id, $2, 'grant' FROM core.permission WHERE key = 'role.view'`, [
        withoutStaffView,
        b.organisationId,
      ]);
      expect(await callDefinerAs(withoutStaffView)).toEqual({ code: '42501' });
    } finally {
      await owner.query(`DELETE FROM core.user_permission_override WHERE user_id = $1`, [withoutStaffView]);
    }
  });

  it('the four other rab_secure_owner definers reading workspace_membership return unchanged output with a second member present, rab.member_directory off or on', async () => {
    await factory.login(a);
    const [family] = (await owner.query(
      `SELECT family_id FROM core.refresh_token WHERE user_id = $1 AND revoked_at IS NULL AND family_expires_at > now() ORDER BY family_expires_at DESC LIMIT 1`,
      [a.userId],
    )) as Array<{ family_id: string }>;
    expect(family).toBeDefined();
    const statusOf = async (userId: string) =>
      ((await owner.query(`SELECT status FROM core.workspace_membership WHERE user_id = $1 AND workspace_id = $2`, [userId, a.workspaceId])) as Array<{ status: string }>)[0]!
        .status;
    for (const setting of ['', 'on']) {
      const bind = async (m: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => {
        await m.query(
          `SELECT pg_catalog.set_config('rab.user_id', $1, true), pg_catalog.set_config('rab.organisation_id', $2, true), pg_catalog.set_config('rab.workspace_id', $3, true), pg_catalog.set_config('rab.member_directory', $4, true)`,
          [a.userId, a.organisationId, a.workspaceId, setting],
        );
      };
      const resolved = await runtime.transaction(async (m) => {
        await bind(m);
        return {
          user: await m.query(`SELECT organisation_id, workspace_id FROM core.resolve_membership_for_user($1)`, [a.userId]),
          session: await m.query(`SELECT user_id, organisation_id, workspace_id FROM core.resolve_membership_for_session($1)`, [family!.family_id]),
        };
      });
      expect(resolved.user).toEqual([{ organisation_id: a.organisationId, workspace_id: a.workspaceId }]);
      expect(resolved.session).toEqual([{ user_id: a.userId, organisation_id: a.organisationId, workspace_id: a.workspaceId }]);

      await runtime.transaction(async (m) => {
        await bind(m);
        await m.query(`SELECT core.suspend_workspace_membership($1)`, [withStaffView]);
      });
      expect(await statusOf(withStaffView)).toBe('suspended');
      expect(await statusOf(withoutStaffView)).toBe('active');
      expect(await statusOf(a.userId)).toBe('active');
      await runtime.transaction(async (m) => {
        await bind(m);
        await m.query(`SELECT core.reinstate_workspace_membership($1)`, [withStaffView]);
      });
      expect(await statusOf(withStaffView)).toBe('active');
      expect(await statusOf(withoutStaffView)).toBe('active');
    }
  });

  it('ABUSE: the admin directory refuses every search under 3 characters, an empty or missing one too (400 SEARCH_TOO_SHORT; the function 22023)', async () => {
    const adminToken = await factory.login(admin, { applicationTarget: 'manager_web' });
    for (const query of ['', '?search=', '?search=%20%20%20', '?search=ab', '?page=1&limit=25']) {
      const res = await http().get(`/rest/v1/admin/users/directory${query}`).set(bearer(adminToken));
      expect({ query, status: res.status, code: res.body.code }).toEqual({ query, status: 400, code: 'SEARCH_TOO_SHORT' });
    }
    const actor = { userId: admin.userId, organisationId: admin.organisationId, workspaceId: null, sessionId: undefined, inspectedBy: undefined };
    await expect(adminUsers.memberDirectory(actor)).rejects.toMatchObject({ status: 400, response: { code: 'SEARCH_TOO_SHORT' } });
    // The function itself, as the runtime role with the platform administrator bound: an empty search is 22023, never a full listing.
    for (const search of ['', '  ', 'ab']) {
      const error = await runtime.transaction(async (m) => {
        await m.query(`SELECT pg_catalog.set_config('rab.user_id', $1, true), pg_catalog.set_config('rab.organisation_id', $2, true), pg_catalog.set_config('rab.workspace_id', '', true)`, [admin.userId, admin.organisationId]);
        return m.query(`SELECT core.admin_member_directory($1, 1, 25) AS r`, [search]).then(() => null, (e: { code?: string }) => e);
      });
      expect({ search, code: error?.code }).toEqual({ search, code: '22023' });
    }
  });

  it('the admin directory audits result ids and a keyed hash of the term (HMAC-SHA256, HKDF key from APP_SECRET), never the term', async () => {
    const adminToken = await factory.login(admin, { applicationTarget: 'manager_web' });

    const res = await http().get(`/rest/v1/admin/users/directory?search=${encodeURIComponent(b.email)}`).set(bearer(adminToken));
    expect(res.status).toBe(200);
    const [audit] = (await owner.query(
      `SELECT metadata FROM core.audit_log WHERE actor_user_id = $1 AND action = 'admin.user_searched' AND metadata->>'kind' = 'member_directory' ORDER BY created_at DESC LIMIT 1`,
      [admin.userId],
    )) as Array<{ metadata: { resultIds: string[]; searchHash: string | null; resultCount: number } }>;
    expect(audit!.metadata.resultIds).toEqual(res.body.data.map((r: { id: string }) => r.id));
    expect(audit!.metadata.resultIds).toContain(`user:${b.userId}`);
    expect(audit!.metadata.searchHash).toBe(memberDirectorySearchHash(memberDirectorySearchKey(appSecret), b.email));
    // Not the earlier unkeyed digest anyone could recompute from a guessed term, and not under another key.
    expect(audit!.metadata.searchHash).not.toBe(createHash('sha256').update(`crewflow-admin-member-directory-search-v1:${b.email.trim().toLowerCase()}`).digest('hex'));
    expect(audit!.metadata.searchHash).not.toBe(memberDirectorySearchHash(memberDirectorySearchKey(`${appSecret}-other`), b.email));
    expect(JSON.stringify(audit!.metadata)).not.toContain(b.email);
    expect(JSON.stringify(audit!.metadata).toLowerCase()).not.toContain(b.email.toLowerCase());
  });
});
