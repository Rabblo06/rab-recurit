import { DynamicModule, Module, ModuleMetadata } from '@nestjs/common';

import { AuthModule } from '../../../engine/core-modules/auth/auth.module';
import { RateLimitModule } from '../../../engine/core-modules/rate-limit/rate-limit.module';
import { AiCoreModule } from '../../ai/ai-core.module';
import { LogicFunctionLookupsController } from '../logic-function-permission/controllers/logic-function-lookups.controller';
import { LogicFunctionRunGuard } from '../logic-function-permission/guards/logic-function-run.guard';
import { LogicFunctionTestController } from './controllers/logic-function-test.controller';
import { LogicFunctionDriverService } from '../logic-function-drivers/services/logic-function-driver.service';
import { LogicFunctionAuditService } from './services/logic-function-audit.service';
import { LogicFunctionExecutionThrottleService } from '../logic-function-execution-throttle/services/logic-function-execution-throttle.service';
import { LogicFunctionExecutorService } from './services/logic-function-executor.service';
import { LogicFunctionLookupsService } from '../logic-function-permission/services/logic-function-lookups.service';
import { LogicFunctionPermissionService } from '../logic-function-permission/services/logic-function-permission.service';
import { LogicFunctionReadPortFactory } from './services/logic-function-read-port.service';
import { LogicFunctionTestRunService } from './services/logic-function-test-run.service';
import { LogicFunctionToolProvider } from '../logic-function-tool-provider/services/logic-function-tool.provider';

const PROVIDERS = [
  LogicFunctionPermissionService,
  LogicFunctionExecutionThrottleService,
  LogicFunctionDriverService,
  LogicFunctionReadPortFactory,
  LogicFunctionAuditService,
  LogicFunctionExecutorService,
  LogicFunctionTestRunService,
  LogicFunctionLookupsService,
  LogicFunctionToolProvider,
  LogicFunctionRunGuard,
];

/**
 * Logic-function execution (apps-fn be-exec), in Twenty's shape (reference only, our own code):
 *   permission  — LogicFunctionPermissionService: Workspace AI access, own live function, the lookup's flag; every run;
 *   throttle    — LogicFunctionExecutionThrottleService: per-actor / per-organisation rate + in-flight lease;
 *   drivers     — LogicFunctionDriverService: DisabledLogicFunctionDriver while the platform AI switch is off, else the
 *                 safe ExpressionLogicFunctionDriver over be-runner (no user code is ever executed);
 *   executor    — LogicFunctionExecutorService: run flow, timeout + abort, result / error redaction, audit;
 *   tool        — LogicFunctionToolProvider: a saved function → an owner-private AI tool (name, description, schema),
 *                 permission checked before every listing and every call. Only the AI tool trigger is live.
 * The composing module passes the two sibling-lane modules in, so this file imports neither implementation:
 *   LOGIC_FUNCTION_REPOSITORY (be-core LogicFunctionModule) and LOGIC_FUNCTION_RUNNER (be-runner LogicFunctionRunnerModule,
 *   which binds it ONCE — never bound again here).
 *
 *   API    (AppModule):    register({ imports: [LogicFunctionModule, LogicFunctionRunnerModule] }) — the Test routes and
 *                          GET rest/v1/logic-function-lookups.
 *   Worker (WorkerModule): register({ imports: [...same], http: false }) — no controller; the tool provider registers with
 *                          the Worker's AiToolRegistry so a chat turn offers the owner's enabled functions.
 */
@Module({})
export class LogicFunctionExecutionModule {
  static register(opts: { imports: NonNullable<ModuleMetadata['imports']>; http?: boolean }): DynamicModule {
    return {
      module: LogicFunctionExecutionModule,
      imports: [AuthModule, RateLimitModule, AiCoreModule, ...opts.imports],
      controllers: opts.http === false ? [] : [LogicFunctionTestController, LogicFunctionLookupsController],
      providers: PROVIDERS,
      exports: [LogicFunctionExecutorService, LogicFunctionPermissionService],
    };
  }
}
