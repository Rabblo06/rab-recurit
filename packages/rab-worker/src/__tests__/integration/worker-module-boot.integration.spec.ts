import './helpers/email-reliability-env'; // FIRST: env is frozen when a module reading it is imported
import 'reflect-metadata';
import { Test, TestingModule } from '@nestjs/testing';

import { FieldPolicyService } from '@rab/server/modules/identity/member-access/field-policy.service';
import { PayrollService } from '@rab/server/modules/payroll/services/payroll.service';
import { ShiftReportService } from '@rab/server/modules/attendance/services/shift-report.service';
import { AiToolRegistry } from '@rab/server/modules/ai/tools/ai-tool-registry.service';
import { LogicFunctionTestController } from '@rab/server/modules/logic-function/logic-function-executor/controllers/logic-function-test.controller';
import { LogicFunctionLookupsController } from '@rab/server/modules/logic-function/logic-function-permission/controllers/logic-function-lookups.controller';
import { LogicFunctionToolProvider } from '@rab/server/modules/logic-function/logic-function-tool-provider/services/logic-function-tool.provider';
import { AiTurnRunnerService } from '@rab/server/modules/ai/services/ai-turn-runner.service';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { WorkerModule } from '../../worker.module';
import { integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

/**
 * Waves 4+5 integration regression: the jobs child builds its OWN Nest graph (WorkerModule), not the API's AppModule.
 * Wave 5 made PayrollService / ShiftReportService / AttendanceService inject FieldPolicyService, which only the API's
 * global MemberAccessModule provided — every worker suite boots AppModule, so none of them noticed, and the rebuilt
 * dev worker refused to start (UnknownDependenciesException on PayrollService.fieldPolicy). This compiles the real
 * WorkerModule, exactly as rab-worker/src/main.ts does, so a provider the worker graph cannot resolve fails here.
 */
describeIfDb('WorkerModule boots on its own (integration)', () => {
  jest.setTimeout(120_000);
  let moduleRef: TestingModule | undefined;

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('compiles and initialises the real WorkerModule; the wave-5 field policy reaches the payroll and report services', async () => {
    moduleRef = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
    await moduleRef.init();
    expect(moduleRef.get(FieldPolicyService, { strict: false })).toBeInstanceOf(FieldPolicyService);
    const payroll = moduleRef.get(PayrollService, { strict: false }) as unknown as { fieldPolicy?: unknown };
    expect(payroll.fieldPolicy).toBeInstanceOf(FieldPolicyService);
    expect(moduleRef.get(ShiftReportService, { strict: false })).toBeInstanceOf(ShiftReportService);
  });

  it('Apps (#494, owner A4 / H58): the Worker registers the logic-function tool source once, on the registry its turn runner uses, without the Test / lookups controllers', () => {
    expect(moduleRef).toBeDefined();
    const registry = moduleRef!.get(AiToolRegistry, { strict: false });
    const provider = moduleRef!.get(LogicFunctionToolProvider, { strict: false });
    expect(provider).toBeInstanceOf(LogicFunctionToolProvider);
    // One AiToolRegistry instance: the provider registered on it, and the Worker's turn runner (the only caller of
    // forTurn in this process) holds that same instance, so chat turns here see exactly this source.
    expect((registry as unknown as { customSource: unknown }).customSource).toBe(provider);
    expect((provider as unknown as { registry: unknown }).registry).toBe(registry);
    const runner = moduleRef!.get(AiTurnRunnerService, { strict: false }) as unknown as { registry: unknown };
    expect(runner.registry).toBe(registry);
    // http: false leaves the Test and lookups controllers out of the Worker graph.
    expect(() => moduleRef!.get(LogicFunctionTestController, { strict: false })).toThrow();
    expect(() => moduleRef!.get(LogicFunctionLookupsController, { strict: false })).toThrow();
  });

  it('the Worker is an application context with no HTTP adapter, so no controller in its graph (Apps CRUD included) serves a route', () => {
    const main = readFileSync(resolvePath(__dirname, '../../main.ts'), 'utf8');
    expect(main).toMatch(/NestFactory\.createApplicationContext\(WorkerModule/);
    expect(main).not.toMatch(/NestFactory\.create(Microservice)?\(|\.listen\(/);
  });
});
