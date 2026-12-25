import { DynamicModule, Module, ModuleMetadata } from '@nestjs/common';

import { AuthModule } from '../../../engine/core-modules/auth/auth.module';
import { RateLimitModule } from '../../../engine/core-modules/rate-limit/rate-limit.module';
import { AiCoreModule } from '../../ai/ai-core.module';
import { LogicFunctionRunGuard } from './controllers/logic-function-run.guard';
import { LogicFunctionTestController } from './controllers/logic-function-test.controller';
import { LogicFunctionAuditService } from './services/logic-function-audit.service';
import { LogicFunctionReadPortFactory } from './services/logic-function-read-port.service';
import { LogicFunctionRunService } from './services/logic-function-run.service';
import { LogicFunctionTestRunService } from './services/logic-function-test-run.service';
import { LogicFunctionThrottleService } from './services/logic-function-throttle.service';
import { LogicFunctionToolSource } from './services/logic-function-tool-source.service';

const PROVIDERS = [
  LogicFunctionThrottleService,
  LogicFunctionReadPortFactory,
  LogicFunctionAuditService,
  LogicFunctionRunService,
  LogicFunctionTestRunService,
  LogicFunctionToolSource,
  LogicFunctionRunGuard,
];

/**
 * Logic-function execution (apps-fn be-exec): Test runs, the ReadPort, throttle + concurrency, audit, and saved functions
 * as owner-private AI tools. Two tokens come from the sibling lanes and are passed in by the composing module, so this
 * module never imports their implementation files:
 *   LOGIC_FUNCTION_REPOSITORY (be-core, `contract/logic-function.contract.ts`) — the owner-scoped repository port;
 *   LOGIC_FUNCTION_RUNNER     (be-runner, `services/logic-function-runner.port.ts`) — parse / parseInput / evaluate.
 *
 *   API    (AppModule):    LogicFunctionExecutionModule.register({ imports: [LogicFunctionModule, LogicFunctionRunnerModule] })
 *                          — the two Test routes; the tool source also registers (harmless: the API never runs a turn).
 *   Worker (WorkerModule): LogicFunctionExecutionModule.register({ imports: [...], http: false })
 *                          — no controller; the tool source registers with the Worker's AiToolRegistry, so a chat turn sees
 *                          the owner's enabled functions.
 * Manual triggers (HTTP, cron, database, workflow) are inert: this module registers no other route, no schedule, no listener
 * and no queue processor (`__tests__/static/logic-function-execution-inert-triggers.spec.ts`).
 */
@Module({})
export class LogicFunctionExecutionModule {
  static register(opts: { imports: NonNullable<ModuleMetadata['imports']>; http?: boolean }): DynamicModule {
    return {
      module: LogicFunctionExecutionModule,
      imports: [AuthModule, RateLimitModule, AiCoreModule, ...opts.imports],
      controllers: opts.http === false ? [] : [LogicFunctionTestController],
      providers: PROVIDERS,
      exports: [LogicFunctionRunService],
    };
  }
}
