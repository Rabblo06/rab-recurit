import { ForbiddenException, HttpException } from '@nestjs/common';

import { AuditAction, AuditService } from '../../audit/audit.service';
import { PlatformAdminService } from '../../platform-admin/platform-admin.service';
import { AuthContext } from '../../tenant/auth-context.interface';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { hashIssuedRecoveryCode, ISSUED_RECOVERY_CODE_TTL_MS, normaliseIssuedRecoveryCode } from '../mfa/recovery-codes';
import { LoginAttemptLimiterService } from '../services/login-attempt-limiter.service';
import { MfaFactorService } from '../services/mfa-factor.service';
import { StepUpReauthService } from '../services/step-up-reauth.service';
import { IssuedRecoveryCodeService } from './issued-recovery-code.service';
import { ORGANISATION_CEO_CHECK_SQL } from './organisation-ceo';
import { IssuedRecoveryCodeStore, MFA_RECOVERY_ISSUE_UNAVAILABLE, PendingIssuedRecoveryCodeStore } from './two-factor-stores';

/**
 * PR 4 (API contract 7.4b): issuing a member's one-time recovery code. Every denial is asserted on the SERVICE called
 * directly (layer 2), and each asserts that nothing was issued. The CEO definition and cross-organisation visibility on
 * a real database: __tests__/integration/two-factor-requirement-and-issued-codes.integration.spec.ts.
 */
const ORG = '00000000-0000-4000-8000-0000000d0001';
const ADMIN_ORG = '00000000-0000-4000-8000-0000000d0002';
const CEO = '00000000-0000-4000-8000-0000000d0003';
const MEMBER = '00000000-0000-4000-8000-0000000d0004';
const ADMIN = '00000000-0000-4000-8000-0000000d0005';
/** The issuer's own current authenticator code (R.3/R.4). */
const TOTP = '123456';

interface Opts {
  isCeo?: boolean;
  actorIsAdmin?: boolean;
  targetIsAdmin?: boolean;
  targetIsCeo?: boolean;
  memberVisible?: boolean;
  membershipOrg?: string | null;
  totpEnabled?: boolean | null;
  store?: IssuedRecoveryCodeStore;
  limited?: boolean;
  /** The ISSUER has no factor of their own. */
  issuerNotEnrolled?: boolean;
}

function harness(o: Opts = {}) {
  const sql: Array<{ text: string; params: unknown[] }> = [];
  const manager = {
    query: jest.fn(async (text: string, params: unknown[] = []) => {
      sql.push({ text, params });
      if (text === ORGANISATION_CEO_CHECK_SQL) return [{ is_ceo: params[0] === MEMBER ? o.targetIsCeo === true : o.isCeo === true }];
      if (text.includes('FROM core."user" WHERE id = $1 AND organisation_id = $2')) return o.memberVisible === false ? [] : [{ '?column?': 1 }];
      if (text.includes('resolve_membership_for_user')) return o.membershipOrg === null ? [] : [{ organisation_id: o.membershipOrg ?? ORG }];
      return [];
    }),
  };
  const tenantContext = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => unknown) => fn(manager)) } as unknown as TenantContextService;
  const audit = { record: jest.fn(async () => undefined) };
  const platformAdmin = {
    isPlatformAdmin: jest.fn(async () => o.actorIsAdmin === true),
    isPlatformAdminTx: jest.fn(async (_m: unknown, who: { userId: string }) => (who.userId === ADMIN || who.userId === CEO ? o.actorIsAdmin === true : o.targetIsAdmin === true)),
  };
  const limiter = {
    admitIssuedRecoveryCode: jest.fn(async () => {
      if (o.limited) throw new HttpException({ code: 'MFA_RECOVERY_ISSUE_RATE_LIMITED', retryAfter: 60 }, 429);
    }),
  };
  const factors = {
    state: jest.fn(async () => (o.totpEnabled === null ? null : { totpEnabled: o.totpEnabled !== false, secretEncrypted: Buffer.alloc(1), lastUsedStep: null, enabledAt: new Date(), recoveryCodesRemaining: 10 })),
  };
  const store = o.store ?? {
    issue: jest.fn(async () => ({ expiresAt: new Date(Date.now() + ISSUED_RECOVERY_CODE_TTL_MS) })),
    findRedeemable: jest.fn(),
    consume: jest.fn(),
    revokeAllForUser: jest.fn(),
  };
  // The real rules of assertFreshCurrentCode are unit-tested in step-up-reauth.service.spec.ts; this stand-in answers the
  // same three refusals so the order and the "nothing issued" consequences can be asserted here.
  const stepUp = {
    assertFreshCurrentCode: jest.fn(async (_ctx: unknown, code: string | undefined, opts: { requiredMessage: string; notEnabled: HttpException }) => {
      if (o.issuerNotEnrolled) throw opts.notEnabled;
      if (!code) throw new ForbiddenException({ code: 'STEP_UP_MFA_REQUIRED', message: opts.requiredMessage });
      if (code !== TOTP) throw new ForbiddenException({ code: 'STEP_UP_MFA_INVALID' });
    }),
  };
  const service = new IssuedRecoveryCodeService(
    tenantContext,
    audit as unknown as AuditService,
    platformAdmin as unknown as PlatformAdminService,
    limiter as unknown as LoginAttemptLimiterService,
    factors as unknown as MfaFactorService,
    store,
    stepUp as unknown as StepUpReauthService,
  );
  return { service, store, audit, limiter, sql, factors, manager, stepUp };
}

