import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { JwtAuthGuard } from '../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { ManagerApplication } from '../../../engine/core-modules/auth/guards/manager-application.decorator';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { AuthUser } from '../../../engine/decorators/auth-user.decorator';
import { LOGIC_FUNCTION_WRITE_THROTTLE } from '../constants/logic-function.constants';
import { CreateLogicFunctionDto, DeleteLogicFunctionDto, ListLogicFunctionsQueryDto, UpdateLogicFunctionDto } from '../dto/logic-function.dto';
import { LogicFunctionPolicy } from '../logic-function-permission/policies/logic-function-access.policies';
import { LogicFunctionService } from '../services/logic-function.service';
import { LogicFunctionAccessGuard } from './logic-function-access.guard';

/**
 * Settings → Apps → Custom → Logic functions (contract: modules/logic-function/contract/logic-function.contract.ts).
 * Web console only (`@ManagerApplication`). Transport only: every rule lives in LogicFunctionService, which re-checks it
 * (layer 2). Mutations are named actions (create, update, confirmed delete); there is no status field.
 * Malformed `:id` values are refused 404 by the global UuidPathParamsInterceptor (and answered 404 again by the service).
 * The test and run routes belong to modules/logic-function/logic-function-executor (be-exec).
 */
@Controller('rest/v1/logic-functions')
@ManagerApplication()
@UseGuards(JwtAuthGuard, LogicFunctionAccessGuard)
export class LogicFunctionController {
  constructor(private readonly functions: LogicFunctionService) {}

  @Get()
  @LogicFunctionPolicy('read')
  list(@AuthUser() ctx: AuthContext, @Query() query: ListLogicFunctionsQueryDto) {
    return this.functions.list(ctx, query.search);
  }

  @Get(':id')
  @LogicFunctionPolicy('read')
  get(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.functions.get(ctx, id);
  }

  @Post()
  @LogicFunctionPolicy('write')
  @Throttle(LOGIC_FUNCTION_WRITE_THROTTLE)
  create(@AuthUser() ctx: AuthContext, @Body() dto: CreateLogicFunctionDto) {
    return this.functions.create(ctx, {
      name: dto.name,
      description: dto.description,
      timeoutSeconds: dto.timeoutSeconds,
      mode: dto.mode,
      source: dto.source,
      guided: dto.guided,
      isTool: dto.isTool,
      triggers: dto.triggers,
    });
  }

  @Patch(':id')
  @LogicFunctionPolicy('write')
  @Throttle(LOGIC_FUNCTION_WRITE_THROTTLE)
  update(@AuthUser() ctx: AuthContext, @Param('id') id: string, @Body() dto: UpdateLogicFunctionDto) {
    return this.functions.update(ctx, id, {
      expectedVersion: dto.expectedVersion,
      name: dto.name,
      description: dto.description,
      timeoutSeconds: dto.timeoutSeconds,
      mode: dto.mode,
      source: dto.source,
      guided: dto.guided,
      isTool: dto.isTool,
      triggers: dto.triggers,
    });
  }

  @Delete(':id')
  @HttpCode(200)
  @LogicFunctionPolicy('write')
  @Throttle(LOGIC_FUNCTION_WRITE_THROTTLE)
  remove(@AuthUser() ctx: AuthContext, @Param('id') id: string, @Body() dto: DeleteLogicFunctionDto) {
    return this.functions.remove(ctx, id, { confirm: dto.confirm, expectedVersion: dto.expectedVersion });
  }
}
