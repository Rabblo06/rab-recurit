import { HttpException } from '@nestjs/common';

import { AuditService } from '../../audit/audit.service';
import { EnvironmentService } from '../../environment/environment.service';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import { MfaFactorService } from './mfa-factor.service';
import { PasswordHashingService } from './password-hashing.service';
import { STEP_UP_PASSWORD_LIMIT, StepUpReauthService } from './step-up-reauth.service';

/**
 * #525 review (LOW): the per-user step-up password bucket. Database-free: the token bucket itself is the shared Lua script
 * (tested in rate-limit/token-bucket and on real Redis in step-up-scope-h64.integration.spec.ts); here, what this service
 * does with its answers.
 */
const USER = '00000000-0000-4000-8000-0000000a0001';
const ctx = { organisationId: '00000000-0000-4000-8000-0000000b0001', workspaceId: null, userId: USER, sessionId: 'sess-1' };

function harness(evalImpl: () => Promise<unknown>, opts: { passwordHash?: string | null; grant?: Record<string, unknown>; mfa?: boolean } = {}) {
  const verify = jest.fn(async (_hash: string, password: string) => password === 'right');
  const audit = { record: jest.fn(async () => undefined) };
  const redis = { client: { eval: jest.fn(evalImpl), del: jest.fn(async () => 1), get: jest.fn(async () => (opts.grant ? JSON.stringify({ u: USER, mfa: false, at: Date.now(), ...opts.grant }) : null)), set: jest.fn(async () => 'OK') } };
  const tenantContext = {
    runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => unknown) => fn({ query: jest.fn(async () => [{ passwordHash: opts.passwordHash === undefined ? 'stored-hash' : opts.passwordHash }]) })),
  };
  const factors = { state: jest.fn(async () => ({ totpEnabled: opts.mfa === true })), admitAttempt: jest.fn(async () => undefined), verify: jest.fn(async (..._args: unknown[]): Promise<unknown> => null) };
  const env = { get: jest.fn((key: string) => (key === 'NODE_ENV' ? 'test' : key === 'AUTH_STEP_UP_WINDOW_SECONDS' ? 300 : false)) };
  const service = new StepUpReauthService(
    tenantContext as unknown as TenantContextService,
    { verify, hash: jest.fn(async () => 'dummy') } as unknown as PasswordHashingService,
    factors as unknown as MfaFactorService,
    audit as unknown as AuditService,
    env as unknown as EnvironmentService,
    redis as unknown as AuthCacheRedisClientProvider,
  );
  const reasons = () => (audit.record.mock.calls as unknown as Array<[unknown, unknown, string, { metadata: { reason: string } }]>).map((c) => c[3].metadata.reason);
  return { service, verify, redis, reasons, factors };
}

const statusOf = (p: Promise<unknown>) => p.then(() => 200, (e: unknown) => (e instanceof HttpException ? e.getStatus() : 'error'));

describe('StepUpReauthService — the step-up password bucket (#525 review)', () => {
  it('debits one attempt per password check, keyed by the hashed user id (no id in clear), with the code-constant limit', async () => {
    const h = harness(async () => [1, 0, 0]);
    await h.service.assertCurrentPassword(ctx, 'right');
    const [, numKeys, key, specs] = h.redis.client.eval.mock.calls[0] as unknown as [string, number, string, string];
    expect(numKeys).toBe(1);
    expect(key).toMatch(/^crewflow:test:login-rate:step-up-password:[0-9a-f]{64}$/);
    expect(key).not.toContain(USER);
    expect(JSON.parse(specs)).toEqual([{ capacity: STEP_UP_PASSWORD_LIMIT.capacity, windowMs: STEP_UP_PASSWORD_LIMIT.windowMs, cost: 1 }]);
  });

  it('a correct password empties the count; a wrong one leaves it', async () => {
    const h = harness(async () => [1, 0, 0]);
    expect(await statusOf(h.service.assertCurrentPassword(ctx, 'wrong'))).toBe(403);
    expect(h.redis.client.del).not.toHaveBeenCalled();
    await h.service.assertCurrentPassword(ctx, 'right');
    expect(h.redis.client.del).toHaveBeenCalledWith(expect.stringMatching(/:login-rate:step-up-password:/));
  });

  it('ABUSE: an empty bucket refuses with 429 STEP_UP_RATE_LIMITED BEFORE the password is checked (even a right one), audited', async () => {
    const h = harness(async () => [0, 1, 90_000]);
    const error = await h.service.assertCurrentPassword(ctx, 'right').catch((e: HttpException) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
    expect((error as HttpException).getResponse()).toMatchObject({ code: 'STEP_UP_RATE_LIMITED', retryAfter: 90 });
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.reasons()).toEqual(['password_rate_limited']);
  });

  it('ABUSE: Redis failing (or answering nonsense) refuses with 503, never allows the check', async () => {
    for (const evalImpl of [async () => Promise.reject(new Error('ECONNREFUSED')), async () => 'nonsense']) {
      const h = harness(evalImpl);
      expect(await statusOf(h.service.assertCurrentPassword(ctx, 'right'))).toBe(503);
      expect(h.verify).not.toHaveBeenCalled();
    }
  });

  it('every entry point that checks a password goes through the bucket (the inline password checks and POST /auth/step-up)', async () => {
    const h = harness(async () => [0, 1, 1000]);
    expect(await statusOf(h.service.assertCurrentPassword(ctx, 'right'))).toBe(429);
    expect(await statusOf(h.service.stepUp(ctx, { currentPassword: 'right' }))).toBe(429);
    expect(await statusOf(h.service.assertIdentityProof(ctx, { currentPassword: 'right' }, { requireFactor: false, allowRecoveryCode: false }))).toBe(429);
    expect(h.verify).not.toHaveBeenCalled();
  });
});

