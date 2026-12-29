import { HttpException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import { AuditAction, AuditService } from '../../audit/audit.service';
import { PlatformAdminService } from '../../platform-admin/platform-admin.service';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { WorkspaceResolverService } from '../../tenant/workspace-resolver.service';
import { RefreshTokenService } from '../token/services/refresh-token.service';
import { AuthService, RequestMeta } from './auth.service';
import { LoginAttemptLimiterService } from './login-attempt-limiter.service';
import { LoginSecondFactorPolicyService, SecondFactorRequirement } from './login-second-factor-policy.service';
import { MfaChallengeService, PendingLogin } from './mfa-challenge.service';
import { OrganisationAuthProvidersService } from './organisation-auth-providers.service';
import { PasswordHashingService } from './password-hashing.service';
import { UserAuthIdentityService } from './user-auth-identity.service';

/**
 * Admin sign-in like Twenty, PR 4a (API contract §7 C7, tw-ADMIN-SIGNIN-LIKE-TWENTY.md): a MOBILE sign-in whose
 * requirement is `enroll` needs `mfa-enrol` in X-Client-Capabilities, exactly as `verify` needs `mfa-verify`. Without it
 * the answer is 409 CLIENT_UPDATE_REQUIRED (set-up wording), and NO challenge, session, login_history success row or token
 * exists; the refusal is audited as MFA_CLIENT_UPDATE_REQUIRED. Web never reads the header.
 *
 * Drives the REAL AuthService.login / signInWithProvider down to the one convergence point (`completeLogin`), with every
 * collaborator other than the policy answer faked. A call that would write a session, a success row or a challenge is
 * recorded, so each case asserts what did NOT happen. The real-HTTP version is
 * __tests__/integration/login-second-factor-gate.integration.spec.ts.
 *
 * Google sign-in: Crewflow's Google flow is a browser redirect (`OAuthSignInFlowService`), so it always reaches
 * completeLogin as a web sign-in (`mobile = false`, target `manager_web`), and the mobile apps have no Google button. The
 * Google cases therefore pin that the header changes nothing there: present, missing or garbage, enrolment proceeds.
 */
const ORG = '00000000-0000-4000-8000-00000000e001';
const USER = '00000000-0000-4000-8000-00000000e002';
const PASSWORD = 'enrol capability spec passphrase';

type Outcome = { status: number; body: Record<string, unknown> };

async function harness(requirement: SecondFactorRequirement, roles: string[] = ['manager']) {
  const writes: string[] = [];
  const manager = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('security_version FROM core."user"')) return [{ security_version: 1 }];
      // Owner H71 (a, #499): completeLogin re-reads the "password sign-in" switch FOR SHARE in the session transaction.
      if (sql.includes('SELECT password_auth_enabled FROM core.organisation WHERE id = $1 FOR SHARE')) return [{ password_auth_enabled: true }];
      if (/INSERT INTO core\.login_history/.test(sql) && /true/.test(sql)) writes.push('login_history_success');
      return [];
    }),
    createQueryBuilder: jest.fn(() => {
      const qb: Record<string, unknown> = {};
      for (const m of ['innerJoin', 'where', 'select']) qb[m] = () => qb;
      qb.getRawMany = async () => roles.map((key) => ({ key }));
      return qb;
    }),
    findOne: jest.fn(async () => ({ id: USER, organisationId: ORG, email: 'enrol@example.test', firstName: 'En', status: 'active', mustResetPassword: false })),
  };
  const dataSource = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('core.auth_find_users_by_email')) {
        return [{ id: USER, organisationId: ORG, email: 'enrol@example.test', passwordHash: 'hash', status: 'active', mustResetPassword: false, firstName: 'En' }];
      }
      if (sql.includes('organisation_is_suspended')) return [{ organisation_is_suspended: false }];
      if (/INSERT INTO core\.login_history/.test(sql) && /true/.test(sql)) writes.push('login_history_success');
      return [];
    }),
  };
  const audit = { record: jest.fn(async () => undefined) };
  const challenges = { create: jest.fn(async () => ({ token: 'mfc_test', expiresAt: new Date(Date.now() + 300_000) })) };
  const limiter = { admit: jest.fn(async () => undefined), recordSuccess: jest.fn(async () => undefined) };
  const refreshTokenService = { issue: jest.fn(async () => { writes.push('session'); throw new Error('no session may be issued in this spec'); }) };
  const moduleRef = await Test.createTestingModule({
    providers: [
      AuthService,
      { provide: DataSource, useValue: dataSource },
      { provide: TenantContextService, useValue: { runInTenantContext: (_ctx: unknown, fn: (m: unknown) => unknown) => fn(manager) } },
      { provide: PasswordHashingService, useValue: { verify: jest.fn(async () => true) } },
      { provide: LoginAttemptLimiterService, useValue: limiter },
      { provide: PlatformAdminService, useValue: { isPlatformAdmin: jest.fn(async () => false) } },
      { provide: WorkspaceResolverService, useValue: { resolveForUser: jest.fn(async () => 'ws-1') } },
      {
        provide: OrganisationAuthProvidersService,
        useValue: { systemEnabled: () => ({ password: true }), getEffective: async () => ({ password: true }), assertProviderEnabledOrThrow: async () => undefined },
      },
      { provide: UserAuthIdentityService, useValue: { findLinkedUser: jest.fn(async () => ({ userId: USER, organisationId: ORG })) } },
      { provide: LoginSecondFactorPolicyService, useValue: { requirementFor: jest.fn(async () => requirement) } },
      { provide: MfaChallengeService, useValue: challenges },
      { provide: AuditService, useValue: audit },
      { provide: RefreshTokenService, useValue: refreshTokenService },
    ],
  })
    .useMocker(() => ({}))
    .compile();
  const auth = moduleRef.get(AuthService);
  const outcome = async (run: () => Promise<unknown>): Promise<Outcome> => {
    try {
      await run();
      return { status: 200, body: {} };
    } catch (error) {
      if (error instanceof HttpException) return { status: error.getStatus(), body: error.getResponse() as Record<string, unknown> };
      // Only the faked session issue throws a plain Error: the gate let the sign-in through to it.
      return { status: -1, body: { error: (error as Error).message } };
    }
  };
  const meta = (caps?: string[]): RequestMeta => ({ ip: '203.0.113.7', userAgent: 'jest', ...(caps ? { clientCapabilities: caps } : {}) });
  const password = (caps: string[] | undefined, mobile: boolean, applicationTarget?: 'manager_web' | 'staff_app' | 'venue_manager_app') =>
    outcome(() => auth.login({ email: 'enrol@example.test', password: PASSWORD, ...(applicationTarget ? { applicationTarget } : {}) }, meta(caps), mobile));
  const google = (caps: string[] | undefined) => outcome(() => auth.signInWithProvider('google', { subject: 'g-sub', email: 'enrol@example.test', emailVerified: true }, meta(caps)));
  const audited = (action: string) => audit.record.mock.calls.filter((call) => (call as unknown[])[2] === action).map((call) => (call as unknown[])[3]);
  return { password, google, challenges, writes, audited, recordSuccess: limiter.recordSuccess, auth, outcome, meta, policy: moduleRef.get(LoginSecondFactorPolicyService) };
}

