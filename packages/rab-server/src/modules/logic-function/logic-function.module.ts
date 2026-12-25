import { Module } from '@nestjs/common';

import { AuthModule } from '../../engine/core-modules/auth/auth.module';
import { AiCoreModule } from '../ai/ai-core.module';
import { LOGIC_FUNCTION_REPOSITORY } from './contract/logic-function.contract';
import { AppsInventoryController } from './controllers/apps-inventory.controller';
import { LogicFunctionAccessGuard } from './controllers/logic-function-access.guard';
import { LogicFunctionController } from './controllers/logic-function.controller';
import { AppsInventoryService } from './services/apps-inventory.service';
import { LogicFunctionAccessService } from './services/logic-function-access.service';
import { LogicFunctionRepository } from './services/logic-function.repository';
import { LogicFunctionService } from './services/logic-function.service';
import { LogicFunctionRunnerModule } from './runner/logic-function-runner.module';
import {
  LogicFunctionReadAccessPolicy,
  LogicFunctionRunAccessPolicy,
  LogicFunctionWriteAccessPolicy,
} from './logic-function-permission/policies/logic-function-access.policies';

/**
 * Settings → Apps and its Custom → Logic functions (owner prompt 2026-12-25). be-core: storage, CRUD, versioning, owner
 * checks and the Apps inventory. be-runner adds `runner/` (the parser and allow-list interpreter, no JavaScript is ever
 * evaluated) and be-exec the run side in Twenty's layout — `logic-function-executor/`, `logic-function-execution-throttle/`,
 * `logic-function-permission/`, `logic-function-drivers/`, `logic-function-trigger/` and `logic-function-tool-provider/`
 * (test and invoke, throttles, the AI tool hook). Both consume the contract and LOGIC_FUNCTION_REPOSITORY /
 * LogicFunctionAccessService exported here.
 */
@Module({
  imports: [AuthModule, AiCoreModule, LogicFunctionRunnerModule],
  controllers: [LogicFunctionController, AppsInventoryController],
  providers: [
    LogicFunctionRepository,
    { provide: LOGIC_FUNCTION_REPOSITORY, useExisting: LogicFunctionRepository },
    LogicFunctionAccessService,
    LogicFunctionReadAccessPolicy,
    LogicFunctionWriteAccessPolicy,
    LogicFunctionRunAccessPolicy,
    LogicFunctionAccessGuard,
    LogicFunctionService,
    AppsInventoryService,
  ],
  exports: [LOGIC_FUNCTION_REPOSITORY, LogicFunctionAccessService, LogicFunctionRunAccessPolicy, LogicFunctionService],
})
export class LogicFunctionModule {}
