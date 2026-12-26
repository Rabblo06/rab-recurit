import 'reflect-metadata';
import { ManagerType } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { isOrganisationCeoTx } from '../../engine/core-modules/auth/two-factor/organisation-ceo';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Admin sign-in like Twenty, PR 4 — the organisation's "Require two-factor" switch and issued recovery codes, on a real
 * PostgreSQL with RLS and the restricted runtime role (no mocks). Before the TW-2/TW-5 migrations (H68) the stores are
 * the pending ones, so a permitted write answers 503; every DENIAL below is final already and is what this file pins:
 *  - the CEO definition (`isOrganisationCeoTx`, new runtime SQL TW-7): a live CEO profile AND the role key `ceo`, in the
 *    bound organisation — an archived profile, a role-key mismatch and another organisation all answer false;
 *  - `PATCH /workspace/security/two-factor`: a Manager (holds settings.view, role.manage) gets 403 FORBIDDEN; an
 *    undeclared body field (organisationId) is 400; the CEO reaches the store (503 today);
 *  - `GET /workspace/security`: `twoFactorRequired` false everywhere today, `canChangeTwoFactorRequirement` CEO only;
 *  - `POST /members/:userId/two-factor/recovery-code`: a Manager with role.manage gets 403; a CEO targeting another
 *    organisation's member gets 404 (not 403); a member without a factor is 409 MFA_NOT_ENABLED; a body field is 400.
 */
const describeIfDb = integrationTestDatabaseReady() && Boolean(process.env.REDIS_URL) ? describe : describe.skip;

