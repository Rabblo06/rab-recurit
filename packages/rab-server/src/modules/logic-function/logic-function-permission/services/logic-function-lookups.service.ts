import { Injectable } from '@nestjs/common';

import { AuthContext } from '../../../../engine/core-modules/tenant/auth-context.interface';
import { AiToolRegistry } from '../../../ai/tools/ai-tool-registry.service';
import { LogicFunctionLookupView, LogicFunctionPermissionService } from './logic-function-permission.service';
import { runIdsOf } from '../../logic-function-executor/services/logic-function-test-run.service';

/**
 * The Guided editor's lookup picker: the Crewflow lookups the caller may use RIGHT NOW (each backing read tool's flag
 * re-read from PostgreSQL). Works with no model configured — it calls no model. Payroll lookups are not offered.
 * Same gate as a run (uniform 404 on refusal); nothing is written.
 */
@Injectable()
export class LogicFunctionLookupsService {
  constructor(
    private readonly permission: LogicFunctionPermissionService,
    private readonly registry: AiToolRegistry,
  ) {}

  async permitted(ctx: AuthContext): Promise<{ lookups: LogicFunctionLookupView[] }> {
    const gate = await this.permission.assertCanRun(runIdsOf(ctx));
    const lookups = await this.permission.permittedLookups(gate.actor, (name) => this.registry.readLookup(name)?.permission ?? undefined);
    return { lookups };
  }
}
