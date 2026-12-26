import { HttpStatus, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

/**
 * Admin sign-in like Twenty, PR 4: the two pieces of state PR 4 needs that do not exist in the schema yet.
 *
 *  - The organisation's "Require two-factor" switch (SQL draft TW-2: `core.organisation.require_two_factor`; TW-3 checks
 *    the UPDATE policy and grants).
 *  - Issued one-time recovery codes (SQL draft TW-5: `core.mfa_issued_recovery_code`, RLS + FORCE in the same migration).
 *
 * Both are ports (abstract classes used as Nest tokens), so the SQL implementations drop in with the migrations
 * (owner decision H68) and no caller changes. Until then the PENDING implementations below are wired. They keep
 * today's behaviour exactly and fail closed:
 *  - nothing ever reads as "required" (the switch reads false, as every organisation behaves today);
 *  - no issued code ever exists (a redeem finds nothing, a revoke revokes nothing);
 *  - every WRITE answers 503, so nothing claims a change it did not make.
 *
 * Every method takes an `EntityManager` already inside `TenantContextService.runInTenantContext`. The organisation
 * is always the bound one (`core.current_org()` in the SQL implementations). It is never taken from a client.
 */

export abstract class OrganisationTwoFactorRequirementStore {
  /**
   * The bound organisation's switch. FAIL CLOSED (#512 review L4): the SQL implementation THROWS when the organisation
   * row is not visible (no tenant context, or the wrong one) instead of reading false, so a lost binding can never turn
   * the requirement off at sign-in. Only the pending store (no column yet, H68) reads false, which is how every
   * organisation behaves today.
   */
  abstract read(manager: EntityManager, organisationId: string): Promise<boolean>;

  /**
   * Sets the switch for the bound organisation. Returns the PREVIOUS value, or null when the organisation row is not
   * visible (unknown id, or not the bound tenant), in which case nothing changed.
   */
  abstract write(manager: EntityManager, organisationId: string, value: boolean): Promise<{ previous: boolean } | null>;
}

export interface IssuedRecoveryCodeRow {
  id: string;
  /** The user who issued it (a CEO of the member's organisation or a platform administrator). */
  issuedBy: string;
}

export abstract class IssuedRecoveryCodeStore {
  /**
   * Revokes every live code of `userId` and inserts the new one (hash only) with `expires_at = now() + ttl`, in the
   * caller's transaction. The organisation is the bound one; the composite FK (user_id, organisation_id) refuses a
   * member of another organisation.
   */
  abstract issue(manager: EntityManager, input: { userId: string; organisationId: string; issuedBy: string; codeHash: string; ttlMs: number }): Promise<{ expiresAt: Date }>;

  /**
   * The locking peek of the redeem path (`SELECT … FOR UPDATE`): the live, unexpired, unrevoked code with this hash,
   * or null. Run in the SAME transaction as `consume`, so a refusal between them (the PR 4a capability gate) rolls back
   * with the code still unused. The match is a hash equality done by the database on the SHA-256 of an 80-bit code
   * (no timing-sensitive comparison in application code); the presented code itself is never logged or stored.
   */
  abstract findRedeemable(manager: EntityManager, userId: string, codeHash: string): Promise<IssuedRecoveryCodeRow | null>;

  /** Marks the peeked row used. True only for the caller that flipped `used_at` from NULL (single use). */
  abstract consume(manager: EntityManager, id: string): Promise<boolean>;

  /** Revokes every live code of `userId` (redeem, the member's own disable, an admin reset). Returns how many. */
  abstract revokeAllForUser(manager: EntityManager, userId: string): Promise<number>;
}

export const TWO_FACTOR_SETTING_UNAVAILABLE = 'TWO_FACTOR_SETTING_UNAVAILABLE';
export const MFA_RECOVERY_ISSUE_UNAVAILABLE = 'MFA_RECOVERY_ISSUE_UNAVAILABLE';

/** Until TW-2/TW-3 (H68): reads "not required", refuses every write with 503. */
@Injectable()
export class PendingOrganisationTwoFactorRequirementStore extends OrganisationTwoFactorRequirementStore {
  async read(): Promise<boolean> {
    return false;
  }

  async write(): Promise<{ previous: boolean } | null> {
    throw new ServiceUnavailableException({
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      code: TWO_FACTOR_SETTING_UNAVAILABLE,
      message: 'Requiring two-factor authentication for an organisation isn’t available yet. Nothing was changed.',
    });
  }
}

/** Until TW-5 (H68): no code exists, so nothing can be redeemed; issuing refuses with 503. */
@Injectable()
export class PendingIssuedRecoveryCodeStore extends IssuedRecoveryCodeStore {
  async issue(): Promise<{ expiresAt: Date }> {
    throw new ServiceUnavailableException({
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      code: MFA_RECOVERY_ISSUE_UNAVAILABLE,
      message: 'Issuing a one-time recovery code isn’t available yet. Nothing was changed.',
    });
  }

  async findRedeemable(): Promise<IssuedRecoveryCodeRow | null> {
    return null;
  }

  async consume(): Promise<boolean> {
    return false;
  }

  async revokeAllForUser(): Promise<number> {
    return 0;
  }
}
