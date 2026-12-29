import { HttpException } from '@nestjs/common';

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
 * Owner rules R.1 (26 Dec 21:00) and H98 E: turning your own two-factor off. Drives the REAL `MfaManagementService.disable`
 * with a transaction stand-in whose writes are recorded only when the callback resolves (a throw is a rollback), so each
 * refusal asserts that nothing changed. The share lock itself on a real database:
 * __tests__/integration/two-factor-requirement-and-issued-codes.integration.spec.ts.
 */
const ORG = '00000000-0000-4000-8000-0000000f0001';
const USER = '00000000-0000-4000-8000-0000000f0002';
const ctx = (over: Partial<AuthContext> = {}): AuthContext => ({ organisationId: ORG, workspaceId: null, userId: USER, role: 'manager', sessionId: 'sid-1', ...over });

function harness(o: { switchOn?: boolean; switchOnInTx?: boolean; factorOn?: boolean; proofFails?: boolean; readFails?: boolean; deadlocks?: number } = {}) {
  let deadlocksLeft = o.deadlocks ?? 0;
  const committed: string[] = [];
  const order: string[] = [];
  const tenantContext = {
    runInTenantContext: jest.fn(async (_c: unknown, fn: (m: unknown) => Promise<unknown>) => {
      const pending: string[] = [];
      // Owner H148 (a): the transaction's first statement is the approved §127 cancel (`cancelOpenEmailChangesTx`).
      const query = jest.fn(async (sql: string) => {
        if (!sql.includes('UPDATE core.email_change_request')) throw new Error(`unexpected SQL: ${sql}`);
        order.push('emailChange.cancel');
        pending.push('emailChange.cancel');
        return [[], 0];
      });
      const result = await fn({ pending, query });
      committed.push(...pending);
      return result;
    }),
  } as unknown as TenantContextService;
  const write = (op: string) => (m: { pending: string[] }) => void m.pending.push(op);
  const requirement: OrganisationTwoFactorRequirementStore = {
    read: jest.fn(async () => {
      order.push('read');
      if (o.readFails) throw new Error('organisation not visible');
      return o.switchOn === true;
    }),
    readForShare: jest.fn(async () => {
      order.push('readForShare');
      return o.switchOnInTx ?? o.switchOn === true;
    }),
    write: jest.fn(),
  };
  const stepUp = {
    assertIdentityProof: jest.fn(async () => {
      order.push('proof');
      if (o.proofFails) throw new HttpException({ code: 'STEP_UP_MFA_INVALID' }, 403);
      return { via: 'inline', method: 'totp' };
    }),
    clearGrant: jest.fn(async () => undefined),
  };
  const factors = {
    disable: jest.fn(async (m: { pending: string[] }) => {
      order.push('factor.disable');
      // #557 delta review L2: PostgreSQL picks this transaction as a deadlock victim (a concurrent own-email request()).
      if (deadlocksLeft > 0) {
        deadlocksLeft -= 1;
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      }
      write('factor.disable')(m);
      return o.factorOn !== false;
    }),
  };
  const issuedCodes = { revokeAllForUser: jest.fn(async (m: { pending: string[] }) => write('issued.revokeAll')(m)) };
  const audit = { record: jest.fn(async (m: { pending: string[] }, _c: unknown, action: string) => write(`audit:${action}`)(m)) };
  const refreshTokens = {
    revokeAllForUser: jest.fn(async (m: { pending: string[] }) => write('sessions.revokeAll')(m)),
    revokeAllForUserExcept: jest.fn(async (m: { pending: string[] }) => write('sessions.revokeOthers')(m)),
  };
  const securityVersion = { bumpUser: jest.fn(async (m: { pending: string[] }) => write('version.bump')(m)) };
  const notices = { enqueue: jest.fn(async (m: { pending: string[] }) => (write('notice')(m), { id: 'n1', organisationId: ORG })), publish: jest.fn() };
  const service = new MfaManagementService(
    tenantContext,
    factors as unknown as MfaFactorService,
    stepUp as unknown as StepUpReauthService,
    {} as LoginSecondFactorPolicyService,
    {} as MfaLoginService,
    audit as unknown as AuditService,
    refreshTokens as unknown as RefreshTokenService,
    securityVersion as unknown as SecurityVersionService,
    {} as PlatformAdminService,
    { get: () => undefined } as unknown as EnvironmentService,
    {} as LoginAttemptLimiterService,
    notices as unknown as MfaSecurityNoticeService,
    {} as OidcReauthService,
    issuedCodes as unknown as IssuedRecoveryCodeStore,
    requirement,
  );
  return { service, committed, order, stepUp, requirement, refreshTokens, notices };
}

async function outcome(run: () => Promise<unknown>): Promise<{ status: number; body: unknown }> {
  try {
    return { status: 200, body: await run() };
  } catch (error) {
    if (error instanceof HttpException) return { status: error.getStatus(), body: error.getResponse() };
    throw error;
  }
}

