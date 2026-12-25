import { Module } from '@nestjs/common';

import { LogicFunctionRunnerService } from './logic-function-runner.service';

/** Exports the runner's single provider. Import it from the logic-function module (be-core) or the execution module. */
@Module({
  providers: [LogicFunctionRunnerService],
  exports: [LogicFunctionRunnerService],
})
export class LogicFunctionRunnerModule {}