const ceoCtx = (over: Partial<AuthContext> = {}): AuthContext => ({ organisationId: ORG, workspaceId: null, userId: CEO, role: 'ceo', ...over });
const adminCtx = (over: Partial<AuthContext> = {}): AuthContext => ({ organisationId: ADMIN_ORG, workspaceId: null, userId: ADMIN, role: '', ...over });

async function outcome(run: () => Promise<unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    return { status: 200, body: (await run()) as Record<string, unknown> };
  } catch (error) {
    if (error instanceof HttpException) return { status: error.getStatus(), body: error.getResponse() as Record<string, unknown> };
    throw error;
  }
}

const issued = (h: ReturnType<typeof harness>) => (h.store.issue as jest.Mock).mock.calls.length;
const audited = (h: ReturnType<typeof harness>, action: string) => h.audit.record.mock.calls.filter((c) => (c as unknown[])[2] === action).map((c) => (c as unknown[])[3]);

describe('IssuedRecoveryCodeService — the CEO route', () => {
  it('the CEO issues a code for a member with a factor: 200, shown once, only its hash stored, audited without the code', async () => {
    const h = harness({ isCeo: true });
    const res = await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP));
    expect(res.status).toBe(200);
    const code = res.body.recoveryCode as string;
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    expect(new Date(res.body.expiresAt as string).getTime()).toBeGreaterThan(Date.now() + ISSUED_RECOVERY_CODE_TTL_MS - 5_000);
    expect(h.store.issue).toHaveBeenCalledWith(expect.anything(), {
      userId: MEMBER,
      organisationId: ORG,
      issuedBy: CEO,
      codeHash: hashIssuedRecoveryCode(normaliseIssuedRecoveryCode(code)!),
      ttlMs: ISSUED_RECOVERY_CODE_TTL_MS,
    });
    const rows = audited(h, AuditAction.MFA_ISSUED_RECOVERY_CODE_ISSUED);
    expect(rows).toHaveLength(1);
    const serialised = JSON.stringify(h.audit.record.mock.calls);
    expect(serialised).not.toContain(code);
    expect(serialised).not.toContain(normaliseIssuedRecoveryCode(code)!);
    expect(serialised).not.toContain(hashIssuedRecoveryCode(normaliseIssuedRecoveryCode(code)!));
    expect(serialised).not.toMatch(/@/);
  });

  it('every issue goes through store.issue, whose contract revokes the earlier live code in the same transaction (a retry leaves one working code)', async () => {
    const h = harness({ isCeo: true });
    const first = await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP));
    const second = await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP));
    expect(first.body.recoveryCode).not.toBe(second.body.recoveryCode);
    expect(issued(h)).toBe(2);
  });

  it.each([
    ['an ordinary manager who holds role.manage but is not the CEO', ceoCtx({ role: 'manager' })],
    ['a platform administrator who is not this organisation’s CEO', ceoCtx({ role: '' })],
  ])('ABUSE: %s gets 403; the limiter is not debited and nothing is issued', async (_l, ctx) => {
    const h = harness({ isCeo: false, actorIsAdmin: true });
    expect(await outcome(() => h.service.issueAsCeo(ctx, MEMBER, TOTP))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(h.limiter.admitIssuedRecoveryCode).not.toHaveBeenCalled();
    expect(issued(h)).toBe(0);
  });

  it('ABUSE: a member of another organisation (not visible under the CEO’s binding) is 404, never 403', async () => {
    const h = harness({ isCeo: true, memberVisible: false });
    expect((await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP))).status).toBe(404);
    expect(issued(h)).toBe(0);
    const lookup = h.sql.find((q) => q.text.includes('FROM core."user" WHERE id = $1'));
    expect(lookup?.params).toEqual([MEMBER, ORG]);
  });

  it('self → 400 MFA_RECOVERY_SELF, before any lookup', async () => {
    const h = harness({ isCeo: true });
    expect(await outcome(() => h.service.issueAsCeo(ceoCtx(), CEO, TOTP))).toMatchObject({ status: 400, body: { code: 'MFA_RECOVERY_SELF' } });
    expect(h.sql).toHaveLength(0);
  });

  it('a member without a factor → 409 MFA_NOT_ENABLED; nothing issued', async () => {
    const h = harness({ isCeo: true, totpEnabled: false });
    expect(await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP))).toMatchObject({ status: 409, body: { code: 'MFA_NOT_ENABLED' } });
    expect(issued(h)).toBe(0);
  });

  it('R.3: a non-administrator issuer targeting an active platform administrator → 409 MFA_RECOVERY_NOT_AVAILABLE (does not name the claim), audited, nothing issued', async () => {
    const h = harness({ isCeo: true, targetIsAdmin: true });
    const res = await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP));
    expect(res).toMatchObject({ status: 409, body: { code: 'MFA_RECOVERY_NOT_AVAILABLE' } });
    expect(JSON.stringify(res.body)).not.toMatch(/administrator/i);
    expect(audited(h, AuditAction.MFA_ISSUED_RECOVERY_CODE_REFUSED)).toEqual([{ targetUserId: MEMBER, metadata: { refusal: 'target_is_platform_admin', via: 'ceo' } }]);
    expect(issued(h)).toBe(0);
  });

  it('R.3, like Twenty: a CEO who is ALSO a live platform administrator may issue for a platform administrator', async () => {
    const h = harness({ isCeo: true, actorIsAdmin: true, targetIsAdmin: true });
    expect((await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP))).status).toBe(200);
    expect(audited(h, AuditAction.MFA_ISSUED_RECOVERY_CODE_REFUSED)).toHaveLength(0);
    expect(issued(h)).toBe(1);
  });

  it('ABUSE (#512 review M4): the CEO cannot issue for another CEO of the organisation → 409 MFA_RECOVERY_NOT_AVAILABLE, audited, nothing issued', async () => {
    const h = harness({ isCeo: true, targetIsCeo: true });
    expect(await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP))).toMatchObject({ status: 409, body: { code: 'MFA_RECOVERY_NOT_AVAILABLE' } });
    expect(audited(h, AuditAction.MFA_ISSUED_RECOVERY_CODE_REFUSED)).toEqual([{ targetUserId: MEMBER, metadata: { refusal: 'target_is_ceo', via: 'ceo' } }]);
    expect(issued(h)).toBe(0);
  });

  it('#512 review L2: the member row is locked before the factor state is read', async () => {
    const h = harness({ isCeo: true });
    expect((await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP))).status).toBe(200);
    const lock = h.sql.find((q) => q.text.includes('FOR NO KEY UPDATE'));
    expect(lock).toEqual({ text: expect.stringContaining('FROM core."user" WHERE id = $1'), params: [MEMBER] });
    const lockAt = (h.manager.query as jest.Mock).mock.invocationCallOrder[h.sql.indexOf(lock!)]!;
    expect(lockAt).toBeLessThan(h.factors.state.mock.invocationCallOrder[0]!);
  });

  it('429 from the per-issuer limit (10 per hour) is passed through; nothing is looked up or issued', async () => {
    const h = harness({ isCeo: true, limited: true });
    expect(await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP))).toMatchObject({ status: 429, body: { code: 'MFA_RECOVERY_ISSUE_RATE_LIMITED' } });
    expect(h.sql.filter((q) => q.text.includes('core."user"'))).toHaveLength(0);
    expect(issued(h)).toBe(0);
  });

  it('an Admin Inspect session is refused', async () => {
    const h = harness({ isCeo: true });
    expect((await outcome(() => h.service.issueAsCeo(ceoCtx({ inspectedBy: ADMIN }), MEMBER, TOTP))).status).toBe(403);
    expect(issued(h)).toBe(0);
  });

  it('with the PENDING store (today): 503 MFA_RECOVERY_ISSUE_UNAVAILABLE and no issue audit', async () => {
    const h = harness({ isCeo: true, store: new PendingIssuedRecoveryCodeStore() });
    expect(await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP))).toMatchObject({ status: 503, body: { code: MFA_RECOVERY_ISSUE_UNAVAILABLE } });
    expect(audited(h, AuditAction.MFA_ISSUED_RECOVERY_CODE_ISSUED)).toHaveLength(0);
  });
});

