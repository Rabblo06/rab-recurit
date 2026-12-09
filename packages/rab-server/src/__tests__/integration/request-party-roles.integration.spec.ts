import 'reflect-metadata';
import { EmploymentStatus, PermissionFlag, PermissionFlagType } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { OfferService } from '../../modules/offer/services/offer.service';
import { ROLE_NAME_LOCK_SQL, SchedulingService } from '../../modules/scheduling/services/scheduling.service';
import { VenueService } from '../../modules/venue/services/venue.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { businessTableOf, siblingTable } from './helpers/hws-fixtures';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Venue Manager staffing requests (ShiftPartyAndStaffRole1786722410000, DRAFT SQL, throwaway databases only), end to end on
 * real PostgreSQL with FORCE RLS. The abuse cases of rab-workforce-architecture.md §1.2:
 *   - core.shift_party / core.shift_staff_role: zero rows with no tenant bound; another workspace (same organisation) and
 *     another organisation read and delete nothing; WITH CHECK refuses another workspace or another author; the runtime login
 *     is refused UPDATE / DELETE / TRUNCATE (party) and UPDATE / TRUNCATE (roles) per statement;
 *   - POST /shifts/request/roles: a Venue Manager's own assigned venue only (404 for any other), session workspace only,
 *     forged rate / organisationId / workspaceId → 400, case-insensitive duplicate → 409 (also when concurrent), a staff
 *     session and a manager-web session → 403, a revoked flag → 403, audited;
 *   - a requested person's own role is priced (venue role rate → default) at send and re-snapshotted at confirmation, never
 *     repriced afterwards; an unpriced per-person role is refused (owner decision 39, flagged);
 *   - the Venue Manager's team directory also matches the job-role name, inside the team scope only.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');

