import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { AuthContext } from '../../tenant/auth-context.interface';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { ApplicationTarget } from '../application-access';
import { OrganisationTwoFactorRequirementStore } from '../two-factor/two-factor-stores';

export type SecondFactorRequirement = 'none' | 'verify' | 'enroll';

export interface SecondFactorSubject {
  userId: string;
  organisationId: string;
  workspaceId?: string | null;
  /** Server-resolved role keys (never from the client). No longer changes the answer (R.1); kept for the callers. */
  roles: readonly string[];
  isPlatformAdmin: boolean;
  /** The session's application target, as resolved by `completeLogin` (never a client header alone). */
  applicationTarget: ApplicationTarget;
}

/**
 * The single place that decides whether a sign-in must pass a second factor BEFORE the session is issued (Twenty:
 * TWO_FACTOR_AUTHENTICATION_VERIFICATION_REQUIRED / _PROVISION_REQUIRED, `isTwoFactorAuthenticationEnforced`,
 * two-factor-authentication.service.ts:86-108).
 *
 * Owner rules R.1 (26 Dec 21:00, docs/ADMIN-SIGNIN-LIKE-TWENTY.md §R), replacing every earlier rule:
 *  - `verify`: the account HAS a confirmed TOTP factor (`core.user.totp_enabled`). Always, on every sign-in path
 *    (password, Google, Microsoft; manager_web, staff_app, venue_manager_app), for every role: nothing downgrades an
 *    enrolled account to password-only. The facts are loaded first for that reason.
 *  - `enroll`: no factor yet, and the organisation's "Require two-factor" switch is on
 *    (`OrganisationTwoFactorRequirementStore`, `core.organisation.require_two_factor`). It covers everyone in the
 *    organisation on every app (owner H67 (1a)); an older phone build is refused with CLIENT_UPDATE_REQUIRED by the
 *    PR 4a capability gate, never stranded. The sign-in is not refused: the challenge lets the person set it up.
 *  - `none` otherwise. Two-factor is OPTIONAL for everyone, platform administrators included, like Twenty. There is no
 *    server-wide requirement any more: AUTH_MFA_ENFORCE_* and AUTH_MFA_MOBILE_POLICY are retired (a value still set
 *    only logs a start-up warning, retired-second-factor-settings.ts).
 *
 * Consulted at exactly one point: `AuthService.completeLogin`, after every access gate and before any session,
 * login_history success row, audit event or provider link exists. A non-'none' answer turns the sign-in into a
 * single-use challenge (`MfaChallengeService`) and issues nothing. A database error propagates (fail closed: no session).
 */
@Injectable()
export class LoginSecondFactorPolicyService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly organisationRequirement: OrganisationTwoFactorRequirementStore,
  ) {}

  async requirementFor(subject: SecondFactorSubject): Promise<SecondFactorRequirement> {
    const facts = await this.loadFacts(subject);
    if (facts.totpEnabled) return 'verify';
    return facts.organisationRequiresTwoFactor ? 'enroll' : 'none';
  }

  /**
   * The redeem path of an issued recovery code turns the factor OFF and then re-runs `requirementFor`. Before anything
   * is consumed it must know whether that re-run could answer `enroll`, so a mobile client without `mfa-enrol` is
   * refused while the code is still unused (lead review of #507, item 3). Since R.1 that is exactly the organisation
   * switch. Runs in the caller's transaction, bound to the member's organisation.
   */
  async enrolmentCouldFollowFactorRemoval(manager: EntityManager, organisationId: string): Promise<{ organisationRequiresTwoFactor: boolean; enrolmentCouldFollow: boolean }> {
    const organisationRequiresTwoFactor = await this.organisationRequirement.read(manager, organisationId);
    return { organisationRequiresTwoFactor, enrolmentCouldFollow: organisationRequiresTwoFactor };
  }

  /**
   * `totp_enabled` is a column `crewflow_app` may read (only the secret itself is column-revoked). Runs under the user's
   * OWN tenant context.
   */
  private async loadFacts(subject: Pick<SecondFactorSubject, 'userId' | 'organisationId' | 'workspaceId'>): Promise<{ totpEnabled: boolean; organisationRequiresTwoFactor: boolean }> {
    const ctx: AuthContext = { organisationId: subject.organisationId, workspaceId: subject.workspaceId ?? null, userId: subject.userId, role: '' };
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const [user] = await manager.query<Array<{ totp_enabled: boolean }>>('SELECT totp_enabled FROM core."user" WHERE id = $1', [subject.userId]);
      if (!user) throw new Error('second-factor policy: account not visible in its own tenant context');
      const organisationRequiresTwoFactor = await this.organisationRequirement.read(manager, subject.organisationId);
      return { totpEnabled: user.totp_enabled === true, organisationRequiresTwoFactor };
    });
  }
}
