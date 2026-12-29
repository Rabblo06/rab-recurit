import { ConflictException } from '@nestjs/common';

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