describeIfDb('PR 4: two-factor switch and issued recovery codes (integration)', () => {
  jest.setTimeout(300_000);
  let app: INestApplication;
  let admin: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;
  let orgA: { id: string };
  let orgB: { id: string };
  let ceoA: TestIdentity;
  let managerA: TestIdentity;
  let ceoB: TestIdentity;
  let memberB: TestIdentity;
  let ceoToken: string;
  let managerToken: string;
  const http = () => request(app.getHttpServer());

  const isCeo = (who: { userId: string }, organisationId: string) =>
    tenantContext.runInTenantContext({ organisationId, workspaceId: null, userId: who.userId, role: '' }, (m) => isOrganisationCeoTx(m, who.userId, organisationId));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    admin = createAdminDataSource();
    await admin.initialize();
    tenantContext = moduleRef.get(TenantContextService);
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource: admin, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    orgA = await factory.createOrganisation('pr4a');
    orgB = await factory.createOrganisation('pr4b');
    ceoA = await factory.createInternalManager(orgA, { type: ManagerType.CEO, label: 'pr4-ceo-a' });
    managerA = await factory.createInternalManager(orgA, { label: 'pr4-mgr-a' });
    ceoB = await factory.createInternalManager(orgB, { type: ManagerType.CEO, label: 'pr4-ceo-b' });
    memberB = await factory.createInternalManager(orgB, { label: 'pr4-member-b' });
    ceoToken = await factory.login(ceoA);
    managerToken = await factory.login(managerA);
  });

  afterAll(async () => {
    await app.close();
    await admin.destroy();
  });

  describe('the CEO definition (TW-7)', () => {
    it('a live CEO of the bound organisation is the CEO; a Manager is not', async () => {
      expect(await isCeo(ceoA, orgA.id)).toBe(true);
      expect(await isCeo(managerA, orgA.id)).toBe(false);
    });

    it('ABUSE: a CEO of another organisation is not this organisation’s CEO (its rows are invisible under RLS)', async () => {
      expect(await isCeo(ceoB, orgA.id)).toBe(false);
    });

    it('ABUSE: with no tenant context bound the check answers false (zero rows)', async () => {
      const runtime = app.get(DataSource);
      expect(await isOrganisationCeoTx(runtime.manager, ceoA.userId, orgA.id)).toBe(false);
    });

    it('ABUSE: a role-key mismatch (CEO profile, but the role key is not ceo) is refused', async () => {
      const mismatch = await factory.createInternalManager(orgA, { label: 'pr4-mismatch' });
      await admin.query(`UPDATE core.manager_profile SET type = 'ceo' WHERE user_id = $1`, [mismatch.userId]);
      expect(await isCeo(mismatch, orgA.id)).toBe(false);
    });

    it('ABUSE: an archived CEO profile is refused', async () => {
      const archived = await factory.createInternalManager(orgA, { type: ManagerType.CEO, label: 'pr4-archived' });
      expect(await isCeo(archived, orgA.id)).toBe(true);
      await admin.query(`UPDATE core.manager_profile SET archived_at = now() WHERE user_id = $1`, [archived.userId]);
      expect(await isCeo(archived, orgA.id)).toBe(false);
    });
  });

  describe('PATCH /workspace/security/two-factor (CEO only)', () => {
    it('ABUSE: a Manager holding settings.view and role.manage gets 403 FORBIDDEN', async () => {
      const res = await http().patch('/rest/v1/workspace/security/two-factor').set('Authorization', `Bearer ${managerToken}`).send({ twoFactorRequired: true });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(res.body.message).toMatch(/Only the CEO/);
    });

    it('ABUSE: an organisationId in the body is a 400, never a target', async () => {
      const res = await http().patch('/rest/v1/workspace/security/two-factor').set('Authorization', `Bearer ${ceoToken}`).send({ twoFactorRequired: true, organisationId: orgB.id });
      expect(res.status).toBe(400);
    });

    it('the CEO reaches the store: 503 TWO_FACTOR_SETTING_UNAVAILABLE until TW-2, and nothing is audited', async () => {
      const res = await http().patch('/rest/v1/workspace/security/two-factor').set('Authorization', `Bearer ${ceoToken}`).send({ twoFactorRequired: true });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('TWO_FACTOR_SETTING_UNAVAILABLE');
      const rows = await admin.query(`SELECT 1 FROM core.audit_log WHERE organisation_id = $1 AND action = 'organisation.two_factor_requirement_changed'`, [orgA.id]);
      expect(rows).toHaveLength(0);
    });

    it('GET /workspace/security: twoFactorRequired false today; canChangeTwoFactorRequirement for the CEO only', async () => {
      const asCeo = await http().get('/rest/v1/workspace/security').set('Authorization', `Bearer ${ceoToken}`);
      const asManager = await http().get('/rest/v1/workspace/security').set('Authorization', `Bearer ${managerToken}`);
      expect(asCeo.status).toBe(200);
      expect(asCeo.body).toMatchObject({ twoFactorRequired: false, canChangeTwoFactorRequirement: true });
      expect(asManager.body).toMatchObject({ twoFactorRequired: false, canChangeTwoFactorRequirement: false });
      expect(asCeo.body.password).toEqual(expect.objectContaining({ organisationEnabled: expect.any(Boolean) }));
    });
  });

  describe('POST /members/:userId/two-factor/recovery-code (CEO only, own organisation)', () => {
    const issue = (token: string, userId: string, body: Record<string, unknown> = {}) =>
      http().post(`/rest/v1/members/${userId}/two-factor/recovery-code`).set('Authorization', `Bearer ${token}`).send(body);

    it('ABUSE: a Manager with role.manage (not the CEO) gets 403', async () => {
      const res = await issue(managerToken, ceoA.userId);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(/Only the CEO/) });
    });

    it('ABUSE: a CEO targeting another organisation’s member gets 404, not 403', async () => {
      const res = await issue(ceoToken, memberB.userId);
      expect(res.status).toBe(404);
    });

    it('a member of the CEO’s own organisation without a factor: 409 MFA_NOT_ENABLED', async () => {
      const res = await issue(ceoToken, managerA.userId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('MFA_NOT_ENABLED');
    });

    it('self → 400 MFA_RECOVERY_SELF; any body field → 400', async () => {
      expect((await issue(ceoToken, ceoA.userId)).body.code).toBe('MFA_RECOVERY_SELF');
      expect((await issue(ceoToken, managerA.userId, { organisationId: orgA.id })).status).toBe(400);
    });
  });
});
