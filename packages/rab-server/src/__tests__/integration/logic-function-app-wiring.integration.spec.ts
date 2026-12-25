import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../../app.module';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { LOGIC_FUNCTION_RUNNER } from '../../modules/logic-function/logic-function-drivers/interfaces/logic-function-runner.port';
import { LogicFunctionExecutorService } from '../../modules/logic-function/logic-function-executor/services/logic-function-executor.service';
import { LogicFunctionRunnerService } from '../../modules/logic-function/runner/logic-function-runner.service';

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

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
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
});
