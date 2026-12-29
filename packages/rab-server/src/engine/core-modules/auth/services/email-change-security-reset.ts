import { EntityManager } from 'typeorm';

/**
 * Owner H124 A1 (SQL-REVIEW §127, approved 27 Dec 22:40, built exactly as written), owner H148 (a) (28 Dec 09:00) and
 * owner H169 (29 Dec 13:30):
 * the security reactions below cancel every open own-email change of that user, in the SAME transaction as their own
 * password / session / factor write (#557 review L1: a stolen session's open change to the attacker's inbox must not
 * survive the real owner's reaction). The ten call sites:
 *  - H124 A1: `AuthService.setPassword` (forced password change), `AuthService.resetPassword` (completed reset by link),
 *    `AccountLifecycleService.adminResetPassword`, `ProfileService.revokeAllSessions` (sign out everywhere);
 *  - H148 (a): `ProfileService.revokeAllOtherSessions` (sign out other devices), `MfaManagementService.confirmEnrolment`
 *    and `MfaLoginService.confirmEnrolment` (two-factor on, in Settings and at sign-in), `MfaManagementService.disable`
 *    (two-factor off);
 *  - H169: `MfaLoginService` redeeming an administrator-issued recovery code at sign-in (two-factor off), and
 *    `MfaManagementService.adminReset` (the platform admin's MFA reset), which runs it bound to the TARGET's organisation.
 * Each runs it FIRST in its transaction, except `adminResetPassword` (its callers lock the user row first), the redeem
 * (after every check and before its first write, so the issuer-bound read still comes before any write) and `adminReset`
 * (after the factor is off, inside the target-organisation binding, because its refusals return rather than throw). Runs as `crewflow_app` under the bound organisation (RLS unchanged: the table's policy is the bound
 * organisation); `cancel_reason` is free text (length <= 64), so no migration.
 *
 * The one writer of `core.email_change_request` outside EmailChangeService (tools/check-protected-table-writes.cjs): it
 * lives in engine/ because AuthService, AccountLifecycleService and the MFA services (engine) call it, and engine/ never
 * imports modules/.
 */
const CANCEL_OPEN_EMAIL_CHANGES_SQL = `UPDATE core.email_change_request
   SET cancelled_at = now(), cancel_reason = 'security_reset'
 WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL`;

/** Returns how many open requests were cancelled (recorded as `metadata.emailChangeCancelled` on the writer's audit). */
export async function cancelOpenEmailChangesTx(manager: EntityManager, userId: string): Promise<number> {
  const [, count] = await manager.query<[unknown[], number]>(CANCEL_OPEN_EMAIL_CHANGES_SQL, [userId]);
  return count;
}