const ENROL_REFUSAL = {
  code: 'CLIENT_UPDATE_REQUIRED',
  message: 'Your account needs two-factor set up, and this version of the app can’t do that. Update Crewflow, or set up two-factor in the web console first and then sign in here.',
};

describe('the mfa-enrol capability gate at sign-in (PR 4a, contract §7 C7)', () => {
  describe('password sign-in, requirement enroll', () => {
    it('mobile WITH mfa-enrol: the usual 409 SECOND_FACTOR_REQUIRED enroll challenge', async () => {
      const h = await harness('enroll');
      const res = await h.password(['mfa-verify', 'mfa-enrol'], true);
      expect(res).toMatchObject({ status: 409, body: { code: 'SECOND_FACTOR_REQUIRED', requirement: 'enroll', challengeToken: 'mfc_test' } });
      expect(h.challenges.create).toHaveBeenCalledTimes(1);
      expect(h.audited(AuditAction.MFA_CHALLENGE_ISSUED)).toHaveLength(1);
      expect(h.audited(AuditAction.MFA_CLIENT_UPDATE_REQUIRED)).toHaveLength(0);
      expect(h.writes).toEqual([]);
    });

    it.each([
      ['no header at all (an old build)', undefined],
      ['an empty list', []],
      ['mfa-verify only (can type a code, has no set-up screen)', ['mfa-verify']],
      ['a look-alike token', ['mfa-enroll']],
    ])('mobile with %s: 409 CLIENT_UPDATE_REQUIRED (set-up wording); no challenge, session, success row or token; audited', async (_name, caps) => {
      const h = await harness('enroll');
      const res = await h.password(caps, true);
      expect(res.status).toBe(409);
      expect(res.body).toEqual(ENROL_REFUSAL);
      expect(res.body).not.toHaveProperty('challengeToken');
      expect(h.challenges.create).not.toHaveBeenCalled();
      expect(h.recordSuccess).not.toHaveBeenCalled();
      expect(h.writes).toEqual([]);
      expect(h.audited(AuditAction.MFA_CHALLENGE_ISSUED)).toHaveLength(0);
      expect(h.audited(AuditAction.MFA_CLIENT_UPDATE_REQUIRED)).toEqual([
        { targetUserId: USER, metadata: { requirement: 'enroll', authProvider: 'password', applicationTarget: 'staff_app', requiredCapability: 'mfa-enrol' } },
      ]);
    });

    it('a mobile target requested without the mobile header is still gated (any target other than manager_web)', async () => {
      const h = await harness('enroll');
      const res = await h.password(['mfa-verify'], false, 'staff_app');
      expect(res).toEqual({ status: 409, body: ENROL_REFUSAL });
      expect(h.challenges.create).not.toHaveBeenCalled();
      expect(h.recordSuccess).not.toHaveBeenCalled();
      expect(h.writes).toEqual([]);
    });

    it('web (manager_web, not mobile): unchanged — the header is never read and enrolment proceeds, with or without it', async () => {
      for (const caps of [undefined, [], ['mfa-enrol'], ['garbage']]) {
        const h = await harness('enroll');
        const res = await h.password(caps, false);
        expect(res).toMatchObject({ status: 409, body: { code: 'SECOND_FACTOR_REQUIRED', requirement: 'enroll' } });
        expect(h.audited(AuditAction.MFA_CLIENT_UPDATE_REQUIRED)).toHaveLength(0);
      }
    });
  });

  describe('password sign-in, requirement verify (unchanged, and the tokens are not interchangeable)', () => {
    it('mobile with mfa-enrol only: 409 CLIENT_UPDATE_REQUIRED with the code wording — mfa-enrol never satisfies verify', async () => {
      const h = await harness('verify');
      const res = await h.password(['mfa-enrol'], true);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        code: 'CLIENT_UPDATE_REQUIRED',
        message: 'Update Crewflow to sign in. Your account uses two-factor authentication, and this version of the app can’t ask for your code.',
      });
      expect(h.challenges.create).not.toHaveBeenCalled();
      expect(h.recordSuccess).not.toHaveBeenCalled();
      expect(h.writes).toEqual([]);
      expect(h.audited(AuditAction.MFA_CLIENT_UPDATE_REQUIRED)[0]).toMatchObject({ metadata: { requirement: 'verify', requiredCapability: 'mfa-verify' } });
    });

    it('mobile with mfa-verify: the verify challenge, as before', async () => {
      const h = await harness('verify');
      expect(await h.password(['mfa-verify'], true)).toMatchObject({ status: 409, body: { code: 'SECOND_FACTOR_REQUIRED', requirement: 'verify' } });
    });
  });

  it("requirement none: the header can only enable a path — an old mobile build with no factor required is never refused by it", async () => {
    const h = await harness('none');
    const res = await h.password(undefined, true);
    // It reaches session issue (faked to throw here), so the gate let it through.
    expect(res.status).toBe(-1);
    expect(h.writes).toContain('session');
    expect(h.challenges.create).not.toHaveBeenCalled();
  });

  describe('Google sign-in (always a web sign-in in Crewflow)', () => {
    it.each([
      ['mfa-enrol present', ['mfa-verify', 'mfa-enrol']],
      ['mfa-enrol missing', undefined],
      ['mfa-verify only', ['mfa-verify']],
    ])('%s: enrolment proceeds (409 SECOND_FACTOR_REQUIRED enroll), never CLIENT_UPDATE_REQUIRED', async (_name, caps) => {
      const h = await harness('enroll');
      const res = await h.google(caps);
      expect(res).toMatchObject({ status: 409, body: { code: 'SECOND_FACTOR_REQUIRED', requirement: 'enroll', challengeToken: 'mfc_test' } });
      expect(h.audited(AuditAction.MFA_CLIENT_UPDATE_REQUIRED)).toHaveLength(0);
      expect(h.audited(AuditAction.MFA_CHALLENGE_ISSUED)[0]).toMatchObject({ metadata: { requirement: 'enroll', authProvider: 'google', applicationTarget: 'manager_web' } });
      expect(h.writes).toEqual([]);
    });
  });
});

