import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { cancelOpenEmailChangesTx } from './email-change-security-reset';

/**
 * Owner H124 A1 (SQL-REVIEW §127), H148 (a) and H169: the statement is built EXACTLY as approved, and each of the ten
 * approved call sites (four for H124 A1: setPassword, resetPassword, adminResetPassword, revokeAllSessions; four for
 * H148 (a): revokeAllOtherSessions, the two confirmEnrolment methods, disable; two for H169: the issued-recovery-code
 * redeem and the platform admin's MFA reset) runs it in its own transaction (the same
 * `manager`) and records the count on its existing audit. Behaviour (the link is then 400, the email unchanged) is
 * proven against real PostgreSQL in own-email-change.integration.spec.ts.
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
    ['AuthService.setPassword (forced password change)', './auth.service.ts', 'async setPassword(', 'AuditAction.PASSWORD_CHANGED', 'manager.update(User'],
    ['AuthService.resetPassword (reset completion)', './auth.service.ts', 'async resetPassword(', 'AuditAction.PASSWORD_RESET_COMPLETED', 'passwordResetTokenService.consume(manager'],
    ['AccountLifecycleService.adminResetPassword', './account-lifecycle.service.ts', 'async adminResetPassword(', 'AuditAction.ADMIN_PASSWORD_RESET', 'manager.update(User'],
    ['ProfileService.revokeAllSessions (sign out everywhere)', '../../../../modules/identity/services/profile.service.ts', 'async revokeAllSessions(', 'AuditAction.SESSION_REVOKED', 'liveSessionsQuery(manager'],
  ])('%s cancels with its own manager FIRST (before its row writes and the session revoke, #557 I2) and audits emailChangeCancelled', (_name, file, signature, action, firstWrite) => {
    const method = body(src(file), signature);
    const cancel = method.indexOf('cancelOpenEmailChangesTx(manager');
    const write = method.indexOf(firstWrite);
    const revoke = method.indexOf('revokeAllForUser(manager');
    const audit = method.indexOf(action);
    expect(cancel).toBeGreaterThan(-1);
    expect(method.indexOf('cancelOpenEmailChangesTx(manager', cancel + 1)).toBe(-1); // exactly once
    expect(write).toBeGreaterThan(cancel);
    expect(revoke).toBeGreaterThan(cancel);
    expect(audit).toBeGreaterThan(cancel);
    expect(method.slice(audit, method.indexOf('\n', audit))).toContain('emailChangeCancelled');
  });

  // Owner H148 (a), 28 Dec 09:00 (#557 delta review L1): the same approved statement at three more security reactions
  // (four methods: enrolment happens in Settings and at sign-in). Each cancels FIRST, before its own row writes (the
  // order confirm() uses); an enrolment refused for a wrong code throws inside the transaction, so the cancel rolls back.
  it.each([
    ['ProfileService.revokeAllOtherSessions (sign out all other devices)', '../../../../modules/identity/services/profile.service.ts', 'async revokeAllOtherSessions(', 'AuditAction.SESSION_REVOKED', 'revokeAllForUserExcept(manager', null],
    ['MfaManagementService.confirmEnrolment (two-factor on, Settings)', './mfa-management.service.ts', 'async confirmEnrolment(', 'AuditAction.MFA_ENABLED', 'factors.confirmEnrolment(manager', 'throw new EnrolmentRefused()'],
    ['MfaLoginService.confirmEnrolment (two-factor on, at sign-in)', './mfa-login.service.ts', 'async confirmEnrolment(', 'AuditAction.MFA_ENABLED', 'factors.confirmEnrolment(manager', 'throw new EnrolmentRefused()'],
    ['MfaManagementService.disable (two-factor off)', './mfa-management.service.ts', 'async disable(', 'AuditAction.MFA_DISABLED', 'factors.disable(manager', null],
  ])('H148: %s cancels with its own manager FIRST and audits emailChangeCancelled', (_name, file, signature, action, firstWrite, refusal) => {
    const method = body(src(file), signature);
    const cancel = method.indexOf('cancelOpenEmailChangesTx(manager');
    const write = method.indexOf(firstWrite);
    const audit = method.indexOf(action);
    expect(cancel).toBeGreaterThan(-1);
    expect(method.indexOf('cancelOpenEmailChangesTx(manager', cancel + 1)).toBe(-1); // exactly once
    expect(write).toBeGreaterThan(cancel);
    expect(audit).toBeGreaterThan(write);
    expect(method.slice(audit, method.indexOf('});', audit))).toContain('emailChangeCancelled');
    if (refusal) {
      // A refused code never returns null from the transaction (that would commit the cancel): it throws.
      expect(method.indexOf(refusal)).toBeGreaterThan(write);
      expect(method.slice(write, audit)).not.toMatch(/if \(!enrolled\) return null/);
      expect(method).toMatch(/instanceof EnrolmentRefused\) return null/);
    }
  });

  // #557 delta review L2/L4: the five reactions that lock the request row before the user row (the reverse of the
  // own-email request()) retry ONCE on a deadlock, as a fresh transaction around the whole runInTenantContext call.
  it.each([
    ['MfaManagementService.confirmEnrolment', './mfa-management.service.ts', 'async confirmEnrolment('],
    ['MfaLoginService.confirmEnrolment', './mfa-login.service.ts', 'async confirmEnrolment('],
    ['MfaManagementService.disable', './mfa-management.service.ts', 'async disable('],
    ['AuthService.setPassword (forced password change)', './auth.service.ts', 'async setPassword('],
    ['AuthService.resetPassword (completed reset by link)', './auth.service.ts', 'async resetPassword('],
    ['MfaLoginService.redeemIssuedCode (H169)', './mfa-login.service.ts', 'private async redeemIssuedCode('],
  ])('L2: %s wraps its transaction in retryOnceOnDeadlock', (_name, file, signature) => {
    const method = body(src(file), signature);
    const retry = method.search(/retryOnceOnDeadlock\(\(\) =>\s*this\.tenantContext\.runInTenantContext\(/);
    expect(retry).toBeGreaterThan(-1);
    expect(retry).toBeLessThan(method.indexOf('cancelOpenEmailChangesTx(manager'));
  });

  // Owner H169 (29 Dec 13:30): the two more reactions that turn two-factor off.
  it('H169: the issued-recovery-code redeem cancels after every check and before the first write, and audits emailChangeCancelled on MFA_DISABLED', () => {
    const method = body(src('./mfa-login.service.ts'), 'private async redeemIssuedCode(');
    const cancel = method.indexOf('cancelOpenEmailChangesTx(manager, login.userId)');
    expect(cancel).toBeGreaterThan(-1);
    expect(method.indexOf('cancelOpenEmailChangesTx(manager', cancel + 1)).toBe(-1);
    // After the last refusal (the capability gate) and before the first write (consume).
    expect(cancel).toBeGreaterThan(method.indexOf("throw new IssuedCodeRedeemAborted('client_update_required'"));
    expect(cancel).toBeLessThan(method.indexOf('issuedCodes.consume(manager'));
    const disabled = method.indexOf('AuditAction.MFA_DISABLED');
    expect(method.slice(disabled, method.indexOf('});', disabled))).toContain('emailChangeCancelled');
  });

  it('H169: the platform admin\'s MFA reset cancels INSIDE the target-organisation binding, after the factor is off, and both audit rows carry the count', () => {
    const method = body(src('./mfa-management.service.ts'), 'async adminReset(');
    const bindTarget = method.indexOf('await this.bind(manager, { organisationId: targetOrg, userId: actorCtx.userId })');
    const disable = method.indexOf('factors.disable(manager, targetUserId)');
    const cancel = method.indexOf('cancelOpenEmailChangesTx(manager, targetUserId)');
    const restore = method.indexOf('await this.bind(manager, actorCtx);', bindTarget);
    expect(bindTarget).toBeGreaterThan(-1);
    expect(cancel).toBeGreaterThan(disable);
    expect(disable).toBeGreaterThan(bindTarget);
    expect(restore).toBeGreaterThan(cancel);
    expect(method.indexOf('cancelOpenEmailChangesTx(manager', cancel + 1)).toBe(-1);
    expect(method.match(/AuditAction\.MFA_RESET_BY_ADMIN, \{ targetUserId, metadata: \{[^}]*emailChangeCancelled[^}]*\} \}/g)).toHaveLength(2);
    expect(method).toMatch(/retryOnceOnDeadlock\(\(\) => this\.tenantContext\.runInTenantContext\(actorCtx,/);
  });

  // #557 delta review L4: adminResetPassword runs inside its callers' transactions (user row locked first), so the retry
  // wraps those transactions.
  it.each([
    ['ManagerService.resetPassword', '../../../../modules/manager/services/manager.service.ts', /retryOnceOnDeadlock\(\(\) =>\s*this\.tenantContext\.runInTenantContext\(/],
    ['StaffService.resetPassword', '../../../../modules/staff/services/staff.service.ts', /retryOnceOnDeadlock\(\(\) =>\s*this\.tenantContext\.runInWorkspaceContext\(/],
  ])('L4: %s wraps the transaction that calls adminResetPassword in retryOnceOnDeadlock', (_name, file, wrap) => {
    const method = body(src(file), 'async resetPassword(ctx: AuthContext, id: string');
    const retry = method.search(wrap);
    expect(retry).toBeGreaterThan(-1);
    expect(retry).toBeLessThan(method.indexOf('accountLifecycle.adminResetPassword(manager'));
  });

  // #557 delta review I4: the protected-table gate tracks writes per FILE; these pins make a second statement in the file,
  // or a new caller, a reviewed change.
  const SERVER_SRC = join(__dirname, '../../../..');
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = join(dir, e.name);
      if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(full);
      return /\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) ? [full] : [];
    });

  it('the file holds exactly one email_change_request write (the approved §127 statement)', () => {
    const text = src('./email-change-security-reset.ts');
    expect(text.match(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+core\.email_change_request\b/g)).toEqual(['UPDATE core.email_change_request']);
    expect(text).toContain(APPROVED_SQL);
  });

  it('only the approved writers import cancelOpenEmailChangesTx (H124 A1 and H148 (a))', () => {
    const importers = walk(SERVER_SRC)
      .filter((f) => !f.endsWith('email-change-security-reset.ts') && /cancelOpenEmailChangesTx/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SERVER_SRC, f).split(sep).join('/'))
      .sort();
    expect(importers).toEqual([
      'engine/core-modules/auth/services/account-lifecycle.service.ts',
      'engine/core-modules/auth/services/auth.service.ts',
      'engine/core-modules/auth/services/mfa-login.service.ts',
      'engine/core-modules/auth/services/mfa-management.service.ts',
      'modules/identity/services/profile.service.ts',
    ]);
  });
});
