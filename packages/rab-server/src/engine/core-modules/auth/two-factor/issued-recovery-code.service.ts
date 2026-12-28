import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '../../audit/audit.service';
import { PlatformAdminService } from '../../platform-admin/platform-admin.service';
import { AuthContext } from '../../tenant/auth-context.interface';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { generateIssuedRecoveryCode, hashIssuedRecoveryCode, ISSUED_RECOVERY_CODE_TTL_MS, normaliseIssuedRecoveryCode } from '../mfa/recovery-codes';
import { LoginAttemptLimiterService } from '../services/login-attempt-limiter.service';
import { MfaFactorService } from '../services/mfa-factor.service';
import { StepUpReauthService } from '../services/step-up-reauth.service';
import { isOrganisationCeoTx } from './organisation-ceo';
import { IssuedRecoveryCodeStore } from './two-factor-stores';

export interface IssuedRecoveryCode {
  /** `XXXXX-XXXXX-XXXXX-XXXXX`, shown ONCE to the issuer, never stored in clear, never logged or audited. */
  recoveryCode: string;
  expiresAt: string;
}

const NOT_CEO = { code: 'FORBIDDEN', message: 'Only the CEO can issue a recovery code for a member.' } as const;
const SELF = { code: 'MFA_RECOVERY_SELF', message: 'Use your own recovery codes or security settings for your own account.' } as const;
const NOT_ENABLED = { code: 'MFA_NOT_ENABLED', message: 'This account doesn’t have two-factor authentication turned on. Nothing was changed.' } as const;
/**
 * The answer when a non-administrator issuer targets a platform administrator (R.3) or the CEO route targets this
 * organisation's CEO: deliberately unspecific (#511 review, point 3), so a CEO is not told that a member holds the
 * platform-administrator claim. A platform-administrator issuer never gets it for an administrator target (R.3).
 */
const NOT_AVAILABLE_FOR_ACCOUNT = {
  code: 'MFA_RECOVERY_NOT_AVAILABLE',
  message: 'A recovery code can’t be issued for this account. Contact Crewflow support. Nothing was changed.',
} as const;

/** R.3/R.4: the issuer's own fresh authenticator code (Twenty's messages, two-factor-authentication-recovery.service.ts). */
const STEP_UP_REQUIRED_MESSAGE = 'Enter your two-factor authentication code to generate a recovery code.';
const ISSUER_NOT_ENROLLED = {
  code: 'STEP_UP_MFA_ENROLMENT_REQUIRED',
  message: 'Set up two-factor authentication on your own account before generating a recovery code.',
} as const;

type Outcome = { kind: 'issued'; code: string; expiresAt: Date } | { kind: 'not_found' } | { kind: 'target_is_platform_admin' } | { kind: 'target_is_ceo' } | { kind: 'not_enabled' };

/**
 * Admin sign-in like Twenty, PR 4 (plan row 5 (b), API contract 7.4b): a one-time recovery code a CEO (own organisation)
 * or a platform administrator issues for a member who has a factor and lost it. Twenty: `generateRecoveryCode`
 * (two-factor-authentication-recovery.service.ts:84-194), 20 characters in groups of 5, 1 hour, 10 issued per hour per issuer.
 *
 * Rules (layer 2 here; the routes add their guards):
 *  - Admin Inspect sessions are refused; the issuer cannot target themselves (400 MFA_RECOVERY_SELF).
 *  - CEO: the CEO check (`isOrganisationCeoTx`) in the transaction bound to the CEO's own organisation. The member is
 *    looked up under that binding (RLS), so a member of another organisation, or an unknown id, is 404, never 403.
 *  - Platform admin: `core.is_active_platform_admin` re-checked (a revoked admin is refused); the member's organisation
 *    is resolved server-side (`core.resolve_membership_for_user`) and the write is bound to it.
 *  - The issuer proves a FRESH current authenticator code of their own in the request (owner rules R.3/R.4, 26 Dec,
 *    Twenty's `assertFreshStepUpAuthenticationOrThrow`): an issuer without two-factor is 403
 *    STEP_UP_MFA_ENROLMENT_REQUIRED, a missing code 403 STEP_UP_MFA_REQUIRED, a wrong or replayed code 403
 *    STEP_UP_MFA_INVALID. No backup code, no step-up window. Checked after the role and self checks (a caller who may
 *    not issue at all burns nothing) and before the per-issuer limit and any member lookup.
 *  - A target who is an ACTIVE PLATFORM ADMINISTRATOR (R.3, like Twenty: only someone with admin-panel access may
 *    recover an administrator): a platform-administrator issuer may issue for them, on either route; any other issuer
 *    is refused (409 MFA_RECOVERY_NOT_AVAILABLE, audited `target_is_platform_admin`), deliberately unspecific so a CEO
 *    is not told that a member holds the claim. Redeeming re-checks it.
 *  - CEO route only (#512 review M4): a target who is THIS organisation's CEO too is refused (409 MFA_RECOVERY_NOT_AVAILABLE,
 *    audited `target_is_ceo`), matching ManagerService ("only a platform admin manages a CEO account"). The platform
 *    administrator route may issue for a CEO.
 *  - Every check runs BEFORE the only write (`store.issue`), and issuing revokes the member's earlier live code in the
 *    same transaction: a retried or replayed request never leaves two codes that work, only the newest one.
 *  - A code is only ever accepted at the sign-in challenge, which exists only after the member's own first factor
 *    (password or SSO) succeeded: a stolen CEO or admin session alone cannot sign in as the member.
 *  - The member must have a factor (409 MFA_NOT_ENABLED).
 *  - Per issuer ISSUED_RECOVERY_CODE_ISSUE_LIMIT (10 per hour; 429 MFA_RECOVERY_ISSUE_RATE_LIMITED; Redis down → 503).
 *  - Issuing revokes any earlier live code of the member; the code lasts 1 hour; only its SHA-256 (own hash domain) is
 *    stored. Audited (`mfa.issued_recovery_code_issued`) in the member's organisation, in the same transaction; the
 *    audit never carries the code, its hash or an email.
 *
 * Redeeming is part of the sign-in challenge (`MfaLoginService.verifyChallenge`). Until TW-5 (H68) the store is the
 * pending one, so issuing answers 503 and nothing is written.
 */
