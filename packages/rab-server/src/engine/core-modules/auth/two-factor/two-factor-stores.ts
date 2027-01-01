import { HttpStatus, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import {
  ISSUED_RECOVERY_CODE_CONSUME_SQL,
  ISSUED_RECOVERY_CODE_INSERT_SQL,
  ISSUED_RECOVERY_CODE_PEEK_SQL,
  ISSUED_RECOVERY_CODE_REVOKE_LIVE_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_LOCK_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_READ_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_SHARE_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_WRITE_SQL,
} from '../../../../database/typeorm/core/mfa-issued-recovery-code-sql';
import { ISSUED_RECOVERY_CODE_TTL_MS } from '../mfa/recovery-codes';

/**
 * Admin sign-in like Twenty, PR 4: the two pieces of state PR 4 needs that do not exist in the schema yet.
 *
 *  - The organisation's "Require two-factor" switch (SQL draft TW-2: `core.organisation.require_two_factor`; TW-3 checks
 *    the UPDATE policy and grants).
 *  - Issued one-time recovery codes (SQL draft TW-5: `core.mfa_issued_recovery_code`, RLS + FORCE in the same migration).
 *
 * Both are ports (abstract classes used as Nest tokens). The SQL implementations (owner decision H68: TW-2 runtime
 * revision 2 and TW-5 §5.4 revision 4, migrations OrganisationRequireTwoFactor1786724411000 and
 * MfaIssuedRecoveryCode1786724412000) are the ones wired in AuthModule. The PENDING implementations are kept for unit
 * specs that pin the pre-migration behaviour; they fail closed:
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
   * H98 E: the same answer, read with a SHARE lock on the organisation row, held until the caller's transaction ends.
   * Used by the factor disable so the switch cannot be turned on between this read and the disable commit. Fails
   * closed like `read`.
   */
  abstract readForShare(manager: EntityManager, organisationId: string): Promise<boolean>;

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
   * The locking peek of the redeem path (`SELECT … FOR NO KEY UPDATE`, TW-5 revision 4): the live, unexpired, unrevoked code with this hash,
   * or null. Run in the SAME transaction as `consume`, so a refusal between them (the PR 4a capability gate) rolls back
   * with the code still unused. The match is a hash equality done by the database on the SHA-256 of a 100-bit code
   * (20 Crockford base32 symbols; no timing-sensitive comparison in application code); the presented code itself is never
   * logged or stored.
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

  async readForShare(): Promise<boolean> {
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

/**
 * TW-2 runtime revision 2 (SQL-REVIEW §110). Runs as crewflow_app inside the caller's tenant transaction; RLS
 * (`organisation_self`, FORCE) makes any organisation but the bound one invisible.
 */
@Injectable()
export class SqlOrganisationTwoFactorRequirementStore extends OrganisationTwoFactorRequirementStore {
  async read(manager: EntityManager, organisationId: string): Promise<boolean> {
    const [row] = await manager.query<Array<{ require_two_factor: boolean }>>(ORGANISATION_REQUIRE_TWO_FACTOR_READ_SQL, [organisationId]);
    // Fail closed (#512 review L4): an invisible organisation is an error, never "not required".
    if (!row) throw new Error('two-factor requirement: organisation not visible in the bound tenant context');
    return row.require_two_factor === true;
  }

  async readForShare(manager: EntityManager, organisationId: string): Promise<boolean> {
    const [row] = await manager.query<Array<{ require_two_factor: boolean }>>(ORGANISATION_REQUIRE_TWO_FACTOR_SHARE_SQL, [organisationId]);
    if (!row) throw new Error('two-factor requirement: organisation not visible in the bound tenant context');
    return row.require_two_factor === true;
  }

  async write(manager: EntityManager, organisationId: string, value: boolean): Promise<{ previous: boolean } | null> {
    const [row] = await manager.query<Array<{ require_two_factor: boolean }>>(ORGANISATION_REQUIRE_TWO_FACTOR_LOCK_SQL, [organisationId]);
    if (!row) return null;
    await manager.query(ORGANISATION_REQUIRE_TWO_FACTOR_WRITE_SQL, [organisationId, value]);
    return { previous: row.require_two_factor === true };
  }
}

/**
 * TW-5 §5.4 revision 4 (SQL-REVIEW §110). Runs as crewflow_app inside the caller's tenant transaction, bound to the
 * MEMBER's organisation; every statement is pinned to `core.current_org()`, and the RESTRICTIVE INSERT policy refuses an
 * issuer other than the bound user.
 */
@Injectable()
export class SqlIssuedRecoveryCodeStore extends IssuedRecoveryCodeStore {
  async issue(manager: EntityManager, input: { userId: string; organisationId: string; issuedBy: string; codeHash: string; ttlMs: number }): Promise<{ expiresAt: Date }> {
    // The lifetime is fixed in SQL (`now() + interval '1 hour'`; the table CHECK caps it at 1 hour), never by a caller.
    if (input.ttlMs !== ISSUED_RECOVERY_CODE_TTL_MS) throw new Error('issued recovery code: the reviewed lifetime is exactly 1 hour');
    await manager.query(ISSUED_RECOVERY_CODE_REVOKE_LIVE_SQL, [input.userId]);
    await manager.query(ISSUED_RECOVERY_CODE_INSERT_SQL, [input.userId, input.issuedBy, input.codeHash]);
    // Display only: the database sets the real deadline (now() + 1 hour) and every redeem checks it against now().
    return { expiresAt: new Date(Date.now() + ISSUED_RECOVERY_CODE_TTL_MS) };
  }

  async findRedeemable(manager: EntityManager, userId: string, codeHash: string): Promise<IssuedRecoveryCodeRow | null> {
    const [row] = await manager.query<Array<{ id: string; issued_by: string }>>(ISSUED_RECOVERY_CODE_PEEK_SQL, [userId, codeHash]);
    return row ? { id: row.id, issuedBy: row.issued_by } : null;
  }

  async consume(manager: EntityManager, id: string): Promise<boolean> {
    const rows = await manager.query<Array<{ id: string }>>(ISSUED_RECOVERY_CODE_CONSUME_SQL, [id]);
    return rowsOf(rows).length === 1;
  }

  async revokeAllForUser(manager: EntityManager, userId: string): Promise<number> {
    const result = await manager.query(ISSUED_RECOVERY_CODE_REVOKE_LIVE_SQL, [userId]);
    return affectedOf(result);
  }
}

/** TypeORM's postgres driver returns `[rows, affected]` for UPDATE … RETURNING and `[[], affected]` for a plain UPDATE. */
function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result) && result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') return result[0] as T[];
  return Array.isArray(result) ? (result as T[]) : [];
}

function affectedOf(result: unknown): number {
  if (Array.isArray(result) && result.length === 2 && typeof result[1] === 'number') return result[1];
  return 0;
}
