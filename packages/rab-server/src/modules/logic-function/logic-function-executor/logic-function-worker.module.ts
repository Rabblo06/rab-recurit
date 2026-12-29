import { Module } from '@nestjs/common';

import { LogicFunctionModule } from '../logic-function.module';
import { LogicFunctionRunnerModule } from '../runner/logic-function-runner.module';
import { LogicFunctionExecutionModule } from './logic-function-execution.module';

/**
 * The Worker's single entry into logic-function execution: the tool provider that registers with the Worker's
 * AiToolRegistry so a chat turn there offers the owner's AI-tool functions. http: false leaves out the Test and lookups
 * controllers. LogicFunctionModule still declares its CRUD and Apps inventory controllers (as AuthModule and others in
 * the Worker graph do); they serve nothing because the Worker is a Nest application context with no HTTP adapter
 * (rab-worker main.ts createApplicationContext, pinned by the worker-module-boot spec).
 *
 * Imported by rab-worker's worker.module.ts: the one deep import the owner approved (A4 / H58, 2026-12-26;
 * worker-deep-import 18 -> 19 for that file, this one target). Keep it the only logic-function import there.
 */
@Module({
  imports: [LogicFunctionExecutionModule.register({ imports: [LogicFunctionModule, LogicFunctionRunnerModule], http: false })],
})
export class LogicFunctionWorkerModule {}
