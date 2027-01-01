import { HttpException } from '@nestjs/common';

import { AuditService } from '../../audit/audit.service';
import { EnvironmentService } from '../../environment/environment.service';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import { MfaFactorService } from './mfa-factor.service';
import { PasswordHashingService } from './password-hashing.service';
import { STEP_UP_PASSWORD_LIMIT, STEP_UP_PASSWORD_USER_CEILING, StepUpReauthService } from './step-up-reauth.service';

/**
 * #525 review (LOW): the per-user step-up password bucket. Database-free: the token bucket itself is the shared Lua script
 * (tested in rate-limit/token-bucket and on real Redis in step-up-scope-h64.integration.spec.ts); here, what this service
 * does with its answers.
 */
const USER = '00000000-0000-4000-8000-0000000a0001';
const ctx = { organisationId: '00000000-0000-4000-8000-0000000b0001', workspaceId: null, userId: USER, sessionId: 'sess-1' };

type EvalImpl = (...args: unknown[]) => Promise<unknown>;

function harness(
  evalImpl: EvalImpl,
  opts: { passwordHash?: string | null; grant?: Record<string, unknown>; mfa?: boolean; delImpl?: (...keys: string[]) => Promise<number> } = {},
) {
  const verify = jest.fn(async (_hash: string, password: string) => password === 'right');
  const audit = { record: jest.fn(async () => undefined) };
  const redis = { client: { eval: jest.fn(evalImpl), del: jest.fn(opts.delImpl ?? (async (..._keys: string[]) => 1)), get: jest.fn(async () => (opts.grant ? JSON.stringify({ u: USER, mfa: false, at: Date.now(), ...opts.grant }) : null)), set: jest.fn(async () => 'OK') } };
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
  it('debits one attempt per password check from two buckets at once: this user + session, and the per-user ceiling (hashed ids only)', async () => {
    const h = harness(async () => [1, 0, 0]);
    await h.service.assertCurrentPassword(ctx, 'right');
    const [, numKeys, sessionKey, userKey, specs] = h.redis.client.eval.mock.calls[0] as unknown as [string, number, string, string, string];
    expect(numKeys).toBe(2);
    expect(userKey).toMatch(/^crewflow:test:login-rate:step-up-password:\{[0-9a-f]{64}\}$/);
    expect(sessionKey).toMatch(/^crewflow:test:login-rate:step-up-password:\{[0-9a-f]{64}\}:session:[0-9a-f]{64}$/);
    // #646 review: one Redis Cluster hash tag for both keys of the EVAL (the first {...} of each key), so never CROSSSLOT.
    const hashTag = (key: string) => /\{([^}]+)\}/.exec(key)?.[1];
    expect(hashTag(sessionKey)).toBe(hashTag(userKey));
    expect(hashTag(userKey)).toMatch(/^[0-9a-f]{64}$/);
    expect(sessionKey.startsWith(`${userKey}:session:`)).toBe(true);
    for (const key of [sessionKey, userKey]) {
      expect(key).not.toContain(USER);
      expect(key).not.toContain(ctx.sessionId);
    }
    expect(JSON.parse(specs)).toEqual([
      { capacity: STEP_UP_PASSWORD_LIMIT.capacity, windowMs: STEP_UP_PASSWORD_LIMIT.windowMs, cost: 1 },
      { capacity: STEP_UP_PASSWORD_USER_CEILING.capacity, windowMs: STEP_UP_PASSWORD_USER_CEILING.windowMs, cost: 1 },
    ]);
  });

  it('owner H114 (b) numbers: 10 per user + session and a per-user ceiling of 30, both over 15 minutes', () => {
    expect(STEP_UP_PASSWORD_LIMIT).toEqual({ capacity: 10, windowMs: 15 * 60 * 1000 });
    expect(STEP_UP_PASSWORD_USER_CEILING).toEqual({ capacity: 30, windowMs: 15 * 60 * 1000 });
    // One session alone refills slower than the ceiling, so it can never empty the ceiling by itself.
    expect(STEP_UP_PASSWORD_LIMIT.capacity / STEP_UP_PASSWORD_LIMIT.windowMs).toBeLessThan(STEP_UP_PASSWORD_USER_CEILING.capacity / STEP_UP_PASSWORD_USER_CEILING.windowMs);
  });

  it('two sessions of one user never share a session bucket; both share the same ceiling', async () => {
    const h = harness(async () => [1, 0, 0]);
    await h.service.assertCurrentPassword(ctx, 'right');
    await h.service.assertCurrentPassword({ ...ctx, sessionId: 'sess-2' }, 'right');
    const calls = h.redis.client.eval.mock.calls as unknown as Array<[string, number, string, string, string]>;
    expect(calls[0]![2]).not.toBe(calls[1]![2]);
    expect(calls[0]![3]).toBe(calls[1]![3]);
  });

  it('a correct password empties this session\'s count and the ceiling; a wrong one leaves both', async () => {
    const h = harness(async () => [1, 0, 0]);
    expect(await statusOf(h.service.assertCurrentPassword(ctx, 'wrong'))).toBe(403);
    expect(h.redis.client.del).not.toHaveBeenCalled();
    await h.service.assertCurrentPassword(ctx, 'right');
    const [, , sessionKey, userKey] = h.redis.client.eval.mock.calls[0] as unknown as [string, number, string, string];
    expect(h.redis.client.del).toHaveBeenCalledTimes(1);
    expect(h.redis.client.del).toHaveBeenCalledWith(sessionKey, userKey);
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

/**
 * The same deny-all multi-bucket contract as TOKEN_BUCKET_SCRIPT (every bucket pays, or nothing is written), with the clock
 * stopped: no refill, so the arithmetic is exact. The script itself runs on real Redis in step-up-scope-h64.integration.spec.ts.
 */
function frozenBuckets() {
  const levels = new Map<string, number>();
  const evalImpl = async (...args: unknown[]): Promise<unknown> => {
    const numKeys = args[1] as number;
    const keys = args.slice(2, 2 + numKeys) as string[];
    const specs = JSON.parse(args[2 + numKeys] as string) as Array<{ capacity: number; cost: number }>;
    const current = keys.map((key, i) => levels.get(key) ?? specs[i]!.capacity);
    const short = current.findIndex((level, i) => level < specs[i]!.cost);
    if (short >= 0) return [0, short + 1, 90_000];
    keys.forEach((key, i) => levels.set(key, current[i]! - specs[i]!.cost));
    return [1, 0, 0];
  };
  const delImpl = async (...keys: string[]): Promise<number> => keys.filter((key) => levels.delete(key)).length;
  return { evalImpl, delImpl, levels };
}

describe('StepUpReauthService — per-session bucket and per-user ceiling (owner H114 b)', () => {
  const session = (id: string) => ({ ...ctx, sessionId: id });

  it(`ABUSE: a stolen session that spends its ${STEP_UP_PASSWORD_LIMIT.capacity} guesses locks only itself; the real user's other session still steps up`, async () => {
    const b = frozenBuckets();
    const h = harness(b.evalImpl, { delImpl: b.delImpl });
    for (let i = 0; i < STEP_UP_PASSWORD_LIMIT.capacity; i++) expect(await statusOf(h.service.assertCurrentPassword(session('stolen'), `wrong-${i}`))).toBe(403);
    expect(await statusOf(h.service.assertCurrentPassword(session('stolen'), 'right'))).toBe(429);
    h.verify.mockClear();
    expect(await statusOf(h.service.assertCurrentPassword(session('victim'), 'right'))).toBe(200);
    expect(h.verify).toHaveBeenCalledTimes(1);
  });

  it('ABUSE: the victim\'s correct password never resets the stolen session\'s count', async () => {
    const b = frozenBuckets();
    const h = harness(b.evalImpl, { delImpl: b.delImpl });
    for (let i = 0; i < STEP_UP_PASSWORD_LIMIT.capacity; i++) await statusOf(h.service.assertCurrentPassword(session('stolen'), `wrong-${i}`));
    expect(await statusOf(h.service.assertCurrentPassword(session('victim'), 'right'))).toBe(200);
    expect(await statusOf(h.service.assertCurrentPassword(session('stolen'), 'right'))).toBe(429);
  });

  it(`ABUSE: guesses spread over many sessions still stop at the per-user ceiling (${STEP_UP_PASSWORD_USER_CEILING.capacity}); a fresh session is then refused before any check`, async () => {
    const b = frozenBuckets();
    const h = harness(b.evalImpl, { delImpl: b.delImpl });
    const sessions = Math.ceil(STEP_UP_PASSWORD_USER_CEILING.capacity / STEP_UP_PASSWORD_LIMIT.capacity);
    let wrong = 0;
    for (let s = 0; s < sessions; s++) {
      for (let i = 0; i < STEP_UP_PASSWORD_LIMIT.capacity && wrong < STEP_UP_PASSWORD_USER_CEILING.capacity; i++, wrong++) {
        expect(await statusOf(h.service.assertCurrentPassword(session(`guesser-${s}`), `wrong-${wrong}`))).toBe(403);
      }
    }
    expect(wrong).toBe(STEP_UP_PASSWORD_USER_CEILING.capacity);
    h.verify.mockClear();
    const error = await h.service.assertCurrentPassword(session('fresh'), 'right').catch((e: HttpException) => e);
    expect((error as HttpException).getStatus()).toBe(429);
    expect((error as HttpException).getResponse()).toMatchObject({ code: 'STEP_UP_RATE_LIMITED', retryAfter: 90 });
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.reasons()).toContain('password_rate_limited');
  });

  it('a check refused by the ceiling debits nothing from that session (deny-all): it gets its full count once the ceiling refills', async () => {
    const b = frozenBuckets();
    const h = harness(b.evalImpl, { delImpl: b.delImpl });
    for (let s = 0; s < 3; s++) for (let i = 0; i < STEP_UP_PASSWORD_LIMIT.capacity; i++) await statusOf(h.service.assertCurrentPassword(session(`g-${s}`), `w-${s}-${i}`));
    expect(await statusOf(h.service.assertCurrentPassword(session('fresh'), 'wrong'))).toBe(429);
    const sessionKeyOfFresh = (h.redis.client.eval.mock.calls.at(-1) as unknown as [string, number, string])[2];
    expect(b.levels.has(sessionKeyOfFresh)).toBe(false);
  });

  it('no session id: one shared "no session" bucket at the per-session numbers, plus the ceiling (never unlimited)', async () => {
    const b = frozenBuckets();
    const h = harness(b.evalImpl, { delImpl: b.delImpl });
    const noSession = { ...ctx, sessionId: undefined };
    for (let i = 0; i < STEP_UP_PASSWORD_LIMIT.capacity; i++) expect(await statusOf(h.service.assertCurrentPassword(noSession, `wrong-${i}`))).toBe(403);
    expect(await statusOf(h.service.assertCurrentPassword(noSession, 'right'))).toBe(429);
    const key = (h.redis.client.eval.mock.calls[0] as unknown as [string, number, string])[2];
    expect(key).toMatch(/:session:no-session$/);
  });

  it('ABUSE: Redis failing refuses with 503 on every session, never allows the check', async () => {
    for (const evalImpl of [async () => Promise.reject(new Error('ECONNREFUSED')), async () => 'nonsense', async () => [1, 0]]) {
      const h = harness(evalImpl);
      expect(await statusOf(h.service.assertCurrentPassword(session('a'), 'right'))).toBe(503);
      expect(await statusOf(h.service.assertCurrentPassword(session('b'), 'right'))).toBe(503);
      expect(h.verify).not.toHaveBeenCalled();
    }
  });

  it('a correct password whose count clear fails (Redis) is still accepted: the counts only refill on their own', async () => {
    const h = harness(async () => [1, 0, 0], { delImpl: async () => Promise.reject(new Error('ECONNRESET')) });
    expect(await statusOf(h.service.assertCurrentPassword(session('a'), 'right'))).toBe(200);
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
