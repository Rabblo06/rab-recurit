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
      `INSERT INTO core.organisation_ai_setting (organisation_id, enabled) VALUES ($1, true)
       ON CONFLICT (organisation_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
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
});