describe('IssuedRecoveryCodeService — the platform-admin route', () => {
  it('a live administrator issues for a member of any organisation: bound to the member’s organisation, audited in both', async () => {
    const h = harness({ actorIsAdmin: true, membershipOrg: ORG });
    const res = await outcome(() => h.service.issueAsPlatformAdmin(adminCtx(), MEMBER, TOTP));
    expect(res.status).toBe(200);
    expect(h.store.issue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: MEMBER, organisationId: ORG, issuedBy: ADMIN }));
    const binds = h.sql.filter((q) => q.text.includes('set_config')).map((q) => q.params[0]);
    expect(binds).toEqual([ADMIN_ORG, ORG, ADMIN_ORG]);
    const ctxs = h.audit.record.mock.calls.filter((c) => (c as unknown[])[2] === AuditAction.MFA_ISSUED_RECOVERY_CODE_ISSUED).map((c) => (c as unknown[])[1]);
    expect(ctxs).toEqual([{ organisationId: ORG, userId: ADMIN }, expect.objectContaining({ organisationId: ADMIN_ORG, userId: ADMIN })]);
  });

  it('ABUSE: a revoked (not live) administrator is refused before the limiter or any lookup', async () => {
    const h = harness({ actorIsAdmin: false });
    expect((await outcome(() => h.service.issueAsPlatformAdmin(adminCtx(), MEMBER, TOTP))).status).toBe(403);
    expect(h.limiter.admitIssuedRecoveryCode).not.toHaveBeenCalled();
    expect(issued(h)).toBe(0);
  });

  it('an administrator targeting themselves → 400 MFA_RECOVERY_SELF', async () => {
    const h = harness({ actorIsAdmin: true });
    expect(await outcome(() => h.service.issueAsPlatformAdmin(adminCtx(), ADMIN, TOTP))).toMatchObject({ status: 400, body: { code: 'MFA_RECOVERY_SELF' } });
  });

  it('an unknown member → 404', async () => {
    const h = harness({ actorIsAdmin: true, membershipOrg: null });
    expect((await outcome(() => h.service.issueAsPlatformAdmin(adminCtx(), MEMBER, TOTP))).status).toBe(404);
    expect(issued(h)).toBe(0);
  });

  it('R.3, like Twenty: another platform administrator as target is ALLOWED (an administrator may recover an administrator)', async () => {
    const h = harness({ actorIsAdmin: true, targetIsAdmin: true });
    expect((await outcome(() => h.service.issueAsPlatformAdmin(adminCtx(), MEMBER, TOTP))).status).toBe(200);
    expect(audited(h, AuditAction.MFA_ISSUED_RECOVERY_CODE_REFUSED)).toHaveLength(0);
    expect(issued(h)).toBe(1);
  });

  it('may issue for a CEO (only a platform administrator manages a CEO account)', async () => {
    const h = harness({ actorIsAdmin: true, targetIsCeo: true });
    expect((await outcome(() => h.service.issueAsPlatformAdmin(adminCtx(), MEMBER, TOTP))).status).toBe(200);
    expect(issued(h)).toBe(1);
  });

  it('#512 review L3: a failing write surfaces its own error; no statement runs on the aborted transaction afterwards', async () => {
    const failing = { issue: jest.fn(async () => Promise.reject(Object.assign(new Error('duplicate key'), { code: '23505' }))), findRedeemable: jest.fn(), consume: jest.fn(), revokeAllForUser: jest.fn() };
    const h = harness({ actorIsAdmin: true, store: failing as unknown as IssuedRecoveryCodeStore });
    await expect(h.service.issueAsPlatformAdmin(adminCtx(), MEMBER, TOTP)).rejects.toMatchObject({ code: '23505' });
    const binds = h.sql.filter((q) => q.text.includes('set_config')).map((q) => q.params[0]);
    expect(binds).toEqual([ADMIN_ORG, ORG]);
  });
});

