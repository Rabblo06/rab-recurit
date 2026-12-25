import { Injectable, Logger } from '@nestjs/common';

import { AuditActionType, AuditService } from '../../../../engine/core-modules/audit/audit.service';
import { TenantContextService } from '../../../../engine/core-modules/tenant/tenant-context.service';
import { aiTenantContext } from '../../../ai/services/ai-access.service';
import { LOGIC_FUNCTION_AUDIT_ACTIONS, LOGIC_FUNCTION_AUDIT_ENTITY_TYPE } from '../../contract/logic-function.contract';
import type { LogicFunctionRunActor } from './logic-function-read-port.service';

export interface LogicFunctionRunAuditEntry {
  action: 'tested' | 'executed';
  /** null for an unsaved draft (Test only). */
  functionId: string | null;
  version: number | null;
  trigger: 'test' | 'ai_tool';
  /** 'ok', or the runner / limiter code that stopped the run. */
  outcome: string;
  durationMs: number;
}

/**
 * `logic_function.tested` / `logic_function.executed` (contract LOGIC_FUNCTION_AUDIT_ACTIONS). Actor, organisation and
 * time come from the audit row itself; metadata holds ONLY ids, version, trigger, outcome and duration — never the
 * source, the name, the description, inputs, outputs, lookup results or model content. Written in its own short tenant
 * transaction AFTER the run (a run writes nothing else). Returns false when the row could not be written: the caller then
 * WITHHOLDS a successful result (no unaudited data release, like the AI registry's own `ai.tool_called`), while a failed
 * run keeps its failure. AI chat calls also keep the registry's own `ai.tool_called` row.
 */
@Injectable()
export class LogicFunctionAuditService {
  private readonly logger = new Logger(LogicFunctionAuditService.name);

  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly audit: AuditService,
  ) {}

  async record(actor: LogicFunctionRunActor, entry: LogicFunctionRunAuditEntry): Promise<boolean> {
    const ctx = aiTenantContext(actor);
    const action = LOGIC_FUNCTION_AUDIT_ACTIONS[entry.action] as AuditActionType;
    try {
      await this.tenantContext.runInTenantContext(ctx, (m) =>
        this.audit.record(m, ctx, action, {
          entityType: LOGIC_FUNCTION_AUDIT_ENTITY_TYPE,
          ...(entry.functionId ? { entityId: entry.functionId } : {}),
          metadata: {
            functionId: entry.functionId,
            workspaceId: actor.workspaceId,
            version: entry.version,
            outcome: entry.outcome === 'ok' ? 'ok' : 'failed',
            trigger: entry.trigger,
            durationMs: Math.max(0, Math.round(entry.durationMs)),
            ...(entry.outcome === 'ok' ? {} : { errorCode: entry.outcome }),
          },
        }),
      );
      return true;
    } catch {
      this.logger.warn(`logic-function ${entry.action} audit row could not be written`);
      return false;
    }
  }
}
