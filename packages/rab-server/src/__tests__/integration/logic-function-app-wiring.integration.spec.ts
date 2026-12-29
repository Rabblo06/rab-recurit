// Side effect FIRST (before AppModule): the platform AI switch ON, as every AI suite (organisations still default OFF).
import './helpers/ai-env';
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { LOGIC_FUNCTION_RUNNER } from '../../modules/logic-function/logic-function-drivers/interfaces/logic-function-runner.port';
import { LogicFunctionExecutorService } from '../../modules/logic-function/logic-function-executor/services/logic-function-executor.service';
import { LogicFunctionRunnerService } from '../../modules/logic-function/runner/logic-function-runner.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentityFactory } from './helpers/test-identities';

/**
 * apps-fn integration: the API graph (AppModule) composes the three logic-function lanes. The execution module reads its
 * runner through the LOGIC_FUNCTION_RUNNER token, and LogicFunctionRunnerModule binds that token to its one
 * LogicFunctionRunnerService (useExisting: an alias, never a second runner and never a test double). This boots the real
 * AppModule on the disposable test cluster so a missing or duplicated binding fails here, not at deploy. The Test routes
 * are mounted and refuse an anonymous caller before any body is read.
 */
const RUN = integrationTestDatabaseReady() && Boolean(process.env.REDIS_URL);
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('logic-function wiring in AppModule (integration)', () => {
  jest.setTimeout(300_000);
  let app: INestApplication;
  let admin: DataSource;
  let factory: TestIdentityFactory;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    admin = createAdminDataSource();
    await admin.initialize();
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: admin,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
  });

  afterAll(async () => {
    await app?.close();
    await admin?.destroy();
  });

  it('binds LOGIC_FUNCTION_RUNNER to the one real runner service', () => {
    const bound = app.get(LOGIC_FUNCTION_RUNNER, { strict: false });
    expect(bound).toBeInstanceOf(LogicFunctionRunnerService);
    expect(bound).toBe(app.get(LogicFunctionRunnerService, { strict: false }));
    expect(app.get(LogicFunctionExecutorService, { strict: false })).toBeInstanceOf(LogicFunctionExecutorService);
  });

  it('mounts the Test routes and refuses an anonymous caller', async () => {
    const http = request(app.getHttpServer());
    await http.post('/rest/v1/logic-functions/test').send({}).expect(401);
    await http.post('/rest/v1/logic-functions/00000000-0000-4000-8000-000000000000/test').send({}).expect(401);
    await http.get('/rest/v1/logic-function-lookups').expect(401);
  });

  // Regression (apps-sec on fe6fbb2b7): the access policies were @Injectable() subclasses with no constructor of their own, so
  // Nest injected nothing and every /rest/v1/logic-functions route was a 500. Only the real AppModule graph shows it.
  it('serves the record routes through the real DI graph: an eligible CEO gets 200 / 201, a non-eligible manager the uniform 404', async () => {
    const http = () => request(app.getHttpServer());
    const org = await factory.createOrganisation('lf-wiring-ok');
    const ceo = await factory.createCeo(org, { permissions: 'production' });
    await admin.query(
      `INSERT INTO core.organisation_ai_setting (organisation_id, enabled, logic_functions_enabled) VALUES ($1, true, true)
       ON CONFLICT (organisation_id) DO UPDATE SET enabled = EXCLUDED.enabled, logic_functions_enabled = EXCLUDED.logic_functions_enabled, updated_at = now()`,
      [org.id],
    );
    const token = await factory.login(ceo);
    const auth = { Authorization: `Bearer ${token}`, Origin: 'http://localhost:5173' };

    const list = await http().get('/rest/v1/logic-functions').set(auth);
    expect({ status: list.status, body: list.body }).toMatchObject({ status: 200 });
    const created = await http()
      .post('/rest/v1/logic-functions')
      .set(auth)
      .send({ name: 'wiring-check', description: '', timeoutSeconds: 30, mode: 'code', source: 'export const main = async () => ({ ok: true });' });
    expect({ status: created.status, body: created.body }).toMatchObject({ status: 201 });
    expect((await http().get(`/rest/v1/logic-functions/${created.body.id}`).set(auth)).status).toBe(200);

    // Same organisation (AI on), but an Internal Manager who is not the CURRENT Initial Manager: not AI-eligible.
    const other = await factory.createInternalManager(org, { permissions: 'production' });
    const otherAuth = { Authorization: `Bearer ${await factory.login(other)}`, Origin: 'http://localhost:5173' };
    const refused = await http().get('/rest/v1/logic-functions').set(otherAuth);
    expect(refused.status).toBe(404);
    expect(refused.body).toMatchObject({ code: 'LOGIC_FUNCTION_NOT_AVAILABLE' });
    expect((await http().get(`/rest/v1/logic-functions/${created.body.id}`).set(otherAuth)).status).toBe(404);
  });

  // Regression (apps-sec on fe6fbb2b7): UPDATE … RETURNING through EntityManager.query resolves to [rows, rowCount]; reading
  // it as rows made PATCH a 500 (rolled back) and DELETE commit with an audit `version` of null.
  const eligibleCeo = async (label: string) => {
    const org = await factory.createOrganisation(label);
    const ceo = await factory.createCeo(org, { permissions: 'production' });
    await admin.query(
      `INSERT INTO core.organisation_ai_setting (organisation_id, enabled, logic_functions_enabled) VALUES ($1, true, true)
       ON CONFLICT (organisation_id) DO UPDATE SET enabled = EXCLUDED.enabled, logic_functions_enabled = EXCLUDED.logic_functions_enabled, updated_at = now()`,
      [org.id],
    );
    const auth = { Authorization: `Bearer ${await factory.login(ceo)}`, Origin: 'http://localhost:5173' };
    const created = await request(app.getHttpServer())
      .post('/rest/v1/logic-functions')
      .set(auth)
      .send({ name: label, description: '', timeoutSeconds: 30, mode: 'code', source: 'export const main = async () => ({ ok: true });' });
    expect({ status: created.status, version: created.body.version }).toEqual({ status: 201, version: 1 });
    return { orgId: org.id, auth, id: created.body.id as string };
  };
  const auditsOf = async (orgId: string, id: string) =>
    ((await admin.query(
      `SELECT action, metadata FROM core.audit_log
        WHERE organisation_id = $1 AND action IN ('logic_function.updated', 'logic_function.deleted') AND metadata->>'functionId' = $2
        ORDER BY created_at`,
      [orgId, id],
    )) as Array<{ action: string; metadata: { version: unknown } }>).map((a) => [a.action, a.metadata.version]);

  it('PATCH returns 200 with version + 1 (and a stale save is still the 409)', async () => {
    const { orgId, auth, id } = await eligibleCeo('lf-wiring-patch');
    const http = () => request(app.getHttpServer());
    const patched = await http().patch(`/rest/v1/logic-functions/${id}`).set(auth).send({ expectedVersion: 1, description: 'Now with a description.' });
    expect({ status: patched.status, version: patched.body.version, description: patched.body.description }).toEqual({
      status: 200,
      version: 2,
      description: 'Now with a description.',
    });
    expect((await http().patch(`/rest/v1/logic-functions/${id}`).set(auth).send({ expectedVersion: 1, description: 'stale' })).status).toBe(409);
    expect(await auditsOf(orgId, id)).toEqual([['logic_function.updated', 2]]);
  });

  it('DELETE audits the deleted version as an integer, and keeps the soft-deleted row', async () => {
    const { orgId, auth, id } = await eligibleCeo('lf-wiring-delete');
    const http = () => request(app.getHttpServer());
    const removed = await http().delete(`/rest/v1/logic-functions/${id}`).set(auth).send({ confirm: true, expectedVersion: 1 });
    expect({ status: removed.status, body: removed.body }).toEqual({ status: 200, body: { deleted: true } });
    const audits = await auditsOf(orgId, id);
    expect(audits).toEqual([['logic_function.deleted', 2]]);
    expect(Number.isInteger(audits[0]![1])).toBe(true);
    expect((await http().get(`/rest/v1/logic-functions/${id}`).set(auth)).status).toBe(404);
    expect(await admin.query(`SELECT version, deleted_at IS NOT NULL AS deleted FROM core.logic_function WHERE id = $1`, [id])).toEqual([{ version: 2, deleted: true }]);
  });
});
