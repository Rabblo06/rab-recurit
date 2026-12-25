import { Inject, Injectable } from '@nestjs/common';

import { AuthContext } from '../../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../../engine/core-modules/tenant/tenant-context.service';
import { aiTenantContext } from '../../../ai/services/ai-access.service';
import { LOGIC_FUNCTION_REPOSITORY, LogicFunctionRepositoryPort } from '../../contract/logic-function.contract';
import { assertDraftGuidedNameFilter } from '../../services/logic-function-validation';
import type { TestDraftLogicFunctionDto, TestSavedLogicFunctionDto } from '../dto/test-run.dto';
import { LogicFunctionNotAvailableException, LogicFunctionNotFoundException } from '../exceptions/execution.exceptions';
import { LogicFunctionRunIds, LogicFunctionExecutorService, LogicFunctionRunView } from './logic-function-executor.service';

/**
 * The Test tab (layer 2; the controller is a transport adapter). The ONLY place a manual trigger sample runs: HTTP, cron,
 * database-event and workflow settings are inert everywhere else (this module registers no other route, no schedule, no
 * listener and no queue processor).
 *
 *   draft — an UNSAVED draft from the request body: nothing is created or updated, the draft is never stored.
 *   saved — the caller's OWN saved function, loaded fresh by id through be-core's repository port in the caller's tenant
 *           context (RLS organisation + owner predicates and the port's explicit owner filter): another member's, another
 *           organisation's, a deleted or an unknown id are the same 404. The id grants nothing.
 * Both re-run every gate for THIS run (`LogicFunctionExecutorService.gate`), so a role or AI-switch revocation applies to an
 * editor that is already open on its next Test. Admin Inspect sessions are refused (uniform 404).
 */
@Injectable()
export class LogicFunctionTestRunService {
  constructor(
    private readonly runs: LogicFunctionExecutorService,
    private readonly tenantContext: TenantContextService,
    @Inject(LOGIC_FUNCTION_REPOSITORY) private readonly repository: LogicFunctionRepositoryPort,
  ) {}

  async testDraft(ctx: AuthContext, body: TestDraftLogicFunctionDto, signal?: AbortSignal): Promise<LogicFunctionRunView> {
    const gate = await this.runs.gate(runIdsOf(ctx));
    const guided = body.mode === 'guided' ? (body.guided ?? null) : null;
    // Layer 2, not only the DTO: the draft's free-text filter obeys the saved guided spec's character rule (400).
    assertDraftGuidedNameFilter(guided?.nameFilter);
    const program = { mode: body.mode, source: body.source ?? '', guided, timeoutSeconds: body.timeoutSeconds };
    return this.runs.execute(gate, program, { text: body.input }, { action: 'tested', trigger: 'test', functionId: null, version: null }, signal);
  }

  async testSaved(ctx: AuthContext, id: string, body: TestSavedLogicFunctionDto, signal?: AbortSignal): Promise<LogicFunctionRunView> {
    const ids = runIdsOf(ctx);
    const gate = await this.runs.gate(ids);
    const actor = { organisationId: ids.organisationId, workspaceId: ids.workspaceId, userId: ids.userId };
    const record = await this.tenantContext.runInTenantContext(aiTenantContext(ids), (m) => this.repository.findOwned(m, actor, id), { readOnly: true });
    if (!record || record.ownerUserId !== ids.userId || record.organisationId !== ids.organisationId || record.workspaceId !== ids.workspaceId || record.deletedAt !== null) {
      throw new LogicFunctionNotFoundException();
    }
    const program = { mode: record.mode, source: record.source, guided: record.guided, timeoutSeconds: record.timeoutSeconds };
    return this.runs.execute(gate, program, { text: body.input }, { action: 'tested', trigger: 'test', functionId: record.id, version: record.version }, signal);
  }
}

/** The verified session ids; an Inspect session or a context without org / workspace / session is the uniform 404. */
export function runIdsOf(ctx: AuthContext): LogicFunctionRunIds {
  if (ctx.inspectedBy || !ctx.organisationId || !ctx.workspaceId || !ctx.sessionId || !ctx.userId) throw new LogicFunctionNotAvailableException();
  return { organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, userId: ctx.userId, sessionId: ctx.sessionId };
}
