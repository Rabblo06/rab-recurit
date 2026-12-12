import 'reflect-metadata';
import { ManagerType, PermissionFlag } from '@rab/shared';
import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { WorkspaceRoutingError } from '../../engine/core-modules/tenant/schema-resolver.service';
import { businessTables } from '../../engine/core-modules/tenant/business-tables';
import { WORKSPACE_TABLES } from '../../database/typeorm/workspace-schema/workspace-tables';
import { workspaceSchemaName } from '../../database/typeorm/workspace-schema/provision-workspace-schema';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { createAdminDataSource } from './helpers/admin-datasource';
import { countInEveryWorkspace } from './helpers/hws-fixtures';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { ManagerService } from '../../modules/manager/services/manager.service';
import { SEARCH_ROUTE } from '../../modules/search/services/search.service';
import { DASHBOARD_SUMMARY_ROUTE } from '../../modules/dashboard/services/dashboard.service';
import { VenueManagerService } from '../../modules/manager/services/venue-manager.service';

/**
 * Owner decision 101 (2026-12-09): a CEO profile with a NULL workspace_id is allowed, but that CEO sees NO workspace data
 * until explicitly given a workspace or an organisation-admin role. Fail closed.
 *
 * Enforcement already in place, proven here end to end (real PostgreSQL, RLS on, the restricted runtime login):
 *   - service: runInWorkspaceContext refuses a context without a workspace (WorkspaceRoutingError → 404), and
 *     RequireWorkspaceGuard / ResourceScopeService.assertHasWorkspace refuse workspace routes;
 *   - RLS: with rab.workspace_id unbound, core.current_workspace() is NULL, so every workspace-table policy (core copies and
 *     the workspace schemas) returns zero rows for that CEO, even with organisation and user bound;
 *   - the only org-level reads a workspace-less CEO keeps are the owner-approved organisation-admin paths (decision 0d:
 *     organisation-wide manager.manage). Revoking manager.manage for that CEO closes them too.
 * A second Manager of the same organisation holds real data (a venue and a Staff member) the CEO must never see.
 */
const describeIfDb = integrationTestDatabaseReady() && Boolean(process.env.REDIS_URL) ? describe : describe.skip;

