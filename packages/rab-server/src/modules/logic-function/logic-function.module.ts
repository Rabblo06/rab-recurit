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

/**
 * Settings → Apps and its Custom → Logic functions (owner prompt 2026-12-25). be-core: storage, CRUD, versioning, owner
 * checks and the Apps inventory. be-runner adds `runner/` (the parser and allow-list interpreter, no JavaScript is ever
 * evaluated) and be-exec `execution/` (test and invoke, throttles, the AI tool hook) — both consume the contract and
 * LOGIC_FUNCTION_REPOSITORY / LogicFunctionAccessService exported here.
 */
@Module({
  imports: [AuthModule, AiCoreModule],
  controllers: [LogicFunctionController, AppsInventoryController],
  providers: [
    LogicFunctionRepository,
    { provide: LOGIC_FUNCTION_REPOSITORY, useExisting: LogicFunctionRepository },
    LogicFunctionAccessService,
    LogicFunctionAccessGuard,
    LogicFunctionService,
    AppsInventoryService,
  ],
  exports: [LOGIC_FUNCTION_REPOSITORY, LogicFunctionAccessService, LogicFunctionService],
})
export class LogicFunctionModule {}