describe('StepUpReauthService.assertFreshCurrentCode — new backup codes (owner R.2, like Twenty)', () => {
  const NOT_ENABLED = new HttpException({ code: 'MFA_NOT_ENABLED' }, 409);
  const fresh = (h: ReturnType<typeof harness>, code: string | undefined) => h.service.assertFreshCurrentCode(ctx, code, { requiredMessage: 'Enter your code.', notEnabled: NOT_ENABLED });

  it('two-factor off → the caller\'s not-enabled error, before any code attempt is spent', async () => {
    const h = harness(async () => [1, 0, 0]);
    await expect(fresh(h, '123456')).rejects.toBe(NOT_ENABLED);
    expect(h.factors.admitAttempt).not.toHaveBeenCalled();
  });

  it('ABUSE: no code → 403 STEP_UP_MFA_REQUIRED, even with a fresh session grant; the password is never asked or checked', async () => {
    const h = harness(async () => [1, 0, 0], { mfa: true, grant: { via: 'password', mfa: true } });
    const error = await fresh(h, undefined).catch((e: HttpException) => e);
    expect((error as HttpException).getResponse()).toMatchObject({ code: 'STEP_UP_MFA_REQUIRED' });
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.redis.client.eval).not.toHaveBeenCalled();
  });

  it('ABUSE: a backup code is never accepted (TOTP only); a current code is', async () => {
    const h = harness(async () => [1, 0, 0], { mfa: true });
    await expect(fresh(h, 'ABCDE-FGHJK')).rejects.toMatchObject({ response: { code: 'STEP_UP_MFA_INVALID' } });
    expect(h.factors.verify).toHaveBeenLastCalledWith(expect.anything(), USER, 'ABCDE-FGHJK', { allowRecoveryCode: false });
    h.factors.verify.mockResolvedValueOnce({ method: 'totp' } as never);
    await expect(fresh(h, '123456')).resolves.toBeUndefined();
    expect(h.factors.admitAttempt).toHaveBeenCalledWith(USER);
  });
});

describe('StepUpReauthService.assertCurrentCodeIfEnabled — changing your own email (owner H103, Twenty assertStepUpAuthenticationIfEnabledOrThrow)', () => {
  const ifEnabled = (h: ReturnType<typeof harness>, code: string | undefined, extra: Record<string, unknown> = {}) =>
    h.service.assertCurrentCodeIfEnabled({ ...ctx, ...extra } as never, code, { requiredMessage: 'Enter your code to change your email.' });

  it('two-factor off → allowed with no code and no password; nothing is checked or spent', async () => {
    const h = harness(async () => [1, 0, 0]);
    await expect(ifEnabled(h, undefined)).resolves.toBeUndefined();
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.factors.admitAttempt).not.toHaveBeenCalled();
    expect(h.factors.verify).not.toHaveBeenCalled();
    expect(h.redis.client.eval).not.toHaveBeenCalled();
  });

  it('ABUSE: two-factor on and no code (or an empty one) → 403 STEP_UP_MFA_REQUIRED with the caller\'s message, audited; a session grant does not count', async () => {
    for (const code of [undefined, '']) {
      const h = harness(async () => [1, 0, 0], { mfa: true, grant: { via: 'password', mfa: true } });
      const error = (await ifEnabled(h, code).catch((e: HttpException) => e)) as HttpException;
      expect(error.getStatus()).toBe(403);
      expect(error.getResponse()).toMatchObject({ code: 'STEP_UP_MFA_REQUIRED', message: 'Enter your code to change your email.' });
      expect(h.reasons()).toEqual(['mfa_code_missing']);
      expect(h.verify).not.toHaveBeenCalled();
    }
  });

  it('ABUSE: two-factor on: a wrong code or a backup code is 403 STEP_UP_MFA_INVALID (TOTP only); a current code is accepted', async () => {
    const h = harness(async () => [1, 0, 0], { mfa: true });
    await expect(ifEnabled(h, '000000')).rejects.toMatchObject({ response: { code: 'STEP_UP_MFA_INVALID' } });
    await expect(ifEnabled(h, 'ABCDE-FGHJK')).rejects.toMatchObject({ response: { code: 'STEP_UP_MFA_INVALID' } });
    expect(h.factors.verify).toHaveBeenLastCalledWith(expect.anything(), USER, 'ABCDE-FGHJK', { allowRecoveryCode: false });
    h.factors.verify.mockResolvedValueOnce({ method: 'totp' } as never);
    await expect(ifEnabled(h, '123456')).resolves.toBeUndefined();
    expect(h.verify).not.toHaveBeenCalled();
  });

  it('ABUSE: refused while inspecting another account, before anything is looked at', async () => {
    const h = harness(async () => [1, 0, 0]);
    expect(await statusOf(ifEnabled(h, undefined, { inspectedBy: '00000000-0000-4000-8000-0000000c0001' }))).toBe(403);
    expect(h.factors.state).not.toHaveBeenCalled();
  });
});
