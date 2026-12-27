import { EntityManager } from 'typeorm';

/**
 * Owner H124 A1 (SQL-REVIEW §127, approved 27 Dec 22:40, built exactly as written): a password change, a completed
 * password reset, an administrator password reset and "sign out everywhere" cancel every open own-email change of that
 * user, in the SAME transaction as the password / session write (#557 review L1: a stolen session's open change to the
 * attacker's inbox must not survive the real owner's reaction). Runs as `crewflow_app` under the caller's bound
 * organisation (RLS unchanged); `cancel_reason` is free text (length <= 64), so no migration.
 *
 * The one writer of `core.email_change_request` outside EmailChangeService (tools/check-protected-table-writes.cjs): it
 * lives in engine/ because AuthService and AccountLifecycleService (engine) call it and engine/ never imports modules/.
 */
const CANCEL_OPEN_EMAIL_CHANGES_SQL = `UPDATE core.email_change_request
   SET cancelled_at = now(), cancel_reason = 'security_reset'
 WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL`;

/** Returns how many open requests were cancelled (recorded as `metadata.emailChangeCancelled` on the writer's audit). */
export async function cancelOpenEmailChangesTx(manager: EntityManager, userId: string): Promise<number> {
  const [, count] = await manager.query<[unknown[], number]>(CANCEL_OPEN_EMAIL_CHANGES_SQL, [userId]);
  return count;
}
