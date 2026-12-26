import { Module } from '@nestjs/common';

import { LogicFunctionRunnerService } from './logic-function-runner.service';
import { LOGIC_FUNCTION_RUNNER } from './runner.contract';

/** Exports the runner's single provider, also under the execution module's LOGIC_FUNCTION_RUNNER token. */
@Module({
  providers: [LogicFunctionRunnerService, { provide: LOGIC_FUNCTION_RUNNER, useExisting: LogicFunctionRunnerService }],
  exports: [LogicFunctionRunnerService, LOGIC_FUNCTION_RUNNER],
})
export class LogicFunctionRunnerModule {}