/**
 * PR 4 (API contract 7.4b): after an issued recovery code turned the factor off, `completeChallengedLogin` re-runs the
 * second-factor gate (`afterFactorRemoved`) instead of skipping it, and every answer carries `twoFactorTurnedOff: true`.
 */
describe('completeChallengedLogin after an issued recovery code removed the factor (PR 4)', () => {
  const pending = (mobile: boolean, requestedApplicationTarget: PendingLogin['requestedApplicationTarget'] = null): PendingLogin => ({
    v: 1,
    requirement: 'verify',
    userId: USER,
    organisationId: ORG,
    email: 'enrol@example.test',
    firstName: 'En',
    status: 'active',
    mustResetPassword: false,
    authProvider: 'password',
    mobile,
    requestedApplicationTarget,
    providerLink: null,
    securityVersion: 1,
    createdAt: Date.now(),
  });

  it("the organisation requires two-factor: 409 SECOND_FACTOR_REQUIRED 'enroll' with a fresh challenge and twoFactorTurnedOff", async () => {
    const h = await harness('enroll');
    const res = await h.outcome(() => h.auth.completeChallengedLogin(pending(false), h.meta(), { afterFactorRemoved: true }));
    expect(res).toMatchObject({ status: 409, body: { code: 'SECOND_FACTOR_REQUIRED', requirement: 'enroll', challengeToken: 'mfc_test', twoFactorTurnedOff: true } });
    expect(h.policy.requirementFor).toHaveBeenCalledTimes(1);
    expect(h.writes).toEqual([]);
  });

  it('a mobile client without mfa-enrol (a race after the pre-check): CLIENT_UPDATE_REQUIRED still says two-factor was turned off', async () => {
    const h = await harness('enroll');
    const res = await h.outcome(() => h.auth.completeChallengedLogin(pending(true), h.meta(['mfa-verify']), { afterFactorRemoved: true }));
    expect(res).toMatchObject({ status: 409, body: { code: 'CLIENT_UPDATE_REQUIRED', twoFactorTurnedOff: true } });
    expect(h.challenges.create).not.toHaveBeenCalled();
  });

  it("not required any more: the gate re-runs, answers 'none', and the sign-in goes on to the session", async () => {
    const h = await harness('none');
    const res = await h.outcome(() => h.auth.completeChallengedLogin(pending(false), h.meta(), { afterFactorRemoved: true }));
    expect(res.status).toBe(-1); // reached the (faked) session issue
    expect(h.policy.requirementFor).toHaveBeenCalledTimes(1);
  });

  it('the ordinary verified path still skips the gate and never adds twoFactorTurnedOff', async () => {
    const h = await harness('enroll');
    const res = await h.outcome(() => h.auth.completeChallengedLogin(pending(false), h.meta()));
    expect(res.status).toBe(-1);
    expect(h.policy.requirementFor).not.toHaveBeenCalled();
  });
});
