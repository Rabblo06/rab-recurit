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

  it('Apps (#494, owner A4 / H58): the Worker registers the logic-function tool source once with its own AI registry, and has no Apps route', () => {
    expect(moduleRef).toBeDefined();
    const registry = moduleRef!.get(AiToolRegistry, { strict: false }) as unknown as { customSource: unknown };
    const provider = moduleRef!.get(LogicFunctionToolProvider, { strict: false });
    expect(provider).toBeInstanceOf(LogicFunctionToolProvider);
    // The registry the Worker's chat turns use is the one the provider registered with (one AiToolRegistry instance).
    expect(registry.customSource).toBe(provider);
    // http: false — the Test and lookups controllers are not part of the Worker graph.
    expect(() => moduleRef!.get(LogicFunctionTestController, { strict: false })).toThrow();
    expect(() => moduleRef!.get(LogicFunctionLookupsController, { strict: false })).toThrow();
  });
});
