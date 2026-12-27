import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { cancelOpenEmailChangesTx } from './email-change-security-reset';

/**
 * Owner H124 A1 (SQL-REVIEW §127): the statement is built EXACTLY as approved, and each of the four approved writers runs
 * it in its own transaction (the same `manager`) and records the count on its existing audit. Behaviour (the link is
 * then 400, the email unchanged) is proven against real PostgreSQL in own-email-change.integration.spec.ts.
 */
const APPROVED_SQL = `UPDATE core.email_change_request
   SET cancelled_at = now(), cancel_reason = 'security_reset'
 WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL`;

describe('H124 A1: cancel the open own-email change on a password / session reset', () => {
  it('runs the approved statement verbatim, on the caller’s transaction, with only the user id bound, and returns the row count', async () => {
    const query = jest.fn(async () => [[], 2]);
    await expect(cancelOpenEmailChangesTx({ query } as never, 'user-1')).resolves.toBe(2);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(APPROVED_SQL, ['user-1']);
  });

  it('a database error propagates (the writer’s whole transaction rolls back, never a silent skip)', async () => {
    const query = jest.fn(async () => {
      throw new Error('boom');
    });
    await expect(cancelOpenEmailChangesTx({ query } as never, 'user-1')).rejects.toThrow('boom');
  });

  const src = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
  /** The body of the named method, from its signature to the next method at the same indentation. */
  const body = (text: string, signature: string) => {
    const start = text.indexOf(signature);
    if (start < 0) throw new Error(`not found: ${signature}`);
    const next = text.indexOf('\n  async ', start + signature.length);
    return text.slice(start, next < 0 ? undefined : next);
  };

  it.each([
    ['AuthService.setPassword (forced password change)', './auth.service.ts', 'async setPassword(', 'AuditAction.PASSWORD_CHANGED'],
    ['AuthService.resetPassword (reset completion)', './auth.service.ts', 'async resetPassword(', 'AuditAction.PASSWORD_RESET_COMPLETED'],
    ['AccountLifecycleService.adminResetPassword', './account-lifecycle.service.ts', 'async adminResetPassword(', 'AuditAction.ADMIN_PASSWORD_RESET'],
    ['ProfileService.revokeAllSessions (sign out everywhere)', '../../../../modules/identity/services/profile.service.ts', 'async revokeAllSessions(', 'AuditAction.SESSION_REVOKED'],
  ])('%s cancels with its own manager, after revoking sessions, and audits emailChangeCancelled', (_name, file, signature, action) => {
    const method = body(src(file), signature);
    const revoke = method.indexOf('revokeAllForUser(manager');
    const cancel = method.indexOf('cancelOpenEmailChangesTx(manager');
    const audit = method.indexOf(action);
    expect(revoke).toBeGreaterThan(-1);
    expect(cancel).toBeGreaterThan(revoke);
    expect(audit).toBeGreaterThan(cancel);
    expect(method.slice(audit, method.indexOf('\n', audit))).toContain('emailChangeCancelled');
  });
});
