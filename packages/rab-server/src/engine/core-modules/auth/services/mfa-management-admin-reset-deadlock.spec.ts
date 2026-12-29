import { AuditAction, AuditService } from '../../audit/audit.service';
import { EnvironmentService } from '../../environment/environment.service';
import { PlatformAdminService } from '../../platform-admin/platform-admin.service';
import { AuthContext } from '../../tenant/auth-context.interface';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { RefreshTokenService } from '../token/services/refresh-token.service';
import { IssuedRecoveryCodeStore, OrganisationTwoFactorRequirementStore } from '../two-factor/two-factor-stores';
import { LoginAttemptLimiterService } from './login-attempt-limiter.service';
import { LoginSecondFactorPolicyService } from './login-second-factor-policy.service';
import { MfaFactorService } from './mfa-factor.service';
import { MfaLoginService } from './mfa-login.service';
import { MfaManagementService } from './mfa-management.service';
import { MfaSecurityNoticeService } from './mfa-security-notice.service';
import { OidcReauthService } from './oidc-reauth.service';
import { SecurityVersionService } from './security-version.service';
import { StepUpReauthService } from './step-up-reauth.service';

/**
 * #557 delta review L5: the platform admin's two-factor reset of another account (`MfaManagementService.adminReset`) is
 * wrapped in `retryOnceOnDeadlock`, but the retry only fires if the 40P01 reaches the wrapper. The target-organisation
 * block used to restore the administrator's binding in a `finally`, i.e. it ran one more query on the transaction that
 * PostgreSQL had just aborted; that query fails with 25P02 (in_failed_sql_transaction), which replaced the 40P01, so the
 * reset answered 500 instead of being retried.
 *
 * The transaction stand-in below behaves like PostgreSQL: once a statement fails, every later statement in the same
 * transaction throws 25P02, and writes are recorded only when the callback resolves (a throw is a rollback).
 */
const ACTOR_ORG = '00000000-0000-4000-8000-0000000a0001';
const ADMIN = '00000000-0000-4000-8000-0000000a0002';
const TARGET_ORG = '00000000-0000-4000-8000-0000000b0001';
const TARGET = '00000000-0000-4000-8000-0000000b0002';
const actor: AuthContext = { organisationId: ACTOR_ORG, workspaceId: null, userId: ADMIN, role: 'manager', sessionId: 'sid-admin' };
const input = { reason: 'Lost phone, identity checked by phone call', currentPassword: 'pw', code: '123456' };

type Tx = { pending: string[]; aborted: boolean; attempt: number };

function harness(o: { deadlocks?: number; disableFails?: boolean } = {}) {
  let deadlocksLeft = o.deadlocks ?? 0;
  let attempts = 0;
  const committed: string[] = [];
  const order: string[] = [];
  /** Every statement on an aborted transaction fails, as in PostgreSQL. */
  const guard = (m: Tx) => {
    if (m.aborted) throw Object.assign(new Error('current transaction is aborted, commands ignored until end of transaction block'), { code: '25P02' });
  };
  const fail = (m: Tx, error: Error) => {
    m.aborted = true;
    throw error;
  };
  const write = (m: Tx, op: string) => {
    guard(m);
    order.push(`${m.attempt}:${op}`);
    m.pending.push(op);
  };
  const tenantContext = {
    runInTenantContext: jest.fn(async (_c: unknown, fn: (m: unknown) => Promise<unknown>) => {
      attempts += 1;
      const tx: Tx & { query: (sql: string, params?: unknown[]) => Promise<unknown> } = {
        pending: [],
        aborted: false,
        attempt: attempts,
        query: async (sql: string, params: unknown[] = []) => {
          guard(tx);
          if (sql.includes('resolve_membership_for_user')) return [{ organisation_id: TARGET_ORG }];
          if (sql.includes('set_config')) {
            order.push(`${tx.attempt}:bind:${params[0] === TARGET_ORG ? 'target' : params[0] === ACTOR_ORG ? 'actor' : String(params[0])}`);
            return [{}];
          }
          if (sql.includes('UPDATE core.email_change_request')) {
            order.push(`${tx.attempt}:emailChange.cancel`);
            // PostgreSQL picks this transaction as the deadlock victim (a concurrent own-email confirm(): request → user).
            if (deadlocksLeft > 0) {
              deadlocksLeft -= 1;
              fail(tx, Object.assign(new Error('deadlock detected'), { code: '40P01' }));
            }
            tx.pending.push('emailChange.cancel');
            return [[], 1];
          }
          if (sql.includes('UPDATE core.user_session')) {
            write(tx, 'sessions.revoke');
            return [[], 2];
          }
          if (sql.includes('UPDATE core.refresh_token')) {
            write(tx, 'refreshTokens.revoke');
            return [[], 0];
          }
          throw new Error(`unexpected SQL: ${sql}`);
        },
      };
      const result = await fn(tx);
      committed.push(...tx.pending);
      return result;
    }),
  } as unknown as TenantContextService;
  const platformAdmin = { isPlatformAdmin: jest.fn(async () => true), isPlatformAdminTx: jest.fn(async (m: Tx) => (guard(m), false)) };
  const limiter = { admitAdminMfaReset: jest.fn(async () => undefined) };
  const stepUp = { assertProofOrRecentStepUp: jest.fn(async () => (order.push('proof'), { via: 'inline', method: 'password' })) };
  const factors = {
    state: jest.fn(async (m: Tx) => (guard(m), { totpEnabled: true })),
    disable: jest.fn(async (m: Tx) => {
      if (o.disableFails) fail(m, new Error('factor row not visible'));
      write(m, 'factor.disable');
      return true;
    }),
  };
  const issuedCodes = { revokeAllForUser: jest.fn(async (m: Tx) => write(m, 'issued.revokeAll')) };
  const securityVersion = { bumpUser: jest.fn(async (m: Tx) => write(m, 'version.bump')) };
  const audit = {
    record: jest.fn(async (m: Tx, c: { organisationId: string | null }, action: string) => write(m, `audit:${action}@${c.organisationId === TARGET_ORG ? 'target' : 'actor'}`)),
  };
  const notices = { enqueue: jest.fn(async (m: Tx) => (write(m, 'notice'), { id: 'n1', organisationId: TARGET_ORG })), publish: jest.fn() };
  const service = new MfaManagementService(
    tenantContext,
    factors as unknown as MfaFactorService,
    stepUp as unknown as StepUpReauthService,
    {} as LoginSecondFactorPolicyService,
    {} as MfaLoginService,
    audit as unknown as AuditService,
    {} as RefreshTokenService,
    securityVersion as unknown as SecurityVersionService,
    platformAdmin as unknown as PlatformAdminService,
    { get: () => undefined } as unknown as EnvironmentService,
    limiter as unknown as LoginAttemptLimiterService,
    notices as unknown as MfaSecurityNoticeService,
    {} as OidcReauthService,
    issuedCodes as unknown as IssuedRecoveryCodeStore,
    {} as OrganisationTwoFactorRequirementStore,
  );
  return { service, committed, order, stepUp, limiter, notices, tenantContext, attempts: () => attempts };
}

