import { Module } from '@nestjs/common';

import { LogicFunctionModule } from '../logic-function.module';
import { LogicFunctionRunnerModule } from '../runner/logic-function-runner.module';
import { LogicFunctionExecutionModule } from './logic-function-execution.module';

/**
 * The Worker's single entry into logic-function execution: no controller (http: false), only the tool provider that
 * registers with the Worker's AiToolRegistry so a chat turn there offers the owner's AI-tool functions.
 *
 * NOT WIRED YET. Importing it from rab-worker's worker.module.ts adds one deep import (worker-deep-import 18 -> 19 for
 * that file, this one target), which needs the owner's approval in tools/import-boundaries.approved.json first. Until
 * then Worker chat offers no fn_ tools, which fails closed: nothing runs.
 */
@Module({
  imports: [LogicFunctionExecutionModule.register({ imports: [LogicFunctionModule, LogicFunctionRunnerModule], http: false })],
})
export class LogicFunctionWorkerModule {}
