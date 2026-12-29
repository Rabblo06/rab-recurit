import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ManagerType, UserStatus } from '@rab/shared';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Owner decision H103 (27 Dec 04:15 and 04:30, like Twenty): no one can change someone else's email, and an invitation can
 * only be sent, resent or deleted. Twenty has no such route (user.resolver.ts:785 updateUserEmail changes the signed-in
 * user's own email only; the admin panel has none either).
 *  - The six routes that did it are gone: PATCH /managers/:id/email and /pending-email, the same on /venue-managers and
 *    /staff. Each is now 404, even for a caller who holds every permission the old route needed, and nothing is written.
 *  - A mistyped invitation is fixed by deleting the never-activated invite and inviting again. That path is proven here:
 *    the account is hard-deleted (no history, so nothing a 6-year record needs is touched), the deletion is audited by id
 *    only, and the corrected address (or the same one again) can be invited straight away. An account WITH history is
 *    soft-deleted instead, so its records stay.
 * Real PostgreSQL with RLS, real Redis, real HTTP.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('H103: no one changes another person\'s email; a typo is fixed by delete and re-invite (integration)', () => {
  jest.setTimeout(240_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let organisationId: string;
  let manager: TestIdentity;
  let ceo: TestIdentity;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const freshEmail = (label: string) => `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const userState = async (userId: string) =>
    (await owner.query(`SELECT email, status, security_version::int AS v FROM core."user" WHERE id = $1`, [userId]))[0] as
      | { email: string; status: string; v: number }
      | undefined;
  const emailChangeRows = async (userId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.email_change_request WHERE user_id = $1`, [userId]))[0].n as number;
  const emailAuditRows = async (userId: string) =>
    (
      await owner.query(
        `SELECT count(*)::int AS n FROM core.audit_log
          WHERE target_user_id = $1 AND action IN ('user.email_change_requested', 'user.email_change_confirmed', 'user.invite_pending_email_changed')`,
        [userId],
      )
    )[0].n as number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h103' });
    manager = seeded.managers[0]!;
    organisationId = seeded.organisation.id;
    ceo = await factory.createCeo(seeded.organisation, { permissions: 'production' });
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it('ABUSE: the six "change someone else\'s email" routes are 404 for active and invited targets, and nothing is written', async () => {
    const managerToken = await factory.login(manager);
    const ceoToken = await factory.login(ceo);
    const org = { id: organisationId };
    const staff = await factory.createStaff(org, { owner: manager, label: 'h103s' });
    const invitedStaff = await factory.createStaff(org, { owner: manager, label: 'h103si', status: UserStatus.INVITED });
    const vm = await factory.createVenueManager(org, { owner: manager, label: 'h103v' });
    const internal = await factory.createInternalManager(org, { permissions: 'production', label: 'h103m', workspace: false });

    const cases: Array<{ token: string; password: string; path: string; target: TestIdentity }> = [
      { token: managerToken, password: manager.password, path: `/rest/v1/staff/${staff.profileId}/email`, target: staff },
      { token: managerToken, password: manager.password, path: `/rest/v1/staff/${invitedStaff.profileId}/email`, target: invitedStaff },
      { token: managerToken, password: manager.password, path: `/rest/v1/staff/${invitedStaff.profileId}/pending-email`, target: invitedStaff },
      { token: managerToken, password: manager.password, path: `/rest/v1/venue-managers/${vm.profileId}/email`, target: vm },
      { token: managerToken, password: manager.password, path: `/rest/v1/venue-managers/${vm.profileId}/pending-email`, target: vm },
      { token: ceoToken, password: ceo.password, path: `/rest/v1/managers/${internal.profileId}/email`, target: internal },
      { token: ceoToken, password: ceo.password, path: `/rest/v1/managers/${internal.profileId}/pending-email`, target: internal },
    ];
    for (const c of cases) {
      const before = await userState(c.target.userId);
      const res = await http().patch(c.path).set(bearer(c.token)).send({ email: freshEmail('h103-taken'), currentPassword: c.password });
      expect({ path: c.path, status: res.status }).toEqual({ path: c.path, status: 404 });
      expect(await userState(c.target.userId)).toEqual(before);
      expect(await emailChangeRows(c.target.userId)).toBe(0);
      expect(await emailAuditRows(c.target.userId)).toBe(0);
    }
    // A route that stays on the same resource still answers: the 404s above are the routes being gone, not a broken caller.
    expect((await http().get(`/rest/v1/staff/${staff.profileId}/emails`).set(bearer(managerToken))).status).toBe(200);
  });

  it('a mistyped Staff invitation: delete the never-activated invite (hard delete, audited by id only), then invite again', async () => {
    const token = await factory.login(manager);
    const typo = freshEmail('h103-typo');
    const created = await http().post('/rest/v1/staff').set(bearer(token)).send({ email: typo, firstName: 'Typo', lastName: 'Person' });
    expect(created.status).toBe(201);
    const [{ id: userId }] = await owner.query(`SELECT id FROM core."user" WHERE email = $1`, [typo]);
    const historyBefore = (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE target_user_id = $1`, [userId]))[0].n as number;

    const del = await http().delete(`/rest/v1/staff/${created.body.id}`).set(bearer(token)).send({ currentPassword: manager.password });
    expect(del.status).toBe(204);

    // Hard delete: the account row is gone, not soft-deleted.
    expect(await owner.query(`SELECT 1 FROM core."user" WHERE id = $1`, [userId])).toEqual([]);
    // Audited by the deleting manager, by id only (never the address).
    const deletion = await owner.query(`SELECT actor_user_id, metadata FROM core.audit_log WHERE action = 'user.deleted' AND metadata->>'deletedUserId' = $1`, [userId]);
    expect(deletion).toHaveLength(1);
    expect(deletion[0].actor_user_id).toBe(manager.userId);
    expect(deletion[0].metadata.deletion).toBe('hard');
    expect(JSON.stringify(deletion[0].metadata)).not.toContain(typo);
    // Earlier audit rows about the account are kept unchanged (audit_log is insert-only).
    expect((await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE target_user_id = $1`, [userId]))[0].n).toBe(historyBefore);

    // The corrected address is invited at once, and the mistyped one is free again too.
    expect((await http().post('/rest/v1/staff').set(bearer(token)).send({ email: freshEmail('h103-right'), firstName: 'Right', lastName: 'Person' })).status).toBe(201);
    expect((await http().post('/rest/v1/staff').set(bearer(token)).send({ email: typo, firstName: 'Typo', lastName: 'Again' })).status).toBe(201);
  });

  it('a mistyped Manager invitation: the CEO deletes the never-activated invite (hard delete) and invites again', async () => {
    const token = await factory.login(ceo);
    const typo = freshEmail('h103-mtypo');
    const created = await http().post('/rest/v1/managers').set(bearer(token)).send({ email: typo, firstName: 'Typo', lastName: 'Manager', type: ManagerType.INTERNAL });
    expect(created.status).toBe(201);
    const [{ id: userId }] = await owner.query(`SELECT id FROM core."user" WHERE email = $1`, [typo]);

    const del = await http().delete(`/rest/v1/managers/${created.body.id}`).set(bearer(token)).send({ currentPassword: ceo.password });
    expect(del.status).toBe(204);
    expect(await owner.query(`SELECT 1 FROM core."user" WHERE id = $1`, [userId])).toEqual([]);
    const [deletion] = await owner.query(`SELECT metadata FROM core.audit_log WHERE action = 'user.deleted' AND metadata->>'deletedUserId' = $1`, [userId]);
    expect(deletion.metadata.deletion).toBe('hard');

    const again = await http().post('/rest/v1/managers').set(bearer(token)).send({ email: freshEmail('h103-mright'), firstName: 'Right', lastName: 'Manager', type: ManagerType.INTERNAL });
    expect(again.status).toBe(201);
  });

  it('ABUSE: an account with history is never hard-deleted by that path (soft delete, the records stay)', async () => {
    const token = await factory.login(manager);
    const staff = await factory.createStaff({ id: organisationId }, { owner: manager, label: 'h103hist' });
    await factory.login(staff); // a sign-in is history the retention rule keeps
    const del = await http().delete(`/rest/v1/staff/${staff.profileId}`).set(bearer(token)).send({ currentPassword: manager.password });
    expect(del.status).toBe(204);
    const [row] = await owner.query(`SELECT deleted_at FROM core."user" WHERE id = $1`, [staff.userId]);
    expect(row).toBeDefined();
    expect(row.deleted_at).not.toBeNull();
    const [deletion] = await owner.query(`SELECT metadata FROM core.audit_log WHERE action = 'user.deleted' AND target_user_id = $1 ORDER BY created_at DESC LIMIT 1`, [staff.userId]);
    expect(deletion.metadata.deletion).toBe('soft');
  });
});
