import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '../../audit/audit.service';
import { PlatformAdminService } from '../../platform-admin/platform-admin.service';
import { AuthContext } from '../../tenant/auth-context.interface';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { SecurityVersionService } from '../services/security-version.service';
import { StepUpReauthService } from '../services/step-up-reauth.service';
import { isOrganisationCeoTx } from './organisation-ceo';
import { OrganisationTwoFactorRequirementStore } from './two-factor-stores';

export interface TwoFactorRequirementView {
  twoFactorRequired: boolean;
  /** Presentation only (the server re-checks on every write): true ONLY for this organisation's CEO. */
  canChangeTwoFactorRequirement: boolean;
}

export type PlatformAdminTwoFactorActor = Pick<AuthContext, 'userId' | 'inspectedBy' | 'organisationId' | 'workspaceId' | 'sessionId'>;
/** The step-up action both writers name (#512 review M2). */
const STEP_UP_ACTION = 'organisation.two_factor_requirement.update' as const;

const NOT_CEO = { code: 'FORBIDDEN', message: 'Only the CEO can change whether two-factor authentication is required.' } as const;

/**
 * Admin sign-in like Twenty, PR 4 (plan row 3, API contract C5): the organisation's "Require two-factor" switch.
 * Twenty: `isTwoFactorAuthenticationEnforced` on the workspace, changed by a holder of the SECURITY permission
 * (twenty-server workspace.resolver updateWorkspace; read at sign-in in two-factor-authentication.service.ts:86-108).
 *
 * Two writers, one route each (the tenant route has no admin branch):
 *  - the CEO of the organisation (`setAsCeo`; tenant route `PATCH /workspace/security/two-factor`). The organisation is
 *    the session's, never the client's. Anyone else — a manager, an org admin, a member with every flag, a platform
 *    administrator signed in to the organisation — gets 403 FORBIDDEN, here in the service (layer 2), not only at the
 *    route, so a job or another service calling this gets the same refusal.
 *  - a live platform administrator (`setAsPlatformAdmin`; the existing admin-panel route), re-checked here in the
 *    transaction. An unknown organisation is 404.
 *
 * Every write is audited in the organisation's own trail in the SAME transaction (`ORGANISATION_TWO_FACTOR_REQUIREMENT_
 * CHANGED`: previous, next, changed, via), also when the value does not change (`changed: false`); an audit failure
 * rolls the change back. A real change bumps the organisation's security version. Turning it on revokes no session:
 * members without a factor are asked to set one up at their NEXT sign-in (Twenty: PROVISION_REQUIRED at sign-in only).
 * Admin Inspect sessions are refused. Both writers need a recent step-up of their OWN session (#512 review M2; 403
 * STEP_UP_REQUIRED, `organisation.two_factor_requirement.update`), like the sign-in methods on the same admin route and
 * the CEO's other organisation-security settings (AI). When the switch is sent together with sign-in methods, the
 * step-up of `OrganisationAuthProvidersService.update` covers the one transaction.
 *
 * Until the TW-2 migration (H68) the store is the pending one: reads false, writes answer 503 and change nothing.
 */
