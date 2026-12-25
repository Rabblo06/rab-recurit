import { PermissionFlag } from '@rab/shared';
import { Body, Controller, HttpCode, HttpStatus, Param, Post, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';

import { JwtAuthGuard } from '../../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { ManagerApplication } from '../../../../engine/core-modules/auth/guards/manager-application.decorator';
import { AuthContext } from '../../../../engine/core-modules/tenant/auth-context.interface';
import { RequireWorkspaceGuard } from '../../../../engine/core-modules/tenant/guards/require-workspace.guard';
import { AuthUser } from '../../../../engine/decorators/auth-user.decorator';
import { PermissionGuard } from '../../../../engine/guards/permission.guard';
import { TestDraftLogicFunctionDto, TestSavedLogicFunctionDto } from '../dto/test-run.dto';
import { LogicFunctionTestRunService } from '../services/logic-function-test-run.service';
import { LogicFunctionRunGuard } from '../../logic-function-permission/guards/logic-function-run.guard';

/**
 * The Test tab's two routes (contract: be-exec owns them). Web console only. Transport only: layer 1 is JwtAuthGuard, then
 * LogicFunctionRunGuard FIRST (every AI gate incl. ai.use, workspace and Inspect → the uniform 404, so a refusal never
 * says which gate failed), then `PermissionGuard(ai.use)` + RequireWorkspaceGuard as the declarative backstop; the service
 * re-checks everything for the run (layer 2). The `:id` is NOT parsed as a UUID here: a malformed id answers the same
 * 404 as another member's function (the repository returns null), never a 400 that would tell them apart.
 * A client that disconnects aborts its run (the runner and the lookups honour the signal). 200 for a finished run —
 * `{ ok: false }` included — since the request itself succeeded; 404 / 429 / 503 only when the run was refused.
 */
@Controller('rest/v1/logic-functions')
@ManagerApplication()
@UseGuards(JwtAuthGuard, LogicFunctionRunGuard, PermissionGuard(PermissionFlag.AI_USE), RequireWorkspaceGuard)
export class LogicFunctionTestController {
  constructor(private readonly tests: LogicFunctionTestRunService) {}

  @Post('test')
  @HttpCode(HttpStatus.OK)
  testDraft(@AuthUser() ctx: AuthContext, @Body() body: TestDraftLogicFunctionDto, @Res({ passthrough: true }) response: Response) {
    return this.tests.testDraft(ctx, body, abortOnDisconnect(response));
  }

  @Post(':id/test')
  @HttpCode(HttpStatus.OK)
  testSaved(@AuthUser() ctx: AuthContext, @Param('id') id: string, @Body() body: TestSavedLogicFunctionDto, @Res({ passthrough: true }) response: Response) {
    return this.tests.testSaved(ctx, id, body, abortOnDisconnect(response));
  }
}

/** Aborts when the connection closes before the answer was written (the client went away or cancelled). */
function abortOnDisconnect(response: Response): AbortSignal {
  const controller = new AbortController();
  response.on('close', () => {
    if (!response.writableFinished) controller.abort();
  });
  return controller.signal;
}