describeIfDb('core.shift_party / core.shift_staff_role: RLS, WITH CHECK and guard triggers (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let w: SeededWorkspace; // workspace A
  let sibling: { id: string; owner: string }; // workspace B, same organisation
  let foreign: SeededWorkspace; // another organisation
  const shiftId = randomUUID();
  const staffId = randomUUID();
  const roleId = randomUUID();

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    w = await seedWorkspace(admin, `rpr-a-${SFX}`);
    foreign = await seedWorkspace(admin, `rpr-f-${SFX}`);
    const [owner] = (
      await admin.query(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'RPR', 'Sibling', 'active') RETURNING id`, [
        w.org,
        `rpr-b-${SFX}@s2.invalid`,
      ])
    ).rows;
    const [ws] = (
      await admin.query(
        `INSERT INTO core.manager_workspace(organisation_id, owner_user_id, name, subdomain, status, schema_status) VALUES ($1, $2, $3::text, $3::text, 'active', 'CREATING') RETURNING id`,
        [w.org, owner.id, `rpr-b-${SFX}`],
      )
    ).rows;
    sibling = { id: ws.id, owner: owner.id };
    // The rows under test, written by the superuser fixture connection (the guard lets superusers through).
    await admin.query(`INSERT INTO core.shift_party (shift_id, organisation_id, workspace_id, party_name, created_by) VALUES ($1, $2, $3, 'Winter reception', $4)`, [
      shiftId,
      w.org,
      w.id,
      w.owner,
    ]);
    await admin.query(
      `INSERT INTO core.shift_staff_role (shift_id, staff_profile_id, organisation_id, workspace_id, job_role_id, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
      [shiftId, staffId, w.org, w.id, roleId, w.owner],
    );
  });

  afterAll(async () => {
    for (const org of [w?.org, foreign?.org]) {
      for (const table of ['shift_staff_role', 'shift_party']) await admin?.query(`DELETE FROM core.${table} WHERE organisation_id = $1`, [org]).catch(() => undefined);
    }
    await app?.end();
    await admin?.end();
  });

  /** As the runtime login inside a transaction that is always rolled back; `bind` = the tenant GUCs, or none at all. */
  const asTenant = async <T>(bind: { org: string; ws: string; uid: string } | null, fn: () => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      if (bind) {
        await app.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [
          bind.org,
          bind.ws,
          bind.uid,
        ]);
      }
      return await fn();
    } finally {
      await app.query('ROLLBACK');
    }
  };
  const A = () => ({ org: w.org, ws: w.id, uid: w.owner });
  const B = () => ({ org: w.org, ws: sibling.id, uid: sibling.owner });
  const F = () => ({ org: foreign.org, ws: foreign.id, uid: foreign.owner });
  const count = async (table: string) => Number((await app.query(`SELECT count(*)::int AS n FROM core.${table} WHERE shift_id = $1`, [shiftId])).rows[0].n);
  const stored = async () => ({
    party: (await admin.query(`SELECT party_name FROM core.shift_party WHERE shift_id = $1`, [shiftId])).rows,
    roles: (await admin.query(`SELECT job_role_id FROM core.shift_staff_role WHERE shift_id = $1`, [shiftId])).rows,
  });

  it.each(['shift_party', 'shift_staff_role'])('core.%s: zero rows with no tenant context bound (the rows exist)', async (table) => {
    expect(Number((await admin.query(`SELECT count(*)::int AS n FROM core.${table} WHERE shift_id = $1`, [shiftId])).rows[0].n)).toBe(1);
    expect(await asTenant(null, () => count(table))).toBe(0);
    expect(await asTenant(null, async () => Number((await app.query(`SELECT count(*)::int AS n FROM core.${table}`)).rows[0].n))).toBe(0);
  });

  it.each(['shift_party', 'shift_staff_role'])('core.%s: visible to its own workspace only (another workspace or organisation reads nothing)', async (table) => {
    expect(await asTenant(A(), () => count(table))).toBe(1);
    expect(await asTenant(B(), () => count(table))).toBe(0);
    expect(await asTenant(F(), () => count(table))).toBe(0);
  });

  it('WITH CHECK: another workspace, another organisation or another author is refused (42501); the own tenant inserts', async () => {
    const party = (org: string, ws: string, by: string) =>
      app.query(`INSERT INTO core.shift_party (shift_id, organisation_id, workspace_id, party_name, created_by) VALUES ($1, $2, $3, 'X', $4)`, [randomUUID(), org, ws, by]);
    const role = (org: string, ws: string, by: string) =>
      app.query(
        `INSERT INTO core.shift_staff_role (shift_id, staff_profile_id, organisation_id, workspace_id, job_role_id, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), randomUUID(), org, ws, randomUUID(), by],
      );
    for (const write of [party, role]) {
      expect(await asTenant(A(), () => code(write(w.org, sibling.id, w.owner)))).toBe('42501');
      expect(await asTenant(A(), () => code(write(foreign.org, foreign.id, w.owner)))).toBe('42501');
      expect(await asTenant(A(), () => code(write(w.org, w.id, sibling.owner)))).toBe('42501');
      expect(await asTenant(null, () => code(write(w.org, w.id, w.owner)))).toBe('42501');
      expect(await asTenant(A(), () => code(write(w.org, w.id, w.owner)))).toBe('ok');
    }
  });

  it('party_name must be trimmed and 1..200 characters (23514)', async () => {
    const party = (name: string) =>
      app.query(`INSERT INTO core.shift_party (shift_id, organisation_id, workspace_id, party_name, created_by) VALUES ($1, $2, $3, $4, $5)`, [randomUUID(), w.org, w.id, name, w.owner]);
    for (const bad of [' padded', 'padded ', '']) expect(await asTenant(A(), () => code(party(bad)))).toBe('23514');
    expect(await asTenant(A(), () => code(party('p'.repeat(201))))).toBe('22001');
  });

  it.each([
    ['UPDATE core.shift_party', `UPDATE core.shift_party SET party_name = 'Rewritten' WHERE shift_id = $1`],
    ['DELETE core.shift_party', `DELETE FROM core.shift_party WHERE shift_id = $1`],
    ['UPDATE core.shift_party (no row)', `UPDATE core.shift_party SET party_name = 'Rewritten' WHERE shift_id = $1 AND false`],
    ['UPDATE core.shift_staff_role', `UPDATE core.shift_staff_role SET job_role_id = gen_random_uuid() WHERE shift_id = $1`],
  ])('%s is refused with 42501 for the runtime login, even in its own tenant', async (_label, sql) => {
    expect(await asTenant(A(), () => code(app.query(sql, [shiftId])))).toBe('42501');
    expect(await stored()).toEqual({ party: [{ party_name: 'Winter reception' }], roles: [{ job_role_id: roleId }] });
  });

  it.each(['shift_party', 'shift_staff_role'])('TRUNCATE core.%s is refused with 42501 for the runtime login', async (table) => {
    expect(await asTenant(A(), () => code(app.query(`TRUNCATE core.${table}`)))).toBe('42501');
    expect(await asTenant(null, () => code(app.query(`TRUNCATE core.${table}`)))).toBe('42501');
    expect((await stored()).party).toHaveLength(1);
  });

  it('DELETE core.shift_staff_role: another workspace or organisation deletes nothing; the own tenant can (request edits)', async () => {
    const del = () => app.query(`DELETE FROM core.shift_staff_role WHERE shift_id = $1`, [shiftId]);
    expect(await asTenant(B(), async () => (await del()).rowCount)).toBe(0);
    expect(await asTenant(F(), async () => (await del()).rowCount)).toBe(0);
    expect(await asTenant(null, async () => (await del()).rowCount)).toBe(0);
    expect(await asTenant(A(), async () => (await del()).rowCount)).toBe(1); // rolled back
    expect((await stored()).roles).toEqual([{ job_role_id: roleId }]);
  });
});

describeIfDb('Venue Manager request roles, party name and per-person rates (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let admin: DataSource;
  let factory: TestIdentityFactory;
  let tenantContext: TenantContextService;
  let scheduling: SchedulingService;
  let venues: VenueService;
  let offers: OfferService;

  let a: TestIdentity; // workspace owner
  let other: TestIdentity; // manager of another organisation
  let sibling: TestIdentity; // manager of ANOTHER workspace of the same organisation
  let vm: TestIdentity; // Venue Manager of `venueId`
  let staff: TestIdentity; // on the Venue Manager's team
  let teammate: TestIdentity; // also on the Venue Manager's team (multi-person requests)
  let outsider: TestIdentity; // same workspace, NOT on the team
  let ctxA: AuthContext;
  let venueId: string;
  let unassignedVenueId: string;
  let otherOrgVenueId: string;
  let tokenA: string;
  let vmToken: string;
  let staffToken: string;

  const ctxOf = (id: TestIdentity): AuthContext => ({ organisationId: id.organisationId, workspaceId: id.workspaceId, userId: id.userId, role: '' });
  const http = () => request(app.getHttpServer());
  const asVm = (path: string) => http().post(path).set('Authorization', `Bearer ${vmToken}`);
  const createRole = (body: Record<string, unknown>, token = vmToken) =>
    http().post('/rest/v1/shifts/request/roles').set('Authorization', `Bearer ${token}`).send(body);
  const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
  let requestDay = 4;
  const window = () => {
    const startsAt = new Date(Date.now() + requestDay++ * 86_400_000);
    return { startsAt: startsAt.toISOString(), endsAt: new Date(startsAt.getTime() + 5 * 3_600_000).toISOString() };
  };
  const jobRoleTable = async () => siblingTable(await businessTableOf(admin, 'venue', venueId), 'job_role');
  const rolesNamed = async (name: string) =>
    (await admin.query(`SELECT id, created_by, default_rate_pence FROM ${await jobRoleTable()} WHERE workspace_id = $1 AND lower(name) = lower($2)`, [a.workspaceId, name])) as Array<{
      id: string;
      created_by: string;
      default_rate_pence: string;
    }>;
  const seatOf = async (shiftId: string, staffProfileId: string) =>
    (
      await admin.query(
        `SELECT status, pay_rate_snapshot_pence FROM ${siblingTable(await businessTableOf(admin, 'shift', shiftId), 'shift_assignment')} WHERE shift_id = $1 AND staff_profile_id = $2`,
        [shiftId, staffProfileId],
      )
    )[0] as { status: string; pay_rate_snapshot_pence: string } | undefined;

  const bumpSecurityVersion = (identity: TestIdentity) => admin.query(`UPDATE core."user" SET security_version = security_version + 1 WHERE id = $1`, [identity.userId]);
  async function withRevoked<T>(identity: TestIdentity, flag: PermissionFlagType, fn: () => Promise<T>): Promise<T> {
    const inserted = (await admin.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect)
       SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = $3 RETURNING user_id`,
      [identity.userId, identity.organisationId, flag],
    )) as unknown[];
    if (inserted.length !== 1) throw new Error(`test setup: permission ${flag} is not in the catalogue`);
    await bumpSecurityVersion(identity);
    try {
      return await fn();
    } finally {
      await admin.query(`DELETE FROM core.user_permission_override WHERE user_id = $1 AND permission_id = (SELECT id FROM core.permission WHERE key = $2)`, [identity.userId, flag]);
      await bumpSecurityVersion(identity);
    }
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    admin = createAdminDataSource();
    await admin.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource: admin, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    scheduling = moduleRef.get(SchedulingService);
    venues = moduleRef.get(VenueService);
    offers = moduleRef.get(OfferService);

    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'rpr' });
    a = seeded.managers[0]!;
    ctxA = ctxOf(a);
    other = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'rpr-other' })).managers[0]!;
    sibling = await factory.createInternalManager(seeded.organisation, { permissions: 'production', workspace: true, label: 'rpr-sib' });
    if (!sibling.workspaceId || sibling.workspaceId === a.workspaceId) throw new Error('test setup: the sibling manager needs its own workspace');
    venueId = (await venues.create(ctxA, { name: `RPR Venue ${SFX}`, type: 'hotel' } as never)).id;
    unassignedVenueId = (await venues.create(ctxA, { name: `RPR Other Venue ${SFX}`, type: 'hotel' } as never)).id;
    otherOrgVenueId = (await venues.create(ctxOf(other), { name: `RPR Foreign Venue ${SFX}`, type: 'hotel' } as never)).id;
    vm = await factory.createVenueManager(seeded.organisation, { owner: a, venueIds: [venueId], label: 'rpr-vm' });
    staff = await factory.createStaff(seeded.organisation, { owner: a, label: 'rpr-staff' });
    outsider = await factory.createStaff(seeded.organisation, { owner: a, label: 'rpr-outsider' });
    teammate = await factory.createStaff(seeded.organisation, { owner: a, label: 'rpr-teammate' });
    for (const s of [staff, outsider, teammate]) {
      await admin.query(`UPDATE ${await businessTableOf(admin, 'staff_profile', s.profileId)} SET employment_status = $2 WHERE id = $1`, [s.profileId, EmploymentStatus.ACTIVE]);
    }
    tokenA = await factory.login(a);
    vmToken = await factory.login(vm);
    staffToken = await factory.login(staff);
    await http()
      .post(`/rest/v1/venue-managers/${vm.profileId}/staff`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ staffProfileIds: [staff.profileId, teammate.profileId] })
      .expect(201);
  });

  afterAll(async () => {
    await app?.close();
    await admin?.destroy();
  });

  // ------------------------------------------------------------------------------------------------ POST /shifts/request/roles

  it('a Venue Manager creates a name-only role in the session workspace, owned by the workspace owner, audited', async () => {
    const name = `Bartender ${SFX}`;
    const res = await createRole({ venueId, name: `  ${name}  ` }).expect(201);
    expect(res.body).toMatchObject({ name, workspaceId: a.workspaceId });
    // Stored as the owner's role at a 0 default (rolesNamed below), but the Venue Manager gets the pay-free projection
    // (review I1, F2): no created_by, no default rate, no organisation id.
    expect(res.body).not.toHaveProperty('createdBy');
    expect(res.body).not.toHaveProperty('defaultRatePence');
    expect(res.body).not.toHaveProperty('organisationId');
    expect(await rolesNamed(name)).toEqual([{ id: res.body.id, created_by: a.userId, default_rate_pence: '0' }]);
    const audit = (await admin.query(`SELECT actor_user_id, metadata FROM core.audit_log WHERE organisation_id = $1 AND action = 'job_role.created' AND entity_id = $2`, [
      a.organisationId,
      res.body.id,
    ])) as Array<{ actor_user_id: string; metadata: Record<string, unknown> }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: vm.userId, metadata: { name, source: 'venue_manager_request', venueId } });
    // The workspace owner's console catalogue lists it (created_by = the owner).
    const list = (await http().get('/rest/v1/job-roles').set('Authorization', `Bearer ${tokenA}`).expect(200)).body;
    expect((Array.isArray(list) ? list : list.data).map((r: { id: string }) => r.id)).toContain(res.body.id);
  });

  it('a case-insensitive duplicate is a 409, also when two creates race; exactly one role exists', async () => {
    const name = `Runner ${SFX}`;
    await createRole({ venueId, name }).expect(201);
    await createRole({ venueId, name: ` ${name.toUpperCase()} ` }).expect(409);
    const raced = `Host ${SFX}`;
    const results = await Promise.all([createRole({ venueId, name: raced }), createRole({ venueId, name: raced.toLowerCase() }), createRole({ venueId, name: raced.toUpperCase() })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await rolesNamed(raced)).toHaveLength(1);
  });

  it('a console create and a Venue Manager create of the same name race: one role, the other 409 (shared name lock, F5)', async () => {
    const name = `Steward ${SFX}`;
    const [consoleRes, vmRes] = await Promise.all([
      http().post('/rest/v1/job-roles').set('Authorization', `Bearer ${tokenA}`).send({ name, defaultRatePence: 1500 }),
      createRole({ venueId, name }),
    ]);
    expect([consoleRes.status, vmRes.status].sort()).toEqual([201, 409]);
    expect(await rolesNamed(name)).toHaveLength(1);
  });

  it('F5, deterministic: a Venue Manager create of "host" WAITS on a console-side transaction holding the name lock for "Host", then is a 409', async () => {
    const name = `Hostess ${SFX}`;
    const variant = ` ${name.toLowerCase()} `;
    const holder = admin.createQueryRunner();
    await holder.connect();
    let settled = false;
    let pending: Promise<request.Response> | undefined;
    try {
      await holder.startTransaction();
      // Exactly what the console's createJobRole takes, then its insert — still uncommitted.
      await holder.query(ROLE_NAME_LOCK_SQL, [a.workspaceId, name]);
      await holder.query(`INSERT INTO ${await jobRoleTable()} (organisation_id, workspace_id, name, default_rate_pence, created_by) VALUES ($1, $2, $3, 1500, $4)`, [
        a.organisationId,
        a.workspaceId,
        name,
        a.userId,
      ]);
      pending = createRole({ venueId, name: variant }).then((r) => {
        settled = true;
        return r;
      });
      // The Venue Manager's transaction is BLOCKED on the shared name lock (a waiting advisory lock), not answered.
      let waiting = 0;
      for (let i = 0; i < 100 && waiting === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
        waiting = Number(
          (
            (await admin.query(
              `SELECT count(*)::int AS n FROM pg_locks
                WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
                  AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('request-role:' || $1 || ':' || lower(btrim($2)), 0)`,
              [a.workspaceId, variant],
            )) as Array<{ n: number }>
          )[0]!.n,
        );
      }
      expect(waiting).toBeGreaterThan(0);
      expect(settled).toBe(false);
      await holder.commitTransaction();
    } catch (e) {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      throw e;
    } finally {
      await holder.release();
    }
    const res = await pending!;
    // Without the shared lock the case-insensitive read would have run before the commit and created "hostess …" (201).
    expect(res.status).toBe(409);
    expect(await rolesNamed(name)).toHaveLength(1);
  });

  it('404 for a venue the Venue Manager is not assigned to, another organisation\'s venue or an unknown id; nothing is written', async () => {
    const name = `Porter ${SFX}`;
    for (const id of [unassignedVenueId, otherOrgVenueId, randomUUID()]) await createRole({ venueId: id, name }).expect(404);
    expect(await rolesNamed(name)).toEqual([]);
  });

  it('400 for a forged rate, organisationId, workspaceId or createdBy, a blank or overlong name; nothing is written', async () => {
    const name = `Cloakroom ${SFX}`;
    for (const forged of [{ defaultRatePence: 2500 }, { organisationId: other.organisationId }, { workspaceId: other.workspaceId }, { createdBy: vm.userId }]) {
      await createRole({ venueId, name, ...forged }).expect(400);
    }
    await createRole({ venueId, name: '   ' }).expect(400);
    await createRole({ venueId, name: 'n'.repeat(256) }).expect(400);
    expect(await rolesNamed(name)).toEqual([]);
  });

  it('403 for a staff session, for a manager-web session (Venue Managers only, checked in the service) and for a revoked flag', async () => {
    const name = `Sommelier ${SFX}`;
    await createRole({ venueId, name }, staffToken).expect(403);
    await createRole({ venueId, name }, tokenA).expect(403);
    await expect(scheduling.createRequestRole(ctxA, { venueId, name })).rejects.toMatchObject({ status: 403 });
    await withRevoked(vm, PermissionFlag.STAFFING_REQUEST_CREATE, async () => {
      // A fresh sign-in after the revocation (the security-version bump ends the earlier session): the guard refuses.
      await createRole({ venueId, name }, await factory.login(vm)).expect(403);
      await expect(scheduling.createRequestRole(ctxOf(vm), { venueId, name })).rejects.toMatchObject({ status: 403 });
    });
    vmToken = await factory.login(vm); // the bumps above may have ended the earlier session
    expect(await rolesNamed(name)).toEqual([]);
  });

  // ------------------------------------------------------------------------------------------------ request, send, confirm

  it('party name and a per-person role are stored with the request; the person is priced with their own role at send and confirmation, never repriced', async () => {
    const shiftRole = await scheduling.createJobRole(ctxA, { name: `Waiter ${SFX}`, defaultRatePence: 1500 } as never);
    const personRole = (await createRole({ venueId, name: `Mixologist ${SFX}` }).expect(201)).body as { id: string; name: string };
    const venueRate = await venues.createRoleRate(ctxA, venueId, { jobRoleId: personRole.id, payRatePence: 2100, effectiveFrom: day(-30) });
    const time = window();
    const res = await asVm('/rest/v1/shifts/request')
      .send({
        venueId, jobRoleId: shiftRole.id, partyName: '  Winter party  ', ...time, staffRequired: 1, staffProfileIds: [staff.profileId],
        staffAssignments: [{ staffProfileId: staff.profileId, jobRoleId: personRole.id, ...time }],
      })
      .expect(201);
    const shiftId = res.body.id as string;
    expect(await admin.query(`SELECT party_name, workspace_id, created_by FROM core.shift_party WHERE shift_id = $1`, [shiftId])).toEqual([
      { party_name: 'Winter party', workspace_id: a.workspaceId, created_by: vm.userId },
    ]);
    expect(await admin.query(`SELECT staff_profile_id, job_role_id, created_by FROM core.shift_staff_role WHERE shift_id = $1`, [shiftId])).toEqual([
      { staff_profile_id: staff.profileId, job_role_id: personRole.id, created_by: vm.userId },
    ]);
    const sent = (await http().get(`/rest/v1/shifts/sent/${shiftId}`).set('Authorization', `Bearer ${vmToken}`).expect(200)).body;
    expect(sent.partyName).toBe('Winter party');
    expect(sent.requestedStaff).toEqual([expect.objectContaining({ staffProfileId: staff.profileId, jobRoleId: personRole.id, roleName: personRole.name })]);
    expect(sent.requestedStaff[0]).not.toHaveProperty('email');

    const approved = await offers.approveShiftRequest(ctxA, shiftId, {});
    const offerId = approved.results.find((r) => r.staffProfileId === staff.profileId)?.offerId;
    expect(offerId).toBeDefined();
    expect(await seatOf(shiftId, staff.profileId!)).toEqual({ status: 'offered', pay_rate_snapshot_pence: '2100' });
    await offers.staffAccept(ctxOf(staff), offerId!);
    await offers.managerConfirm(ctxA, offerId!);
    expect(await seatOf(shiftId, staff.profileId!)).toEqual({ status: 'confirmed', pay_rate_snapshot_pence: '2100' });
    // A later rate change never reprices confirmed work.
    await admin.query(`UPDATE ${siblingTable(await businessTableOf(admin, 'venue', venueId), 'venue_role_rate')} SET pay_rate_pence = 9999 WHERE id = $1`, [venueRate.id]);
    expect(await seatOf(shiftId, staff.profileId!)).toEqual({ status: 'confirmed', pay_rate_snapshot_pence: '2100' });
  });

  it('the approver sees each person\'s role and resolved rate; offer.sent / offer.confirmed audit it; approved requests keep their roles; a later role-row delete never reprices (F2, F3)', async () => {
    const shiftRole = await scheduling.createJobRole(ctxA, { name: `Server ${SFX}`, defaultRatePence: 1500 } as never);
    const pricier = (await createRole({ venueId, name: `Head Bartender ${SFX}` }).expect(201)).body as { id: string; name: string };
    await venues.createRoleRate(ctxA, venueId, { jobRoleId: pricier.id, payRatePence: 2600, effectiveFrom: day(-30) });
    const time = window();
    const shiftId = (
      await asVm('/rest/v1/shifts/request')
        .send({
          venueId, jobRoleId: shiftRole.id, ...time, staffRequired: 1, staffProfileIds: [staff.profileId],
          staffAssignments: [{ staffProfileId: staff.profileId, jobRoleId: pricier.id, ...time }],
        })
        .expect(201)
    ).body.id as string;

    // The approver (owner scope, pay rates visible) sees the role AND the price it sets, before approving.
    const requested = (await http().get(`/rest/v1/shifts/${shiftId}/requested-staff`).set('Authorization', `Bearer ${tokenA}`).expect(200)).body as Array<Record<string, unknown>>;
    expect(requested).toEqual([expect.objectContaining({ staffProfileId: staff.profileId, jobRoleId: pricier.id, roleName: pricier.name, roleDiffersFromShift: true, payRatePence: 2600 })]);
    // The Venue Manager never gets a rate (sent-shift view; the requested-staff read too, if their role can open it).
    const sent = (await http().get(`/rest/v1/shifts/sent/${shiftId}`).set('Authorization', `Bearer ${vmToken}`).expect(200)).body;
    expect(sent.requestedStaff[0]).not.toHaveProperty('payRatePence');
    const vmRead = await http().get(`/rest/v1/shifts/${shiftId}/requested-staff`).set('Authorization', `Bearer ${vmToken}`);
    if (vmRead.status === 200) for (const row of vmRead.body as Array<Record<string, unknown>>) expect(row).not.toHaveProperty('payRatePence');
    else expect([403, 404]).toContain(vmRead.status);

    const approved = await offers.approveShiftRequest(ctxA, shiftId, {});
    const offerId = approved.results.find((r) => r.staffProfileId === staff.profileId)?.offerId;
    expect(offerId).toBeDefined();
    // F3: once approved the recipient list is no longer editable: 409, and the person's role row is kept.
    await http().delete(`/rest/v1/shifts/${shiftId}/requested-staff/${staff.profileId}`).set('Authorization', `Bearer ${tokenA}`).expect(409);
    await expect(scheduling.removeRequestedStaff(ctxA, shiftId, staff.profileId!)).rejects.toMatchObject({ status: 409 });
    const roleRow = () => admin.query(`SELECT job_role_id FROM core.shift_staff_role WHERE shift_id = $1 AND staff_profile_id = $2`, [shiftId, staff.profileId]);
    expect(await roleRow()).toEqual([{ job_role_id: pricier.id }]);

    await offers.staffAccept(ctxOf(staff), offerId!);
    await offers.managerConfirm(ctxA, offerId!);
    const auditOf = async (action: string) =>
      (await admin.query(`SELECT metadata FROM core.audit_log WHERE organisation_id = $1 AND action = $2 AND entity_type = 'offer' AND entity_id = $3`, [a.organisationId, action, offerId])) as Array<{
        metadata: Record<string, unknown>;
      }>;
    for (const action of ['offer.sent', 'offer.confirmed']) {
      const rows = await auditOf(action);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.metadata).toMatchObject({ effectiveJobRoleId: pricier.id, payRateSnapshotPence: 2600 });
    }

    // F3: an admin deleting the role row AFTER confirmation flips only the label; the frozen pay stands.
    const seat = (
      await admin.query(`SELECT id FROM ${siblingTable(await businessTableOf(admin, 'shift', shiftId), 'shift_assignment')} WHERE shift_id = $1 AND staff_profile_id = $2`, [
        shiftId,
        staff.profileId,
      ])
    )[0] as { id: string };
    const attendanceTable = siblingTable(await businessTableOf(admin, 'shift', shiftId), 'attendance');
    await admin.query(
      `INSERT INTO ${attendanceTable} (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status, worked_minutes, earned_pence)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'clocked_out', 300, 13000)`,
      [a.organisationId, a.workspaceId, seat.id, shiftId, staff.profileId, time.startsAt, time.endsAt],
    );
    await admin.query(`DELETE FROM core.shift_staff_role WHERE shift_id = $1 AND staff_profile_id = $2`, [shiftId, staff.profileId]);
    expect(await roleRow()).toEqual([]);
    expect(await seatOf(shiftId, staff.profileId!)).toEqual({ status: 'confirmed', pay_rate_snapshot_pence: '2600' });
    expect(await admin.query(`SELECT earned_pence FROM ${attendanceTable} WHERE shift_assignment_id = $1`, [seat.id])).toEqual([{ earned_pence: '13000' }]);
    // The offer summary of a confirmed seat shows the frozen snapshot, not the shift's 1500 the role-less seat would fall back to.
    const summary = await offers.getBatch(ctxA, approved.batchId);
    expect(summary.recipients.find((r) => r.id === offerId)?.payRatePence).toBe(2600);
  });

  it('a per-person role from a sibling workspace of the same organisation is a 404 and writes nothing', async () => {
    const shiftRole = await scheduling.createJobRole(ctxA, { name: `Cook ${SFX}`, defaultRatePence: 1500 } as never);
    const siblingRole = await scheduling.createJobRole(ctxOf(sibling), { name: `Sibling ${SFX}`, defaultRatePence: 1500 } as never);
    const time = window();
    await asVm('/rest/v1/shifts/request')
      .send({
        venueId, jobRoleId: shiftRole.id, partyName: 'Sibling never stored', ...time, staffRequired: 1, staffProfileIds: [staff.profileId],
        staffAssignments: [{ staffProfileId: staff.profileId, jobRoleId: siblingRole.id, ...time }],
      })
      .expect(404);
    expect(await admin.query(`SELECT 1 FROM core.shift_party WHERE party_name = 'Sibling never stored' AND organisation_id = $1`, [a.organisationId])).toEqual([]);
    expect(await admin.query(`SELECT 1 FROM core.shift_staff_role WHERE job_role_id = $1`, [siblingRole.id])).toEqual([]);
  });

  it('the bulk-send and create-and-send routes refuse staffAssignments[].jobRoleId (400) and create no assignment (F1)', async () => {
    const shiftRole = await scheduling.createJobRole(ctxA, { name: `Usher ${SFX}`, defaultRatePence: 1500 } as never);
    const otherRole = await scheduling.createJobRole(ctxA, { name: `Usher Lead ${SFX}`, defaultRatePence: 2500 } as never);
    const assignmentsOf = async () =>
      Number(
        (
          (await admin.query(`SELECT count(*)::int AS n FROM ${siblingTable(await businessTableOf(admin, 'venue', venueId), 'shift_assignment')} WHERE staff_profile_id = $1`, [
            staff.profileId,
          ])) as Array<{ n: number }>
        )[0]!.n,
      );
    const before = await assignmentsOf();

    const time = window();
    const pendingShiftId = (
      await asVm('/rest/v1/shifts/request').send({ venueId, jobRoleId: shiftRole.id, ...time, staffRequired: 1, staffProfileIds: [staff.profileId] }).expect(201)
    ).body.id as string;
    const bulk = await http()
      .post(`/rest/v1/shifts/${pendingShiftId}/offers/bulk`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ staffProfileIds: [staff.profileId], staffAssignments: [{ staffProfileId: staff.profileId, jobRoleId: otherRole.id, ...time }] })
      .expect(400);
    expect(JSON.stringify(bulk.body)).toContain('jobRoleId');

    const later = window();
    const withOffers = await http()
      .post('/rest/v1/shifts/with-offers')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        venueId, jobRoleId: shiftRole.id, ...later, requiredCount: 1, staffProfileIds: [staff.profileId],
        staffAssignments: [{ staffProfileId: staff.profileId, jobRoleId: otherRole.id, ...later }],
      })
      .expect(400);
    expect(JSON.stringify(withOffers.body)).toContain('jobRoleId');

    // Layer 2: an internal caller (no ValidationPipe) is refused by the service too.
    await expect(
      offers.sendBulk(ctxA, pendingShiftId, { staffProfileIds: [staff.profileId!], staffAssignments: [{ staffProfileId: staff.profileId, jobRoleId: otherRole.id, ...time }] } as never),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      offers.createShiftAndSend(ctxA, { venueId, jobRoleId: shiftRole.id, ...later, staffProfileIds: [staff.profileId!], staffAssignments: [{ staffProfileId: staff.profileId, jobRoleId: otherRole.id, ...later }] } as never),
    ).rejects.toMatchObject({ status: 400 });
    expect(await assignmentsOf()).toBe(before);
  });

  it('a per-person role of another organisation is a 404 and writes nothing', async () => {
    const shiftRole = await scheduling.createJobRole(ctxA, { name: `Chef ${SFX}`, defaultRatePence: 1500 } as never);
    const foreignRole = await scheduling.createJobRole(ctxOf(other), { name: `Foreign ${SFX}`, defaultRatePence: 1500 } as never);
    const time = window();
    await asVm('/rest/v1/shifts/request')
      .send({
        venueId, jobRoleId: shiftRole.id, partyName: 'Never stored', ...time, staffRequired: 1, staffProfileIds: [staff.profileId],
        staffAssignments: [{ staffProfileId: staff.profileId, jobRoleId: foreignRole.id, ...time }],
      })
      .expect(404);
    expect(await admin.query(`SELECT 1 FROM core.shift_party WHERE party_name = 'Never stored' AND organisation_id = $1`, [a.organisationId])).toEqual([]);
  });

  it('owner decision 102.1 (b): a Venue Manager naming a role they just created (default 0) for one person is refused at SUBMISSION (409 REQUEST_ROLE_UNPRICED); nothing is written', async () => {
    const shiftRole = await scheduling.createJobRole(ctxA, { name: `Busser ${SFX}`, defaultRatePence: 1500 } as never);
    const unpriced = (await createRole({ venueId, name: `Unpriced at submit ${SFX}` }).expect(201)).body as { id: string };
    expect(await admin.query(`SELECT default_rate_pence FROM ${await jobRoleTable()} WHERE id = $1`, [unpriced.id])).toEqual([{ default_rate_pence: '0' }]);
    const time = window();
    const refused = await asVm('/rest/v1/shifts/request')
      .send({
        venueId, jobRoleId: shiftRole.id, ...time, staffRequired: 2, staffProfileIds: [staff.profileId, teammate.profileId],
        staffAssignments: [{ staffProfileId: staff.profileId, jobRoleId: unpriced.id, ...time }],
      })
      .expect(409);
    expect(refused.body.code).toBe('REQUEST_ROLE_UNPRICED');
    expect(refused.body.message).toContain(`Unpriced at submit ${SFX}`);
    // No request shift with the shift role, no request staff, no per-person role row and no submission audit for it.
    expect(await admin.query(`SELECT count(*)::int AS n FROM core.shift_staff_role WHERE job_role_id = $1`, [unpriced.id])).toEqual([{ n: 0 }]);
    expect(await admin.query(`SELECT count(*)::int AS n FROM ${siblingTable(await jobRoleTable(), 'shift')} WHERE job_role_id = $1`, [shiftRole.id])).toEqual([{ n: 0 }]);
    expect(
      await admin.query(
        `SELECT count(*)::int AS n FROM ${siblingTable(await jobRoleTable(), 'shift_request_staff')} rs JOIN ${siblingTable(await jobRoleTable(), 'shift')} s ON s.id = rs.shift_id WHERE s.job_role_id = $1`,
        [shiftRole.id],
      ),
    ).toEqual([{ n: 0 }]);
    expect(
      await admin.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE organisation_id = $1 AND action = 'shift.request_submitted' AND metadata->>'jobRoleId' = $2`, [
        a.organisationId,
        shiftRole.id,
      ]),
    ).toEqual([{ n: 0 }]);
  });

  it('owner decision 39 on the per-person path (review F3), defence in depth: a per-person role priced at submission whose rate is removed before approval is refused REQUEST_ROLE_UNPRICED at approval with no seat and no offer, and the others are still sent', async () => {
    const shiftRole = await scheduling.createJobRole(ctxA, { name: `Barback ${SFX}`, defaultRatePence: 1500 } as never);
    const unpriced = (await createRole({ venueId, name: `Unpriced ${SFX}` }).expect(201)).body as { id: string };
    // A manager prices the new role, the Venue Manager submits, then the rate is taken away again before approval.
    await admin.query(`UPDATE ${await jobRoleTable()} SET default_rate_pence = 1600 WHERE id = $1`, [unpriced.id]);
    const time = window();
    const shiftId = (
      await asVm('/rest/v1/shifts/request')
        .send({
          venueId, jobRoleId: shiftRole.id, ...time, staffRequired: 2, staffProfileIds: [staff.profileId, teammate.profileId],
          staffAssignments: [{ staffProfileId: staff.profileId, jobRoleId: unpriced.id, ...time }],
        })
        .expect(201)
    ).body.id as string;
    await admin.query(`UPDATE ${await jobRoleTable()} SET default_rate_pence = 0 WHERE id = $1`, [unpriced.id]);

    const approved = await offers.approveShiftRequest(ctxA, shiftId, {});
    expect(approved.results.find((r) => r.staffProfileId === staff.profileId)).toMatchObject({ ok: false, code: 'REQUEST_ROLE_UNPRICED' });
    expect(approved.results.find((r) => r.staffProfileId === teammate.profileId)).toMatchObject({ ok: true, offerId: expect.any(String) });

    // The refused person's savepoint rolled back: no shift_assignment and no job_offer exist for them on this shift.
    const assignmentTable = siblingTable(await businessTableOf(admin, 'shift', shiftId), 'shift_assignment');
    const offerTable = siblingTable(await businessTableOf(admin, 'shift', shiftId), 'job_offer');
    expect(await seatOf(shiftId, staff.profileId!)).toBeUndefined();
    expect(
      await admin.query(
        `SELECT o.id FROM ${offerTable} o WHERE o.staff_profile_id = $1 AND (o.offer_batch_id = $2 OR o.shift_assignment_id IN (SELECT id FROM ${assignmentTable} WHERE shift_id = $3))`,
        [staff.profileId, approved.batchId, shiftId],
      ),
    ).toEqual([]);
    // The teammate (the shift's own role) was sent at the shift's rate.
    expect(await seatOf(shiftId, teammate.profileId!)).toEqual({ status: 'offered', pay_rate_snapshot_pence: '1500' });
    expect(await admin.query(`SELECT count(*)::int AS n FROM ${offerTable} WHERE staff_profile_id = $1 AND offer_batch_id = $2`, [teammate.profileId, approved.batchId])).toEqual([{ n: 1 }]);
  });

  // ------------------------------------------------------------------------------------------------ team directory

  it('the team directory matches the job-role name, inside the Venue Manager\'s team only', async () => {
    const role = await scheduling.createJobRole(ctxA, { name: `Doorkeeper ${SFX}`, defaultRatePence: 1500 } as never);
    for (const s of [staff, outsider]) {
      await admin.query(`UPDATE ${await businessTableOf(admin, 'staff_profile', s.profileId)} SET job_role_id = $2 WHERE id = $1`, [s.profileId, role.id]);
    }
    const search = async (q: string) =>
      (await http().get('/rest/v1/staff/venue-directory').query({ q }).set('Authorization', `Bearer ${vmToken}`).expect(200)).body as { data: Array<{ id: string }>; total: number };
    const found = await search(`doorkeeper ${SFX}`);
    expect(found.data.map((r) => r.id)).toEqual([staff.profileId]);
    expect((await search(`nobody-${randomUUID().slice(0, 8)}`)).total).toBe(0);
  });

  // Last in this block: it fills the workspace's cap of outstanding unpriced Venue-Manager roles.
  it('F6: the cap of 50 outstanding unpriced Venue-Manager roles is exact under a burst of different names; pricing one frees a slot', async () => {
    const outstanding = async () =>
      Number(
        (
          (await admin.query(
            `SELECT count(*)::int AS n FROM ${await jobRoleTable()} jr
              WHERE jr.workspace_id = $1 AND jr.archived_at IS NULL AND jr.default_rate_pence = 0
                AND NOT EXISTS (SELECT 1 FROM ${siblingTable(await businessTableOf(admin, 'venue', venueId), 'venue_role_rate')} vrr WHERE vrr.job_role_id = jr.id)
                AND EXISTS (SELECT 1 FROM core.audit_log al WHERE al.organisation_id = $2 AND al.entity_type = 'job_role' AND al.entity_id = jr.id
                              AND al.action = 'job_role.created' AND al.metadata->>'source' = 'venue_manager_request')`,
            [a.workspaceId, a.organisationId],
          )) as Array<{ n: number }>
        )[0]!.n,
      );
    const start = await outstanding();
    expect(start).toBeLessThan(45);
    for (let i = start; i < 45; i++) await scheduling.createRequestRole(ctxOf(vm), { venueId, name: `Cap ${SFX} ${i}` });
    expect(await outstanding()).toBe(45);
    // A burst of 10 DIFFERENT names at 45: the per-workspace cap lock makes the cap exact — five created, five refused.
    const burst = await Promise.all(Array.from({ length: 10 }, (_, i) => createRole({ venueId, name: `Burst ${SFX} ${i}` })));
    expect(burst.filter((r) => r.status === 201)).toHaveLength(5);
    const refused = burst.filter((r) => r.status === 409);
    expect(refused).toHaveLength(5);
    for (const r of refused) expect(r.body).toMatchObject({ code: 'REQUEST_ROLE_LIMIT' });
    expect(await outstanding()).toBe(50);
    await createRole({ venueId, name: `Cap ${SFX} overflow` }).expect(409);
    expect(await rolesNamed(`Cap ${SFX} overflow`)).toEqual([]);
    // A manager pricing one of them frees a slot.
    const created = burst.find((r) => r.status === 201)!.body as { id: string };
    await venues.createRoleRate(ctxA, venueId, { jobRoleId: created.id, payRatePence: 1800, effectiveFrom: day(-1) });
    await createRole({ venueId, name: `Cap ${SFX} overflow` }).expect(201);
  });
});