describe('IssuedRecoveryCodeService — the issuer’s fresh code (owner rules R.3/R.4, Twenty generateRecoveryCode)', () => {
  const routes: Array<[string, Opts, (h: ReturnType<typeof harness>, code: string | undefined) => Promise<unknown>]> = [
    ['CEO route', { isCeo: true }, (h, code) => h.service.issueAsCeo(ceoCtx(), MEMBER, code)],
    ['platform-admin route', { actorIsAdmin: true }, (h, code) => h.service.issueAsPlatformAdmin(adminCtx(), MEMBER, code)],
  ];

  it.each(routes)('%s: the step-up runs with the issuer’s code and Twenty’s two messages', async (_l, opts, run) => {
    const h = harness(opts);
    expect((await outcome(() => run(h, TOTP))).status).toBe(200);
    expect(h.stepUp.assertFreshCurrentCode).toHaveBeenCalledTimes(1);
    const [ctx, code, msg] = h.stepUp.assertFreshCurrentCode.mock.calls[0]!;
    expect((ctx as AuthContext).userId).toBe(opts.isCeo ? CEO : ADMIN);
    expect(code).toBe(TOTP);
    expect(msg.requiredMessage).toBe('Enter your two-factor authentication code to generate a recovery code.');
    expect(msg.notEnabled.getStatus()).toBe(403);
    expect(msg.notEnabled.getResponse()).toEqual({
      code: 'STEP_UP_MFA_ENROLMENT_REQUIRED',
      message: 'Set up two-factor authentication on your own account before generating a recovery code.',
    });
  });

  it.each(routes)('ABUSE %s: an issuer WITHOUT two-factor → 403 STEP_UP_MFA_ENROLMENT_REQUIRED; no limiter debit, no lookup, nothing issued', async (_l, opts, run) => {
    const h = harness({ ...opts, issuerNotEnrolled: true });
    expect(await outcome(() => run(h, TOTP))).toMatchObject({ status: 403, body: { code: 'STEP_UP_MFA_ENROLMENT_REQUIRED' } });
    expect(h.limiter.admitIssuedRecoveryCode).not.toHaveBeenCalled();
    expect(h.sql.filter((q) => q.text.includes('FOR NO KEY UPDATE') || q.text.includes('resolve_membership_for_user'))).toHaveLength(0);
    expect(issued(h)).toBe(0);
  });

  it.each(routes)('ABUSE %s: a missing code → 403 STEP_UP_MFA_REQUIRED; a wrong (or replayed) code → 403 STEP_UP_MFA_INVALID; nothing issued', async (_l, opts, run) => {
    const h = harness(opts);
    expect(await outcome(() => run(h, undefined))).toMatchObject({ status: 403, body: { code: 'STEP_UP_MFA_REQUIRED' } });
    expect(await outcome(() => run(h, '000000'))).toMatchObject({ status: 403, body: { code: 'STEP_UP_MFA_INVALID' } });
    expect(h.limiter.admitIssuedRecoveryCode).not.toHaveBeenCalled();
    expect(issued(h)).toBe(0);
  });

  it('a caller who may not issue at all (not the CEO, a revoked admin, self) spends no code: the step-up is not reached', async () => {
    const notCeo = harness({ isCeo: false });
    await outcome(() => notCeo.service.issueAsCeo(ceoCtx({ role: 'manager' }), MEMBER, TOTP));
    const revoked = harness({ actorIsAdmin: false });
    await outcome(() => revoked.service.issueAsPlatformAdmin(adminCtx(), MEMBER, TOTP));
    const self = harness({ actorIsAdmin: true });
    await outcome(() => self.service.issueAsPlatformAdmin(adminCtx(), ADMIN, TOTP));
    for (const h of [notCeo, revoked, self]) expect(h.stepUp.assertFreshCurrentCode).not.toHaveBeenCalled();
  });

  it('the step-up runs BEFORE the per-issuer limit (a wrong code costs the factor bucket, not an issue slot)', async () => {
    const h = harness({ isCeo: true });
    await outcome(() => h.service.issueAsCeo(ceoCtx(), MEMBER, TOTP));
    expect(h.stepUp.assertFreshCurrentCode.mock.invocationCallOrder[0]!).toBeLessThan(h.limiter.admitIssuedRecoveryCode.mock.invocationCallOrder[0]!);
  });
});
