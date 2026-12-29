import { PasswordResetTokenPurpose } from '@rab/shared';
import { BadRequestException, ConflictException } from '@nestjs/common';

import { AuditAction } from '../../audit/audit.service';
import { AuthService } from './auth.service';

/**
 * #557 delta review L2: the forced password change (`AuthService.setPassword`) cancels the open own-email change FIRST
 * (request row) and then writes the user row, the reverse of the own-email `request()` (user row, then request row).
 * PostgreSQL then aborts one of the two (40P01). The forced change is retried ONCE as a fresh transaction; a second
 * deadlock and every other error are thrown unchanged, and nothing from an aborted attempt commits.
 */
const CTX = { organisationId: 'o1', workspaceId: null, userId: 'u1', role: 'manager', sessionId: 's1' };
const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });

function harness(o: { deadlocks?: number; mustReset?: boolean } = {}) {
  let deadlocksLeft = o.deadlocks ?? 0;
  const committed: string[] = [];
  const attempts: string[][] = [];
  const tenantContext = {
    runInTenantContext: jest.fn(async (_c: unknown, fn: (m: unknown) => Promise<unknown>) => {
      const pending: string[] = [];
      attempts.push(pending);
      const manager = {
        query: jest.fn(async (sql: string) => {
          if (!sql.includes('UPDATE core.email_change_request')) throw new Error(`unexpected SQL: ${sql}`);
          pending.push('emailChange.cancel');
          return [[], 0];
        }),
        findOneOrFail: jest.fn(async () => ({ id: 'u1', email: 'pat@example.test', firstName: 'Pat', mustResetPassword: o.mustReset ?? true })),
        update: jest.fn(async () => {
          if (deadlocksLeft > 0) {
            deadlocksLeft -= 1;
            throw deadlock();
          }
          pending.push('user.update');
        }),
      };
      const result = await fn(manager);
      committed.push(...pending);
      return result;
    }),
  };
  const fake = {
    tenantContext,
    passwordHashing: { hash: jest.fn(async () => 'hash') },
    securityVersion: { bumpUser: jest.fn(async (m: { query: unknown }) => void m) },
    refreshTokenService: { revokeAllForUser: jest.fn(async () => undefined) },
    auditService: { record: jest.fn(async () => undefined) },
    sendPasswordUpdatedEmail: jest.fn(async () => undefined),
  };
  const setPassword = (pw: string) => AuthService.prototype.setPassword.call(fake as unknown as AuthService, CTX as never, pw);
  return { fake, setPassword, committed, attempts };
}

const STRONG = 'A long and entirely new password 4 #557!';

describe('AuthService.setPassword: one retry on deadlock (#557 delta review L2)', () => {
  it('a deadlock victim is retried once as a fresh transaction; only the second attempt commits, audited once', async () => {
    const h = harness({ deadlocks: 1 });
    await expect(h.setPassword(STRONG)).resolves.toBeUndefined();
    expect(h.fake.tenantContext.runInTenantContext).toHaveBeenCalledTimes(2);
    expect(h.attempts[0]).toEqual(['emailChange.cancel']); // rolled back with the deadlock
    expect(h.committed).toEqual(['emailChange.cancel', 'user.update']);
    expect(h.fake.auditService.record).toHaveBeenCalledTimes(1);
    expect(h.fake.auditService.record).toHaveBeenCalledWith(expect.anything(), CTX, AuditAction.PASSWORD_CHANGED, expect.anything());
  });

  it('a second deadlock is thrown unchanged and nothing commits', async () => {
    const h = harness({ deadlocks: 2 });
    await expect(h.setPassword(STRONG)).rejects.toMatchObject({ code: '40P01' });
    expect(h.fake.tenantContext.runInTenantContext).toHaveBeenCalledTimes(2);
    expect(h.committed).toEqual([]);
    expect(h.fake.auditService.record).not.toHaveBeenCalled();
  });

  it('a refusal is never retried: "does not need to be reset" is a 409 at once, nothing commits', async () => {
    const h = harness({ mustReset: false });
    await expect(h.setPassword(STRONG)).rejects.toBeInstanceOf(ConflictException);
    expect(h.fake.tenantContext.runInTenantContext).toHaveBeenCalledTimes(1);
    expect(h.committed).toEqual([]);
  });
});

/**
 * #557 delta review L4: the completed reset by link (`AuthService.resetPassword`, the takeover-recovery path) has the
 * same inversion: cancel (request row) → consume the token → user row. The token consumed by the deadlocked attempt
 * rolls back with it, so the retry consumes it again. An invalid token is never retried.
 */
