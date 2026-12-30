import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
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
 * Owner decision H69 (1b), SQL draft TW-10: without refresh rotation, a renew from a different client than the one that
 * signed in (user agent or IP address) writes ONE `auth.session_renewed_from_new_client` audit row in the renew's own
 * transaction. A renew from the same client writes nothing. Detection only: the renew itself still succeeds.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

const ACTION = 'auth.session_renewed_from_new_client';

describeIfDb('H69 (1b): a renew from a new client is audited (integration)', () => {
  jest.setTimeout(120_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  const http = () => request(app.getHttpServer());

  const signIn = async (who: TestIdentity, userAgent: string): Promise<{ refreshToken: string; sessionId: string }> => {
    const res = await http()
      .post('/rest/v1/auth/login')
      .set('x-client-platform', 'mobile')
      .set('User-Agent', userAgent)
      .send({ email: who.email, password: who.password, applicationTarget: 'manager_web' });
    expect(res.status).toBe(200);
    const [row] = await owner.query(`SELECT id FROM core.user_session WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`, [who.userId]);
    return { refreshToken: res.body.refreshToken as string, sessionId: row.id as string };
  };
  const renew = (refreshToken: string, userAgent: string) =>
    http().post('/rest/v1/auth/refresh').set('x-client-platform', 'mobile').set('User-Agent', userAgent).send({ refreshToken });
  const auditRows = async (sessionId: string) =>
    owner.query(`SELECT actor_user_id, metadata FROM core.audit_log WHERE action = $1 AND metadata->>'sessionId' = $2 ORDER BY created_at`, [ACTION, sessionId]);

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
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it('same client: the renew succeeds and writes no audit row', async () => {
    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h69same' });
    const { refreshToken, sessionId } = await signIn(seeded.managers[0]!, 'h69-phone/1');
    expect((await renew(refreshToken, 'h69-phone/1')).status).toBe(200);
    expect((await renew(refreshToken, 'h69-phone/1')).status).toBe(200);
    expect(await auditRows(sessionId)).toEqual([]);
  });

  it('ABUSE: the same refresh token renewed from another user agent is audited once per such renew, in the right organisation', async () => {
    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h69ua' });
    const victim = seeded.managers[0]!;
    const { refreshToken, sessionId } = await signIn(victim, 'h69-phone/1');
    const stolen = await renew(refreshToken, 'curl/8.0 (h69 thief)');
    expect(stolen.status).toBe(200); // detection only (owner chose b, not a refusal)
    const rows = await auditRows(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ sessionId, userAgentChanged: true, ipChanged: false, userAgent: 'curl/8.0 (h69 thief)' });
    const [org] = await owner.query(`SELECT organisation_id FROM core.audit_log WHERE action = $1 AND metadata->>'sessionId' = $2`, [ACTION, sessionId]);
    expect(org.organisation_id).toBe(seeded.organisation.id);
    // The victim's own renew from the sign-in client still writes nothing more.
    expect((await renew(refreshToken, 'h69-phone/1')).status).toBe(200);
    expect(await auditRows(sessionId)).toHaveLength(1);
  });

  it('ABUSE: a renew from another IP address (the sign-in address differs) is audited with ipChanged', async () => {
    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h69ip' });
    const { refreshToken, sessionId } = await signIn(seeded.managers[0]!, 'h69-phone/1');
    // The sign-in happened from 198.51.100.7 (TEST-NET-2); this renew comes from the test client's own address.
    await owner.query(`UPDATE core.user_session SET ip_address = '198.51.100.7' WHERE id = $1`, [sessionId]);
    expect((await renew(refreshToken, 'h69-phone/1')).status).toBe(200);
    const rows = await auditRows(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ sessionId, ipChanged: true, userAgentChanged: false });
    expect(rows[0].metadata.ip).not.toBe('198.51.100.7');
  });

  it('a refused renew (revoked session) writes no audit row, even from a new client', async () => {
    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h69rev' });
    const { refreshToken, sessionId } = await signIn(seeded.managers[0]!, 'h69-phone/1');
    await owner.query(`UPDATE core.refresh_token SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`, [sessionId]);
    expect((await renew(refreshToken, 'curl/8.0 (h69 thief)')).status).toBe(401);
    expect(await auditRows(sessionId)).toEqual([]);
  });
});