describeIfDb('Decision 101: a CEO with no workspace sees no workspace data (integration)', () => {
  jest.setTimeout(300_000);
  let app: INestApplication;
  let admin: DataSource;
  let runtime: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;
  let owner: TestIdentity;
  let staff: TestIdentity;
  let vm: TestIdentity;
  let ceo: TestIdentity;
  let venueId: string;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    admin = createAdminDataSource();
    await admin.initialize();
    runtime = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    factory = new TestIdentityFactory({ app, dataSource: runtime, adminDataSource: admin, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });

    const org = await factory.createOrganisation('d101');
    owner = await factory.createInternalManager(org, { label: 'd101-owner' });
    venueId = await tenantContext.runInTenantContext({ organisationId: org.id, workspaceId: owner.workspaceId, userId: owner.userId, role: '' }, async (m) => {
      const [row] = await m.query(
        `INSERT INTO ${businessTables(m).venue} (organisation_id, name, created_by, workspace_id) VALUES ($1, 'D101 secret venue', $2, $3) RETURNING id`,
        [org.id, owner.userId, owner.workspaceId],
      );
      return row.id as string;
    });
    staff = await factory.createStaff(org, { owner, label: 'd101-staff' });
    vm = await factory.createVenueManager(org, { owner, venueIds: [venueId], label: 'd101-vm' });
    ceo = await factory.createInternalManager(org, { type: ManagerType.CEO, workspace: false, label: 'd101-ceo' });
  });

  afterAll(async () => {
    await admin?.destroy();
    await app?.close();
  });

  /** The data the CEO must never see, as it would appear in any response body. */
  const secrets = () => [venueId, staff.profileId!, staff.userId, staff.email, owner.workspaceId!, 'D101 secret venue'];
  const leaks = (body: unknown) => secrets().filter((s) => JSON.stringify(body ?? null).includes(s));

  it('the profile is allowed: NULL workspace_id, no membership, and the CEO can still sign in', async () => {
    const [profile] = await admin.query(`SELECT workspace_id, type FROM core.manager_profile WHERE user_id = $1`, [ceo.userId]);
    expect(profile).toEqual({ workspace_id: null, type: 'ceo' });
    expect(await admin.query(`SELECT 1 FROM core.workspace_membership WHERE user_id = $1`, [ceo.userId])).toEqual([]);
    const login = await factory.loginRaw(ceo);
    expect(login.status).toBe(200);
  });

  it('ABUSE: every workspace list and every record of the other Manager is refused over HTTP (404/403), with nothing of it in the body', async () => {
    const token = await factory.login(ceo);
    const paths = [
      '/staff', `/staff/${staff.profileId}`, '/venues', `/venues/${venueId}`, '/shifts', '/shifts/requests', '/offers', '/job-roles',
      '/attendance', '/payroll/records', '/payroll/runs', '/payroll/calendar', '/members/directory', `/timeline/staff/${staff.profileId}`,
      '/reports/exports', '/replacement-requests', '/venue-managers',
    ];
    const seen: Array<{ path: string; status: number; leaks: string[] }> = [];
    for (const path of paths) {
      const res = await http().get(`/rest/v1${path}`).set('Authorization', `Bearer ${token}`);
      seen.push({ path, status: res.status, leaks: leaks(res.body) });
    }
    expect(seen.filter((s) => s.leaks.length > 0)).toEqual([]);
    expect(seen.filter((s) => s.status >= 500)).toEqual([]);
    // Fail closed on the workspace lists and records: a refusal, never a 200 with an empty or partial list.
    const strict = new Set(['/staff', `/staff/${staff.profileId}`, '/venues', `/venues/${venueId}`, '/shifts', '/offers', '/job-roles', '/attendance', '/payroll/records', '/members/directory']);
    expect(seen.filter((s) => strict.has(s.path) && s.status !== 404 && s.status !== 403)).toEqual([]);
  });

  it('control: the owning Manager gets the same records over HTTP (the sweep above is not vacuous for them)', async () => {
    const token = await factory.login(owner);
    for (const path of ['/staff', `/staff/${staff.profileId}`, '/venues', `/venues/${venueId}`]) {
      const res = await http().get(`/rest/v1${path}`).set('Authorization', `Bearer ${token}`);
      expect({ path, status: res.status, leaked: leaks(res.body).length > 0 }).toEqual({ path, status: 200, leaked: true });
    }
  });

  it('ABUSE (no existence oracle): a real record of the other Manager and a random id get the same status and body', async () => {
    const token = await factory.login(ceo);
    const missing = '00000000-0000-4000-8000-00000000d101';
    for (const [real, fake] of [
      [`/staff/${staff.profileId}`, `/staff/${missing}`],
      [`/venues/${venueId}`, `/venues/${missing}`],
    ]) {
      const a = await http().get(`/rest/v1${real}`).set('Authorization', `Bearer ${token}`);
      const b = await http().get(`/rest/v1${fake}`).set('Authorization', `Bearer ${token}`);
      expect({ status: a.status, body: JSON.stringify(a.body).split(real).join('<id>') }).toEqual({
        status: b.status,
        body: JSON.stringify(b.body).split(fake).join('<id>'),
      });
    }
  });

  it('ABUSE: global search and the dashboard return nothing of the other Manager', async () => {
    const token = await factory.login(ceo);
    for (const path of ['/search?q=D101', `/search?q=${encodeURIComponent(staff.email)}`, '/dashboard/summary']) {
      const res = await http().get(`/rest/v1${path}`).set('Authorization', `Bearer ${token}`);
      expect({ path, status: res.status < 500, leaks: leaks(res.body) }).toEqual({ path, status: true, leaks: [] });
    }
  });

  it('owner decision 2026-12-12: search and the dashboard log a warning for a caller with no workspace (user id and route only), never for one with a workspace', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    try {
      const token = await factory.login(ceo);
      expect((await http().get('/rest/v1/search?q=D101').set('Authorization', `Bearer ${token}`)).status).toBe(200);
      expect((await http().get('/rest/v1/dashboard/summary').set('Authorization', `Bearer ${token}`)).status).toBe(200);
      const messages = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('no workspace bound'));
      expect(messages).toEqual([
        `no workspace bound: workspace results skipped (route ${SEARCH_ROUTE}, user ${ceo.userId})`,
        `no workspace bound: workspace counters are 0 (route ${DASHBOARD_SUMMARY_ROUTE}, user ${ceo.userId})`,
      ]);
      // Nothing that names the person: no email, nor its local part (the identity's label).
      expect(messages.filter((m) => m.includes(ceo.email) || m.includes(ceo.email.split('@')[0]!))).toEqual([]);

      warn.mockClear();
      const ownerToken = await factory.login(owner);
      expect((await http().get('/rest/v1/search?q=D101').set('Authorization', `Bearer ${ownerToken}`)).status).toBe(200);
      expect((await http().get('/rest/v1/dashboard/summary').set('Authorization', `Bearer ${ownerToken}`)).status).toBe(200);
      expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('no workspace bound'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('ABUSE (layer 2): the workspace boundary refuses a context without a workspace before any query runs', async () => {
    const ran = jest.fn();
    await expect(
      tenantContext.runInWorkspaceContext({ organisationId: ceo.organisationId, workspaceId: null, userId: ceo.userId, role: '' }, async () => ran()),
    ).rejects.toBeInstanceOf(WorkspaceRoutingError);
    expect(ran).not.toHaveBeenCalled();
  });

  it('ABUSE (layers 4-5): as the runtime login with organisation + CEO bound and NO workspace, every workspace table returns zero rows (core copies and the workspace schema)', async () => {
    const schemas = ['core', workspaceSchemaName(owner.workspaceId!)];
    const counts = await runtime.transaction(async (m) => {
      const out: Record<string, number | string> = {};
      await m.query(
        `SELECT pg_catalog.set_config('rab.user_id', $1, true), pg_catalog.set_config('rab.organisation_id', $2, true), pg_catalog.set_config('rab.workspace_id', '', true)`,
        [ceo.userId, ceo.organisationId],
      );
      for (const schema of schemas) {
        for (const table of WORKSPACE_TABLES) {
          const [{ present }] = await m.query(`SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present`, [`"${schema}"."${table}"`]);
          if (!present) continue;
          await m.query('SAVEPOINT d101');
          try {
            const [{ n }] = await m.query(`SELECT pg_catalog.count(*)::int AS n FROM "${schema}"."${table}"`);
            out[`${schema}.${table}`] = n as number;
            await m.query('RELEASE SAVEPOINT d101');
          } catch (e) {
            // A privilege refusal is also "no data"; anything else is a real failure.
            await m.query('ROLLBACK TO SAVEPOINT d101');
            out[`${schema}.${table}`] = (e as { code?: string }).code === '42501' ? 0 : `error ${(e as { code?: string }).code}`;
          }
        }
      }
      return out;
    });
    expect(Object.keys(counts).length).toBeGreaterThanOrEqual(WORKSPACE_TABLES.length);
    expect(Object.entries(counts).filter(([, n]) => n !== 0)).toEqual([]);
  });

  it('control: the same query with the owning Manager and its workspace bound does see the seeded rows (the zero above is not vacuous)', async () => {
    const seen = await runtime.transaction(async (m) => {
      await m.query(
        `SELECT pg_catalog.set_config('rab.user_id', $1, true), pg_catalog.set_config('rab.organisation_id', $2, true), pg_catalog.set_config('rab.workspace_id', $3, true)`,
        [owner.userId, owner.organisationId, owner.workspaceId],
      );
      const schema = workspaceSchemaName(owner.workspaceId!);
      const [{ present }] = await m.query(`SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present`, [`"${schema}".venue`]);
      const from = present ? `"${schema}"` : 'core';
      const [v] = await m.query(`SELECT pg_catalog.count(*)::int AS n FROM ${from}.venue WHERE id = $1`, [venueId]);
      const [s] = await m.query(`SELECT pg_catalog.count(*)::int AS n FROM ${from}.staff_profile WHERE id = $1`, [staff.profileId]);
      return { venue: v.n, staff: s.n };
    });
    expect(seen).toEqual({ venue: 1, staff: 1 });
  });

  describe("organisation-admin paths: the CEO role's default manager.manage does not count (owner, 2026-12-09)", () => {
    const reads = () => [
      `/managers/${vm.profileId}/venues`,
      `/managers/${owner.profileId}/timeline`,
      `/org-admin/venue-managers/${vm.profileId}/staff`,
      `/org-admin/venue-managers/${vm.profileId}/assignable-staff`,
    ];
    const writes = (): Array<[string, () => request.Test]> => [
      ['assign team Staff', () => http().post(`/rest/v1/org-admin/venue-managers/${vm.profileId}/staff`).send({ staffProfileIds: [staff.profileId] })],
      ['remove team Staff', () => http().delete(`/rest/v1/org-admin/venue-managers/${vm.profileId}/staff/${staff.profileId}`)],
      ['create a Venue Manager', () => http().post('/rest/v1/org-admin/venue-managers').send({ targetWorkspaceId: owner.workspaceId })],
      ['assign a venue', () => http().post(`/rest/v1/managers/${vm.profileId}/venues`).send({ venueId })],
      ['unassign a venue', () => http().delete(`/rest/v1/managers/${vm.profileId}/venues/${venueId}`)],
      ['create a Venue Manager through /managers', () => http().post('/rest/v1/managers').send({ ...newPerson(), type: 'venue' })],
    ];
    const createdEmails: string[] = [];
    const newPerson = () => {
      const email = `d101-vm-${Math.random().toString(36).slice(2, 10)}@example.test`;
      createdEmails.push(email);
      return { email, firstName: 'D101', lastName: 'Venue' };
    };
    const usersCreated = async () =>
      createdEmails.length ? (await admin.query(`SELECT id FROM core."user" WHERE email = ANY($1::text[])`, [createdEmails])).length : 0;
    const setOverride = async (effect: 'grant' | 'revoke' | null) => {
      await admin.query(`DELETE FROM core.user_permission_override WHERE user_id = $1`, [ceo.userId]);
      if (effect) {
        await admin.query(
          `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) SELECT $1, id, $2, $4 FROM core.permission WHERE key = $3`,
          [ceo.userId, ceo.organisationId, PermissionFlag.MANAGER_MANAGE, effect],
        );
      }
    };
    afterAll(() => setOverride(null));

    it('ABUSE: with only the CEO role, every read and every write is 404 (never 403), nothing of the other Manager returned, nothing changed', async () => {
      await setOverride(null);
      const token = await factory.login(ceo);
      const venueLinksBefore = await countInEveryWorkspace(admin, 'manager_venue', 'manager_profile_id = $1', [vm.profileId]);
      for (const path of reads()) {
        const res = await http().get(`/rest/v1${path}`).set('Authorization', `Bearer ${token}`);
        expect({ path, status: res.status, leaks: leaks(res.body) }).toEqual({ path, status: 404, leaks: [] });
      }
      for (const [name, call] of writes()) {
        const res = await call().set('Authorization', `Bearer ${token}`);
        expect({ name, status: res.status }).toEqual({ name, status: 404 });
      }
      expect(await countInEveryWorkspace(admin, 'manager_venue', 'manager_profile_id = $1', [vm.profileId])).toBe(venueLinksBefore);
      expect(await usersCreated()).toBe(0);
    });

    it('ABUSE: removing a REAL team member is refused (404) and the team row stays', async () => {
      // Seed through the API with an explicit grant, then take the grant away.
      await setOverride('grant');
      const granted = await factory.login(ceo);
      const added = await http()
        .post(`/rest/v1/org-admin/venue-managers/${vm.profileId}/staff`)
        .set('Authorization', `Bearer ${granted}`)
        .send({ staffProfileIds: [staff.profileId] });
      expect(added.status).toBeLessThan(300);
      const listed = await http().get(`/rest/v1/org-admin/venue-managers/${vm.profileId}/staff`).set('Authorization', `Bearer ${granted}`);
      expect(JSON.stringify(listed.body)).toContain(staff.profileId!);

      await setOverride(null);
      const token = await factory.login(ceo);
      const removed = await http().delete(`/rest/v1/org-admin/venue-managers/${vm.profileId}/staff/${staff.profileId}`).set('Authorization', `Bearer ${token}`);
      expect(removed.status).toBe(404);
      await setOverride('grant');
      const still = await http().get(`/rest/v1/org-admin/venue-managers/${vm.profileId}/staff`).set('Authorization', `Bearer ${await factory.login(ceo)}`);
      expect(JSON.stringify(still.body)).toContain(staff.profileId!);
      await setOverride(null);
    });

    it('ABUSE (layer 2): the services refuse the same CEO directly (no guard), before any read', async () => {
      await setOverride(null);
      const ctx = { organisationId: ceo.organisationId, workspaceId: null, userId: ceo.userId, role: '' };
      const managers = app.get(ManagerService);
      const venueManagers = app.get(VenueManagerService);
      await expect(managers.listVenues(ctx, vm.profileId!)).rejects.toMatchObject({ status: 404 });
      await expect(managers.getTimeline(ctx, owner.profileId!)).rejects.toMatchObject({ status: 404 });
      await expect(managers.assignVenue(ctx, vm.profileId!, venueId)).rejects.toMatchObject({ status: 404 });
      await expect(managers.unassignVenue(ctx, vm.profileId!, venueId)).rejects.toMatchObject({ status: 404 });
      await expect(venueManagers.listTeamAsOrgAdmin(ctx, vm.profileId!)).rejects.toMatchObject({ status: 404 });
      await expect(venueManagers.listAssignableStaffAsOrgAdmin(ctx, vm.profileId!, {})).rejects.toMatchObject({ status: 404 });
      await expect(venueManagers.assignTeamStaffAsOrgAdmin(ctx, vm.profileId!, { staffProfileIds: [staff.profileId!] })).rejects.toMatchObject({ status: 404 });
      await expect(venueManagers.removeTeamStaffAsOrgAdmin(ctx, vm.profileId!, staff.profileId!)).rejects.toMatchObject({ status: 404 });
      await expect(venueManagers.createForWorkspace(ctx, { ...newPerson(), targetWorkspaceId: owner.workspaceId! })).rejects.toMatchObject({ status: 404 });
      await expect(managers.create(ctx, { ...newPerson(), type: 'venue' })).rejects.toMatchObject({ status: 404 });
      expect(await usersCreated()).toBe(0);
    });

    it('ABUSE (F3): every other /managers action on another Manager is 404 without a grant; nothing changes', async () => {
      await setOverride(null);
      const token = await factory.login(ceo);
      const id = vm.profileId!;
      const before = await admin.query(`SELECT status, email FROM core."user" WHERE id = $1`, [vm.userId]);
      const calls: Array<[string, () => request.Test]> = [
        ['PATCH', () => http().patch(`/rest/v1/managers/${id}`).send({ firstName: 'Hijacked' })],
        ['deactivate', () => http().post(`/rest/v1/managers/${id}/deactivate`)],
        ['reactivate', () => http().post(`/rest/v1/managers/${id}/reactivate`)],
        ['archive', () => http().post(`/rest/v1/managers/${id}/archive`)],
        ['restore', () => http().post(`/rest/v1/managers/${id}/restore`)],
        ['reset-password', () => http().post(`/rest/v1/managers/${id}/reset-password`)],
        ['pending-email', () => http().patch(`/rest/v1/managers/${id}/pending-email`).send({ email: 'taken-over@example.test' })],
        ['email', () => http().patch(`/rest/v1/managers/${id}/email`).send({ email: 'taken-over@example.test' })],
        ['notes', () => http().get(`/rest/v1/managers/${id}/notes`)],
        ['add note', () => http().post(`/rest/v1/managers/${id}/notes`).send({ body: 'x' })],
        ['emails', () => http().get(`/rest/v1/managers/${id}/emails`)],
        ['bulk-email', () => http().post('/rest/v1/managers/bulk-email').send({ userIds: [id], subject: 's', body: 'b' })],
        ['DELETE', () => http().delete(`/rest/v1/managers/${id}`).send({ currentPassword: 'x' })],
        ['erase', () => http().post(`/rest/v1/managers/${id}/erase-personal-data`).send({ currentPassword: 'x' })],
      ];
      for (const [name, call] of calls) {
        const res = await call().set('Authorization', `Bearer ${token}`);
        expect({ name, status: res.status, leaks: leaks(res.body) }).toEqual({ name, status: 404, leaks: [] });
      }
      expect(await admin.query(`SELECT status, email FROM core."user" WHERE id = $1`, [vm.userId])).toEqual(before);

      // Layer 2: the services refuse the same caller directly.
      const ctx = { organisationId: ceo.organisationId, workspaceId: null, userId: ceo.userId, role: '' };
      const managers = app.get(ManagerService);
      await expect(managers.update(ctx, id, { firstName: 'Hijacked' } as never)).rejects.toMatchObject({ status: 404 });
      await expect(managers.listNotes(ctx, id)).rejects.toMatchObject({ status: 404 });
      await expect(managers.listEmails(ctx, id)).rejects.toMatchObject({ status: 404 });
      await expect(managers.archive(ctx, id)).rejects.toMatchObject({ status: 404 });
    });

    it('the Initial Manager invitation routes stay open (no organisation-admin 404 from the new gate)', async () => {
      await setOverride(null);
      const res = await http().post('/rest/v1/managers/initial-manager-invite/resend').set('Authorization', `Bearer ${await factory.login(ceo)}`);
      expect((res.body as { message?: string }).message).not.toBe('Not found.');
    });

    it('F5: /auth/capabilities reports manager.manage as its effective scope (false without a grant, true with one)', async () => {
      await setOverride(null);
      const without = await http().get('/rest/v1/auth/capabilities').set('Authorization', `Bearer ${await factory.login(ceo)}`);
      expect(without.body['manager.manage']).toBe(false);
      await setOverride('grant');
      const withGrant = await http().get('/rest/v1/auth/capabilities').set('Authorization', `Bearer ${await factory.login(ceo)}`);
      expect(withGrant.body['manager.manage']).toBe(true);
      await setOverride(null);
    });

    it('an explicit per-user grant of manager.manage opens the reads (decision 0d paths)', async () => {
      await setOverride('grant');
      const token = await factory.login(ceo);
      const venues = await http().get(`/rest/v1${reads()[0]}`).set('Authorization', `Bearer ${token}`);
      expect(venues.status).toBe(200);
      expect((venues.body as Array<{ id: string }>).map((v) => v.id)).toContain(venueId);
      for (const path of reads().slice(1)) {
        expect({ path, status: (await http().get(`/rest/v1${path}`).set('Authorization', `Bearer ${token}`)).status }).toEqual({ path, status: 200 });
      }
    });

    it('a per-user revoke refuses every read, with nothing of the other Manager in the body', async () => {
      await setOverride('revoke');
      const token = await factory.login(ceo);
      for (const path of reads()) {
        const res = await http().get(`/rest/v1${path}`).set('Authorization', `Bearer ${token}`);
        expect({ path, refused: [403, 404].includes(res.status), leaks: leaks(res.body) }).toEqual({ path, refused: true, leaks: [] });
      }
    });
  });
});