@Injectable()
export class OrganisationTwoFactorRequirementService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly audit: AuditService,
    private readonly platformAdmin: PlatformAdminService,
    private readonly securityVersion: SecurityVersionService,
    private readonly store: OrganisationTwoFactorRequirementStore,
    private readonly stepUp: StepUpReauthService,
  ) {}

  /** For `GET /workspace/security`, in the caller's transaction (bound to the caller's own organisation). */
  async viewTx(manager: EntityManager, ctx: Pick<AuthContext, 'userId' | 'organisationId' | 'inspectedBy'>): Promise<TwoFactorRequirementView> {
    const organisationId = requireOrganisation(ctx);
    const twoFactorRequired = await this.store.read(manager, organisationId);
    // An inspecting administrator never sees the switch as changeable (every mutation refuses inspection).
    const canChangeTwoFactorRequirement = !ctx.inspectedBy && (await isOrganisationCeoTx(manager, ctx.userId, organisationId));
    return { twoFactorRequired, canChangeTwoFactorRequirement };
  }

  /** For the admin-panel GET, in the caller's transaction (already bound to the target organisation and admin-checked). */
  readTx(manager: EntityManager, organisationId: string): Promise<boolean> {
    return this.store.read(manager, organisationId);
  }

  async setAsCeo(ctx: AuthContext, value: unknown): Promise<{ twoFactorRequired: boolean }> {
    this.refuseInspection(ctx);
    const next = requireBoolean(value);
    const organisationId = requireOrganisation(ctx);
    // CEO check first (a non-CEO is told 403 FORBIDDEN, not asked to step up), then the step-up, then the write, which
    // re-checks the CEO in its own transaction.
    const isCeo = await this.tenantContext.runInTenantContext(ctx, (manager) => isOrganisationCeoTx(manager, ctx.userId, organisationId));
    if (!isCeo) throw new ForbiddenException(NOT_CEO);
    await this.stepUp.assertRecentStepUp({ organisationId, workspaceId: ctx.workspaceId ?? null, userId: ctx.userId, sessionId: ctx.sessionId }, STEP_UP_ACTION);
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      if (!(await isOrganisationCeoTx(manager, ctx.userId, organisationId))) throw new ForbiddenException(NOT_CEO);
      await this.applyTx(manager, { organisationId, userId: ctx.userId }, next, 'ceo');
      return { twoFactorRequired: next };
    });
  }

  async setAsPlatformAdmin(actor: PlatformAdminTwoFactorActor, organisationId: string, value: unknown): Promise<{ twoFactorRequired: boolean }> {
    this.refuseInspection(actor);
    const next = requireBoolean(value);
    // Checked against the administrator's OWN organisation and session, before the target is touched.
    await this.stepUp.assertRecentStepUp({ organisationId: actor.organisationId, workspaceId: actor.workspaceId ?? null, userId: actor.userId, sessionId: actor.sessionId }, STEP_UP_ACTION);
    const ctx = { organisationId, workspaceId: null, userId: actor.userId, role: '', inspectedBy: undefined };
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.applyAsPlatformAdminTx(manager, actor, organisationId, next);
      return { twoFactorRequired: next };
    });
  }

  /**
   * The platform-admin write inside a transaction that is ALREADY bound to the target organisation with the actor as
   * user (e.g. the sign-in-methods update, so both changes commit or neither does). Re-checks the administrator and the
   * organisation itself; never trusts the caller's checks.
   */
  async applyAsPlatformAdminTx(manager: EntityManager, actor: Pick<AuthContext, 'userId' | 'inspectedBy'>, organisationId: string, value: unknown): Promise<void> {
    this.refuseInspection(actor);
    const next = requireBoolean(value);
    if (!(await this.platformAdmin.isPlatformAdminTx(manager, actor))) {
      throw new ForbiddenException('Only a platform administrator can manage organisation settings.');
    }
    await this.applyTx(manager, { organisationId, userId: actor.userId }, next, 'platform_admin');
  }

  // ------------------------------------------------------------------ internals

  private async applyTx(manager: EntityManager, ctx: { organisationId: string; userId: string }, next: boolean, via: 'ceo' | 'platform_admin'): Promise<void> {
    const written = await this.store.write(manager, ctx.organisationId, next);
    if (!written) throw new NotFoundException('Organisation not found.');
    const changed = written.previous !== next;
    if (changed) await this.securityVersion.bumpOrganisation(manager, ctx.organisationId);
    await this.audit.record(manager, ctx, AuditAction.ORGANISATION_TWO_FACTOR_REQUIREMENT_CHANGED, {
      entityType: 'organisation',
      entityId: ctx.organisationId,
      metadata: { previous: written.previous, next, changed, via },
    });
  }

  private refuseInspection(ctx: Pick<AuthContext, 'inspectedBy'>): void {
    if (ctx.inspectedBy) throw new ForbiddenException('This action is unavailable while inspecting another user.');
  }
}

/** Layer 2 for the value too (the DTO already requires a boolean; a CLI or job caller has no DTO). */
function requireBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'twoFactorRequired must be true or false.' });
  return value;
}

/** Fail closed: a context without an organisation can never reach the switch. */
function requireOrganisation(ctx: Pick<AuthContext, 'organisationId'>): string {
  if (!ctx.organisationId) throw new ForbiddenException(NOT_CEO);
  return ctx.organisationId;
}