describe('MfaManagementService.disable (owner rules R.1, H98 E)', () => {
  it('switch off: the factor goes off and EVERY session ends, this one included; the answer is { signedOut: true }', async () => {
    const h = harness();
    expect(await outcome(() => h.service.disable(ctx(), { currentPassword: 'pw', code: '123456' }))).toEqual({ status: 200, body: { signedOut: true } });
    expect(h.committed).toEqual(['emailChange.cancel', 'factor.disable', 'issued.revokeAll', `audit:${AuditAction.MFA_DISABLED}`, 'sessions.revokeAll', 'version.bump', 'notice']);
    expect(h.refreshTokens.revokeAllForUserExcept).not.toHaveBeenCalled();
    expect(h.stepUp.clearGrant).toHaveBeenCalledWith('sid-1');
  });

  it('H98 E: the switch is read again INSIDE the disable transaction, with the share lock, before the factor goes off', async () => {
    const h = harness();
    await h.service.disable(ctx(), { currentPassword: 'pw', code: '123456' });
    // Owner H148 (a): the open own-email change is cancelled first in the transaction (lock order: request row first).
    expect(h.order).toEqual(['read', 'proof', 'emailChange.cancel', 'readForShare', 'factor.disable']);
    expect(h.requirement.readForShare).toHaveBeenCalledWith(expect.anything(), ORG);
  });

  it('ABUSE (R.1): switch on → 403 MFA_REQUIRED_BY_ORGANISATION before the proof (no code spent), nothing changes', async () => {
    const h = harness({ switchOn: true });
    expect(await outcome(() => h.service.disable(ctx(), { currentPassword: 'pw', code: '123456' }))).toEqual({
      status: 403,
      body: { code: 'MFA_REQUIRED_BY_ORGANISATION', message: 'Your organisation requires two-factor authentication, so it can’t be turned off.' },
    });
    expect(h.stepUp.assertIdentityProof).not.toHaveBeenCalled();
    expect(h.committed).toEqual([]);
  });

  it('ABUSE (race, H98 E): the switch turned on after the first read is seen under the share lock → the same 403, the whole transaction rolls back', async () => {
    const h = harness({ switchOn: false, switchOnInTx: true });
    expect(await outcome(() => h.service.disable(ctx(), { currentPassword: 'pw', code: '123456' }))).toMatchObject({ status: 403, body: { code: 'MFA_REQUIRED_BY_ORGANISATION' } });
    expect(h.order).not.toContain('factor.disable');
    expect(h.committed).toEqual([]);
    expect(h.notices.publish).not.toHaveBeenCalled();
  });

  it('ABUSE (#557 review I2): "already off" found INSIDE the transaction → 409 MFA_NOT_ENABLED, and the H148 cancel that ran first rolls back', async () => {
    const h = harness({ factorOn: false });
    expect(await outcome(() => h.service.disable(ctx(), { currentPassword: 'pw', code: '123456' }))).toMatchObject({ status: 409, body: { code: 'MFA_NOT_ENABLED' } });
    expect(h.order).toEqual(['read', 'proof', 'emailChange.cancel', 'readForShare', 'factor.disable']);
    expect(h.committed).toEqual([]);
    expect(h.notices.publish).not.toHaveBeenCalled();
  });

  it('#557 review L2: a deadlock victim is retried ONCE as a fresh transaction; the proof is not asked again; one set of writes commits', async () => {
    const h = harness({ deadlocks: 1 });
    expect(await outcome(() => h.service.disable(ctx(), { currentPassword: 'pw', code: '123456' }))).toEqual({ status: 200, body: { signedOut: true } });
    expect(h.order).toEqual(['read', 'proof', 'emailChange.cancel', 'readForShare', 'factor.disable', 'emailChange.cancel', 'readForShare', 'factor.disable']);
    expect(h.stepUp.assertIdentityProof).toHaveBeenCalledTimes(1);
    expect(h.committed).toEqual(['emailChange.cancel', 'factor.disable', 'issued.revokeAll', `audit:${AuditAction.MFA_DISABLED}`, 'sessions.revokeAll', 'version.bump', 'notice']);
  });

  it('#557 review L2: a second deadlock is not retried again: the error propagates and nothing commits', async () => {
    const h = harness({ deadlocks: 2 });
    await expect(h.service.disable(ctx(), { currentPassword: 'pw', code: '123456' })).rejects.toMatchObject({ code: '40P01' });
    expect(h.order.filter((step) => step === 'factor.disable')).toHaveLength(2);
    expect(h.committed).toEqual([]);
    expect(h.notices.publish).not.toHaveBeenCalled();
  });

  it('fail closed: an error reading the switch aborts the disable (never "not required")', async () => {
    const h = harness({ readFails: true });
    await expect(h.service.disable(ctx(), { currentPassword: 'pw', code: '123456' })).rejects.toThrow(/not visible/);
    expect(h.stepUp.assertIdentityProof).not.toHaveBeenCalled();
    expect(h.committed).toEqual([]);
  });

  it('ABUSE (fail closed, review of #512 L1): no organisation bound → the same 403 before any read, proof or write', async () => {
    for (const organisationId of [null, undefined, '']) {
      const h = harness();
      expect(await outcome(() => h.service.disable(ctx({ organisationId: organisationId as string | null }), { currentPassword: 'pw', code: '123456' }))).toMatchObject({
        status: 403,
        body: { code: 'MFA_REQUIRED_BY_ORGANISATION' },
      });
      expect(h.order).toEqual([]);
      expect(h.stepUp.assertIdentityProof).not.toHaveBeenCalled();
      expect(h.committed).toEqual([]);
      expect(h.refreshTokens.revokeAllForUser).not.toHaveBeenCalled();
    }
  });

  it('a failed proof changes nothing and signs nobody out', async () => {
    const h = harness({ proofFails: true });
    expect((await outcome(() => h.service.disable(ctx(), { currentPassword: 'pw', code: '000000' }))).status).toBe(403);
    expect(h.committed).toEqual([]);
  });

  it('an Admin Inspect session is refused before anything is read', async () => {
    const h = harness();
    expect((await outcome(() => h.service.disable(ctx({ inspectedBy: 'admin-1' }), { currentPassword: 'pw', code: '123456' }))).status).toBe(403);
    expect(h.order).toEqual([]);
  });
});