const ONE_RESET = [
  'factor.disable',
  'emailChange.cancel',
  'issued.revokeAll',
  'sessions.revoke',
  'refreshTokens.revoke',
  'version.bump',
  `audit:${AuditAction.MFA_RESET_BY_ADMIN}@target`,
  'notice',
  `audit:${AuditAction.MFA_RESET_BY_ADMIN}@actor`,
];

describe('MfaManagementService.adminReset: deadlock retry (#557 delta review L5)', () => {
  it('no deadlock: one transaction, the binding goes to the target organisation and back to the admin, one set of writes', async () => {
    const h = harness();
    await expect(h.service.adminReset(actor, TARGET, input)).resolves.toEqual({ reset: true, revokedSessions: 2 });
    expect(h.attempts()).toBe(1);
    expect(h.order.filter((s) => s.includes('bind:'))).toEqual(['1:bind:actor', '1:bind:target', '1:bind:actor']);
    expect(h.committed).toEqual(ONE_RESET);
    expect(h.notices.publish).toHaveBeenCalledTimes(1);
  });

  it('a 40P01 inside the target-organisation block reaches the retry (not masked by 25P02): retried once, proof asked once, one set of writes commits', async () => {
    const h = harness({ deadlocks: 1 });
    await expect(h.service.adminReset(actor, TARGET, input)).resolves.toEqual({ reset: true, revokedSessions: 2 });
    expect(h.attempts()).toBe(2);
    expect(h.stepUp.assertProofOrRecentStepUp).toHaveBeenCalledTimes(1);
    expect(h.limiter.admitAdminMfaReset).toHaveBeenCalledTimes(1);
    // Attempt 1 stops at the deadlock: no statement (no binding restore) runs on the aborted transaction.
    expect(h.order.filter((s) => s.startsWith('1:'))).toEqual(['1:bind:actor', '1:bind:target', '1:factor.disable', '1:emailChange.cancel']);
    expect(h.order.filter((s) => s.startsWith('2:') && s.includes('bind:'))).toEqual(['2:bind:actor', '2:bind:target', '2:bind:actor']);
    expect(h.committed).toEqual(ONE_RESET);
    expect(h.notices.publish).toHaveBeenCalledTimes(1);
  });

  it('a second deadlock is not retried again: the 40P01 itself propagates (never 25P02), nothing commits, no notice', async () => {
    const h = harness({ deadlocks: 2 });
    await expect(h.service.adminReset(actor, TARGET, input)).rejects.toMatchObject({ code: '40P01' });
    expect(h.attempts()).toBe(2);
    expect(h.stepUp.assertProofOrRecentStepUp).toHaveBeenCalledTimes(1);
    expect(h.committed).toEqual([]);
    expect(h.notices.publish).not.toHaveBeenCalled();
  });

  it('any other error inside the block propagates unchanged (not 25P02) and is not retried; nothing commits', async () => {
    const h = harness({ disableFails: true });
    await expect(h.service.adminReset(actor, TARGET, input)).rejects.toThrow('factor row not visible');
    expect(h.attempts()).toBe(1);
    expect(h.committed).toEqual([]);
    expect(h.notices.publish).not.toHaveBeenCalled();
  });
});