function resetHarness(o: { deadlocks?: number; invalidToken?: boolean } = {}) {
  let deadlocksLeft = o.deadlocks ?? 0;
  const committed: string[] = [];
  const tenantContext = {
    runInTenantContext: jest.fn(async (_c: unknown, fn: (m: unknown) => Promise<unknown>) => {
      const pending: string[] = [];
      const manager = {
        query: jest.fn(async (sql: string) => {
          if (sql.includes('UPDATE core.email_change_request')) {
            pending.push('emailChange.cancel');
            return [[], 0];
          }
          if (sql.includes('FROM core.user_role')) return [{ key: 'manager' }];
          throw new Error(`unexpected SQL: ${sql}`);
        }),
        findOneOrFail: jest.fn(async () => ({ id: 'u1', organisationId: 'o1', email: 'pat@example.test', firstName: 'Pat' })),
        update: jest.fn(async () => void pending.push('user.update')),
      };
      const result = await fn(manager);
      committed.push(...pending);
      return result;
    }),
  };
  const fake = {
    tenantContext,
    dataSource: { query: jest.fn(async () => [{ organisationId: 'o1', userId: 'u1' }]) },
    workspaceResolver: { resolveForUser: jest.fn(async () => null) },
    passwordResetTokenService: {
      hashToken: jest.fn(() => 'hash'),
      consume: jest.fn(async (m: { query: unknown }) => {
        void m;
        if (deadlocksLeft > 0) {
          deadlocksLeft -= 1;
          throw deadlock();
        }
        return o.invalidToken ? null : { userId: 'u1', purpose: PasswordResetTokenPurpose.FORGOT_PASSWORD, applicationTarget: 'manager_web' };
      }),
    },
    platformAdmin: { isPlatformAdminTx: jest.fn(async () => false) },
    passwordProviderPermits: jest.fn(async () => true),
    rolesForUserTx: jest.fn(async () => ['manager']),
    passwordHashing: { hash: jest.fn(async () => 'hash') },
    securityVersion: { bumpUser: jest.fn(async () => undefined) },
    refreshTokenService: { revokeAllForUser: jest.fn(async () => undefined) },
    auditService: { record: jest.fn(async () => undefined) },
    sendPasswordUpdatedEmail: jest.fn(async () => undefined),
    managerLoginUrl: jest.fn(() => 'https://manager.example.test/login'),
    // #503 (sign-in limits like Twenty): the sign-in throttle refill, only after the reset committed.
    loginLimiter: { refillAfterPasswordReset: jest.fn(async () => undefined) },
  };
  const resetPassword = () =>
    AuthService.prototype.resetPassword.call(fake as unknown as AuthService, { token: 'raw-token', newPassword: STRONG });
  return { fake, resetPassword, committed };
}

describe('AuthService.resetPassword: one retry on deadlock (#557 delta review L4)', () => {
  it('a deadlock at the token consume is retried once as a fresh transaction; the token is consumed by the retry; audited once', async () => {
    const h = resetHarness({ deadlocks: 1 });
    await expect(h.resetPassword()).resolves.toEqual({ applicationTarget: 'manager_web', managerLoginUrl: 'https://manager.example.test/login' });
    expect(h.fake.tenantContext.runInTenantContext).toHaveBeenCalledTimes(2);
    expect(h.fake.passwordResetTokenService.consume).toHaveBeenCalledTimes(2);
    expect(h.committed).toEqual(['emailChange.cancel', 'user.update']);
    expect(h.fake.auditService.record).toHaveBeenCalledTimes(1);
    expect(h.fake.auditService.record).toHaveBeenCalledWith(expect.anything(), expect.anything(), AuditAction.PASSWORD_RESET_COMPLETED, expect.anything());
    // #503's refill runs once, after the retried transaction committed (never once per attempt).
    expect(h.fake.loginLimiter.refillAfterPasswordReset).toHaveBeenCalledTimes(1);
  });

  it('a second deadlock is thrown unchanged and nothing commits', async () => {
    const h = resetHarness({ deadlocks: 2 });
    await expect(h.resetPassword()).rejects.toMatchObject({ code: '40P01' });
    expect(h.committed).toEqual([]);
    expect(h.fake.auditService.record).not.toHaveBeenCalled();
    expect(h.fake.loginLimiter.refillAfterPasswordReset).not.toHaveBeenCalled();
  });

  it('an invalid or used token is a 400 at once, never retried, and the cancel rolls back', async () => {
    const h = resetHarness({ invalidToken: true });
    await expect(h.resetPassword()).rejects.toBeInstanceOf(BadRequestException);
    expect(h.fake.tenantContext.runInTenantContext).toHaveBeenCalledTimes(1);
    expect(h.committed).toEqual([]);
    expect(h.fake.loginLimiter.refillAfterPasswordReset).not.toHaveBeenCalled();
  });
});
