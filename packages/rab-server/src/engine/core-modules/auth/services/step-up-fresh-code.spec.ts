import { ConflictException, ForbiddenException, HttpException } from '@nestjs/common';

import { AuditAction, AuditService } from '../../audit/audit.service';
import { EnvironmentService } from '../../environment/environment.service';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import { MfaFactorService } from './mfa-factor.service';
import { PasswordHashingService } from './password-hashing.service';
import { StepUpReauthService } from './step-up-reauth.service';

/**
 * Owner rules R.3/R.4 (26 Dec): `assertFreshCurrentCode`, Twenty's `assertFreshStepUpAuthenticationOrThrow`
 * (two-factor-authentication.service.ts:338-374). A fresh CURRENT authenticator code in this request, nothing else.
 */
const USER = '00000000-0000-4000-8000-0000000f1001';
const ctx = { organisationId: '00000000-0000-4000-8000-0000000f1002', workspaceId: null, userId: USER, sessionId: 'sid-1' };
const opts = { requiredMessage: 'Enter your code.', notEnabled: new ConflictException({ code: 'NOT_ENROLLED' }) };

function harness(o: { enrolled?: boolean; valid?: string[] } = {}) {
  const audit = { record: jest.fn(async () => undefined) };
  const valid = [...(o.valid ?? ['123456'])];
  const factors = {
    state: jest.fn(async () => ({ totpEnabled: o.enrolled !== false })),
    admitAttempt: jest.fn(async () => undefined),
    // Single use: a code verifies once, then it is "replayed".
    verify: jest.fn(async (_m: unknown, _u: string, code: unknown, verifyOpts: { allowRecoveryCode: boolean }) => {
      const i = valid.indexOf(code as string);
      if (i < 0) return null;
      valid.splice(i, 1);
      return { method: verifyOpts.allowRecoveryCode ? 'recovery_code' : 'totp' };
    }),
  };
  const tenantContext = { runInTenantContext: jest.fn(async (_c: unknown, fn: (m: unknown) => unknown) => fn({})) } as unknown as TenantContextService;
  const service = new StepUpReauthService(
    tenantContext,
    {} as PasswordHashingService,
    factors as unknown as MfaFactorService,
    audit as unknown as AuditService,
    { get: () => 'test' } as unknown as EnvironmentService,
    {} as AuthCacheRedisClientProvider,
  );
  const reasons = () => audit.record.mock.calls.map((c) => ((c as unknown[])[3] as { metadata: { reason: string } }).metadata.reason);
  return { service, factors, audit, reasons };
}

async function status(run: () => Promise<unknown>): Promise<{ status: number; body: unknown }> {
  try {
    await run();
    return { status: 200, body: null };
  } catch (error) {
    if (error instanceof HttpException) return { status: error.getStatus(), body: error.getResponse() };
    throw error;
  }
}

describe('StepUpReauthService.assertFreshCurrentCode (R.3/R.4)', () => {
  it('a current code passes, is checked as TOTP only (no backup code) and costs the factor bucket', async () => {
    const h = harness();
    expect((await status(() => h.service.assertFreshCurrentCode(ctx, '123456', opts))).status).toBe(200);
    expect(h.factors.admitAttempt).toHaveBeenCalledWith(USER);
    expect(h.factors.verify).toHaveBeenCalledWith(expect.anything(), USER, '123456', { allowRecoveryCode: false });
  });

  it('ABUSE: no factor → the caller’s own refusal, audited mfa_enrolment_required; nothing verified', async () => {
    const h = harness({ enrolled: false });
    expect(await status(() => h.service.assertFreshCurrentCode(ctx, '123456', opts))).toEqual({ status: 409, body: { code: 'NOT_ENROLLED' } });
    expect(h.factors.verify).not.toHaveBeenCalled();
    expect(h.reasons()).toEqual(['mfa_enrolment_required']);
  });

  it.each([undefined, '', null])('ABUSE: a missing code (%p) → 403 STEP_UP_MFA_REQUIRED with the caller’s message, no attempt spent', async (code) => {
    const h = harness();
    expect(await status(() => h.service.assertFreshCurrentCode(ctx, code, opts))).toEqual({ status: 403, body: { code: 'STEP_UP_MFA_REQUIRED', message: 'Enter your code.' } });
    expect(h.factors.verify).not.toHaveBeenCalled();
    expect(h.factors.admitAttempt).not.toHaveBeenCalled();
    expect(h.reasons()).toEqual(['mfa_code_missing']);
  });

  it('#529 review LOW-1: with an action, every refusal row names it (no factor, no code, wrong code); without one, none does', async () => {
    const actions = (h: ReturnType<typeof harness>) =>
      h.audit.record.mock.calls
        .filter((c) => (c as unknown[])[2] === AuditAction.STEP_UP_FAILED)
        .map((c) => ((c as unknown[])[3] as { metadata: { reason: string; action?: string } }).metadata);
    const unenrolled = harness({ enrolled: false });
    await status(() => unenrolled.service.assertFreshCurrentCode(ctx, '123456', { ...opts, action: 'platform.admin.grant' }));
    expect(actions(unenrolled)).toEqual([{ reason: 'mfa_enrolment_required', action: 'platform.admin.grant' }]);
    const h = harness();
    await status(() => h.service.assertFreshCurrentCode(ctx, undefined, { ...opts, action: 'platform.admin.revoke' }));
    await status(() => h.service.assertFreshCurrentCode(ctx, '000000', { ...opts, action: 'platform.admin.revoke' }));
    await status(() => h.service.assertFreshCurrentCode(ctx, '000000', opts));
    expect(actions(h)).toEqual([
      { reason: 'mfa_code_missing', action: 'platform.admin.revoke' },
      { reason: 'mfa_code', action: 'platform.admin.revoke' },
      { reason: 'mfa_code' },
    ]);
  });

  it('ABUSE: a wrong code, or the same code a second time (replay), → 403 STEP_UP_MFA_INVALID', async () => {
    const h = harness();
    expect((await status(() => h.service.assertFreshCurrentCode(ctx, '000000', opts))).body).toMatchObject({ code: 'STEP_UP_MFA_INVALID' });
    expect((await status(() => h.service.assertFreshCurrentCode(ctx, '123456', opts))).status).toBe(200);
    expect((await status(() => h.service.assertFreshCurrentCode(ctx, '123456', opts))).body).toMatchObject({ code: 'STEP_UP_MFA_INVALID' });
    const failures = h.audit.record.mock.calls.filter((c) => (c as unknown[])[2] === AuditAction.STEP_UP_FAILED);
    expect(failures.map((c) => ((c as unknown[])[3] as { metadata: { reason: string } }).metadata.reason)).toEqual(['mfa_code', 'mfa_code']);
  });

  it('an Admin Inspect session is refused before anything is read', async () => {
    const h = harness();
    await expect(h.service.assertFreshCurrentCode({ ...ctx, inspectedBy: 'admin-1' }, '123456', opts)).rejects.toBeInstanceOf(ForbiddenException);
    expect(h.factors.state).not.toHaveBeenCalled();
  });
});