@Injectable()
export class IssuedRecoveryCodeService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly audit: AuditService,
    private readonly platformAdmin: PlatformAdminService,
    private readonly limiter: LoginAttemptLimiterService,
    private readonly factors: MfaFactorService,
    private readonly store: IssuedRecoveryCodeStore,
    private readonly stepUp: StepUpReauthService,
  ) {}

  async issueAsCeo(ctx: AuthContext, targetUserId: string, code: string | undefined): Promise<IssuedRecoveryCode> {
    this.refuseInspection(ctx);
    if (!ctx.organisationId) throw new ForbiddenException(NOT_CEO);
    const organisationId = ctx.organisationId;
    if (targetUserId === ctx.userId) throw new BadRequestException(SELF);
    // CEO check first (a non-CEO costs no issue attempt), in its own short transaction; re-checked below in the write.
    const isCeo = await this.tenantContext.runInTenantContext(ctx, (manager) => isOrganisationCeoTx(manager, ctx.userId, organisationId));
    if (!isCeo) throw new ForbiddenException(NOT_CEO);
    await this.assertIssuerStepUp(ctx, code);
    // Per-issuer limit BEFORE the member is looked up, so a probe for members costs attempts too.
    await this.limiter.admitIssuedRecoveryCode(ctx.userId);

    const outcome = await this.tenantContext.runInTenantContext(ctx, async (manager): Promise<Outcome> => {
      if (!(await isOrganisationCeoTx(manager, ctx.userId, organisationId))) throw new ForbiddenException(NOT_CEO);
      // RLS: under the CEO's own organisation, a member of any other organisation is simply not visible.
      const [member] = await manager.query<unknown[]>('SELECT 1 FROM core."user" WHERE id = $1 AND organisation_id = $2 AND deleted_at IS NULL', [targetUserId, organisationId]);
      if (!member) return { kind: 'not_found' };
      if ((await this.platformAdmin.isPlatformAdminTx(manager, { userId: targetUserId })) && !(await this.platformAdmin.isPlatformAdminTx(manager, { userId: ctx.userId }))) {
        await this.audit.record(manager, ctx, AuditAction.MFA_ISSUED_RECOVERY_CODE_REFUSED, { targetUserId, metadata: { refusal: 'target_is_platform_admin', via: 'ceo' } });
        return { kind: 'target_is_platform_admin' };
      }
      if (await isOrganisationCeoTx(manager, targetUserId, organisationId)) {
        await this.audit.record(manager, ctx, AuditAction.MFA_ISSUED_RECOVERY_CODE_REFUSED, { targetUserId, metadata: { refusal: 'target_is_ceo', via: 'ceo' } });
        return { kind: 'target_is_ceo' };
      }
      return this.issueTx(manager, { organisationId, userId: ctx.userId }, targetUserId, 'ceo');
    });
    return this.answer(outcome);
  }

  async issueAsPlatformAdmin(actorCtx: AuthContext, targetUserId: string, code: string | undefined): Promise<IssuedRecoveryCode> {
    this.refuseInspection(actorCtx);
    // Layer 2: never rely on the route guard alone (a revoked administrator is refused here).
    if (!(await this.platformAdmin.isPlatformAdmin(actorCtx))) throw new ForbiddenException('You do not have access to this. Ask an administrator if you need it.');
    if (targetUserId === actorCtx.userId) throw new BadRequestException(SELF);
    await this.assertIssuerStepUp(actorCtx, code);
    await this.limiter.admitIssuedRecoveryCode(actorCtx.userId);

    const outcome = await this.tenantContext.runInTenantContext(actorCtx, async (manager): Promise<Outcome> => {
      if (!(await this.platformAdmin.isPlatformAdminTx(manager, actorCtx))) throw new ForbiddenException('You do not have access to this. Ask an administrator if you need it.');
      const [membership] = await manager.query<Array<{ organisation_id: string }>>('SELECT organisation_id FROM core.resolve_membership_for_user($1)', [targetUserId]);
      // resolve_membership_for_user rebinds the GUCs itself; restore the actor's binding before the next step either way.
      await this.bind(manager, actorCtx);
      if (!membership) return { kind: 'not_found' };
      const targetOrg = membership.organisation_id;
      // R.3: the issuer is a live platform administrator (re-checked above), so a platform-administrator target is allowed.
      await this.bind(manager, { organisationId: targetOrg, userId: actorCtx.userId });
      // No finally-rebind (#512 review L3): a throw aborts and rolls back the whole transaction, and a statement on an
      // aborted transaction would only mask the real error (25P02 instead of, say, 23505).
      const issued = await this.issueTx(manager, { organisationId: targetOrg, userId: actorCtx.userId }, targetUserId, 'platform_admin');
      await this.bind(manager, actorCtx);
      if (issued.kind === 'issued') {
        // The administrator's own organisation records it too, in the same transaction (no code, no hash).
        await this.audit.record(manager, actorCtx, AuditAction.MFA_ISSUED_RECOVERY_CODE_ISSUED, {
          targetUserId,
          metadata: { via: 'platform_admin', targetOrganisationId: targetOrg, expiresAt: issued.expiresAt.toISOString() },
        });
      }
      return issued;
    });
    return this.answer(outcome);
  }

  // ------------------------------------------------------------------ internals

  /** In a transaction bound to the MEMBER's organisation with the issuer as user. */
  private async issueTx(manager: EntityManager, ctx: { organisationId: string; userId: string }, targetUserId: string, via: 'ceo' | 'platform_admin'): Promise<Outcome> {
    // #512 review L2: lock the member's row first, so a concurrent factor disable or reset (which bumps the security
    // version on this row) cannot interleave with the read below. A code that still outlives a disable is dead anyway:
    // redeeming needs the factor ON (`factors.disable` must succeed) and enrolling again revokes every issued code.
    await manager.query('SELECT 1 FROM core."user" WHERE id = $1 FOR NO KEY UPDATE', [targetUserId]);
    const state = await this.factors.state(manager, targetUserId);
    if (!state) return { kind: 'not_found' };
    if (!state.totpEnabled) return { kind: 'not_enabled' };
    const code = generateIssuedRecoveryCode();
    const { expiresAt } = await this.store.issue(manager, {
      userId: targetUserId,
      organisationId: ctx.organisationId,
      issuedBy: ctx.userId,
      codeHash: hashIssuedRecoveryCode(normaliseIssuedRecoveryCode(code)!),
      ttlMs: ISSUED_RECOVERY_CODE_TTL_MS,
    });
    await this.audit.record(manager, ctx, AuditAction.MFA_ISSUED_RECOVERY_CODE_ISSUED, { targetUserId, metadata: { via, expiresAt: expiresAt.toISOString() } });
    return { kind: 'issued', code, expiresAt };
  }

  private answer(outcome: Outcome): IssuedRecoveryCode {
    switch (outcome.kind) {
      case 'not_found':
        throw new NotFoundException();
      case 'target_is_platform_admin':
        throw new ConflictException(NOT_AVAILABLE_FOR_ACCOUNT);
      case 'target_is_ceo':
        throw new ConflictException(NOT_AVAILABLE_FOR_ACCOUNT);
      case 'not_enabled':
        throw new ConflictException(NOT_ENABLED);
      case 'issued':
        return { recoveryCode: outcome.code, expiresAt: outcome.expiresAt.toISOString() };
    }
  }

  private async assertIssuerStepUp(ctx: AuthContext, code: string | undefined): Promise<void> {
    await this.stepUp.assertFreshCurrentCode(ctx, code, { requiredMessage: STEP_UP_REQUIRED_MESSAGE, notEnabled: new ForbiddenException(ISSUER_NOT_ENROLLED) });
  }

  private refuseInspection(ctx: AuthContext): void {
    if (ctx.inspectedBy) throw new ForbiddenException('This is not available while inspecting another account.');
  }

  private async bind(manager: EntityManager, ctx: { organisationId: string | null; userId: string }): Promise<void> {
    await manager.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.user_id', $2, true)`, [ctx.organisationId ?? '', ctx.userId]);
  }
}
