import { Injectable, SetMetadata } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { AuthContext } from '../../../../engine/core-modules/tenant/auth-context.interface';
import { LogicFunctionActor } from '../../contract/logic-function.contract';
import { LogicFunctionAccessService } from '../../services/logic-function-access.service';

/**
 * The three access policies of logic functions. Twenty's resolver declares a READ, a WRITE and a run ("workflows") access
 * policy and puts one on every query / mutation; Crewflow keeps the same separation as classes, so a later change to who may
 * read, write or run is made in one place and cannot silently widen the others.
 *
 * OWNER DECISION 2026-12-25 12:50: all three apply the existing Workspace AI access today, and no new permission flag —
 * not an Admin Inspect session, `ai.use`, a workspace, CEO or CURRENT Initial Manager, the platform and organisation AI
 * switches (LogicFunctionAccessService) — and the function is private to its owner (RLS + every query). What differs:
 *   - READ:  list / get / the Apps inventory; the gates, then the in-transaction re-check (a revoked role is refused at
 *            once, never read off the JWT);
 *   - WRITE: create / update / delete; the same, plus the RLS WITH CHECK `core.ai_actor_eligible()` on the row;
 *   - RUN:   test / AI tool invocation (be-exec); the same gates, plus — on EVERY run — the permission flag behind the one
 *            Crewflow lookup the program names, re-read from PostgreSQL by be-exec's ReadPort. The saved function never
 *            grants anything.
 * Every refusal is the uniform `404 LOGIC_FUNCTION_NOT_AVAILABLE`.
 */
export type LogicFunctionPolicyKind = 'read' | 'write' | 'run';

/**
 * Each @Injectable() subclass declares its OWN constructor: Nest reads the constructor's `design:paramtypes`, which TypeScript
 * emits only for a decorated class's own constructor. Without it Nest injects nothing and every policy throws (a 500,
 * fail-closed but dead). Regression: logic-function-app-wiring.integration.spec.ts boots the real AppModule.
 */
abstract class LogicFunctionAccessPolicy {
  abstract readonly kind: LogicFunctionPolicyKind;

  constructor(protected readonly access: LogicFunctionAccessService) {}

  /** Layers 1 and 2: the gates, before any transaction. Returns the actor (organisation, workspace, user) from the session. */
  assert(ctx: AuthContext | undefined): Promise<LogicFunctionActor> {
    return this.access.assertAvailable(ctx);
  }

  /** Inside the caller's tenant transaction: `ai.use` re-read from PostgreSQL and `core.ai_actor_eligible()`. */
  assertTx(manager: EntityManager, ctx: AuthContext): Promise<void> {
    return this.access.assertStillEligibleTx(manager, ctx);
  }
}

@Injectable()
export class LogicFunctionReadAccessPolicy extends LogicFunctionAccessPolicy {
  readonly kind = 'read' as const;

  constructor(access: LogicFunctionAccessService) {
    super(access);
  }
}

@Injectable()
export class LogicFunctionWriteAccessPolicy extends LogicFunctionAccessPolicy {
  readonly kind = 'write' as const;

  constructor(access: LogicFunctionAccessService) {
    super(access);
  }
}

/** be-exec applies this before every test and invocation, then re-checks the lookup's own permission per run. */
@Injectable()
export class LogicFunctionRunAccessPolicy extends LogicFunctionAccessPolicy {
  readonly kind = 'run' as const;

  constructor(access: LogicFunctionAccessService) {
    super(access);
  }
}

export const LOGIC_FUNCTION_POLICY_KEY = 'logicFunctionAccessPolicy';

/** Declares which policy LogicFunctionAccessGuard applies to a handler. A handler without it is refused (fail closed). */
export const LogicFunctionPolicy = (kind: LogicFunctionPolicyKind) => SetMetadata(LOGIC_FUNCTION_POLICY_KEY, kind);
