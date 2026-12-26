import { HttpException } from '@nestjs/common';

import { EnvironmentVariables } from '../../environment/environment-variables';
import { TOKEN_BUCKET_SCRIPT } from '../../rate-limit/token-bucket';
import { LoginAttemptLimiterService, limiterEmailIdentifier, limiterIpIdentifier } from './login-attempt-limiter.service';

/**
 * ADMIN-SIGNIN-LIKE-TWENTY.md row 6 (owner decision 2026-12-26): Twenty's three password sign-in buckets, each per
 * 15 minutes — (email, IP) 10, IP 50, email 100 — with a refund on success and a refill on password reset. Unit level:
 * which buckets are charged with which sizes (the real defaults, read from EnvironmentVariables), the refund and refill
 * writes, the key normalisation and the fail-closed 503. The Lua arithmetic and every bucket edge against real Redis are
 * in login-attempt-limiter.integration.spec.ts.
 *
 * Twenty reference (behaviour only, AGPL, never copied): packages/twenty-server/src/engine/core-modules/auth/services/
 * password-sign-in-throttler.service.ts and constants/password-sign-in-throttle.constant.ts.
 */
describe('LoginAttemptLimiterService — Twenty sign-in buckets', () => {
  const ORIGINAL_FLAG = process.env.RAB_DISABLE_RATE_LIMIT;
  beforeAll(() => {
    // jest-setup.ts disables every limiter for the suite; this file exercises the real decision logic.
    process.env.RAB_DISABLE_RATE_LIMIT = 'false';
  });
  afterAll(() => {
    if (ORIGINAL_FLAG === undefined) delete process.env.RAB_DISABLE_RATE_LIMIT;
    else process.env.RAB_DISABLE_RATE_LIMIT = ORIGINAL_FLAG;
  });

  // The production defaults, exactly as the env class declares them (a changed default fails here).
  const defaults = new EnvironmentVariables() as unknown as Record<string, unknown>;
  const env = { get: (key: string) => (key === 'NODE_ENV' ? 'test' : defaults[key]) };

  type Spec = { capacity: number; windowMs: number; cost: number };
  const make = (opts: { known?: boolean; evalImpl?: () => Promise<unknown> } = {}) => {
    const exec = jest.fn(async () => []);
    const chain = { del: jest.fn(), set: jest.fn(), exec };
    chain.del.mockReturnValue(chain);
    chain.set.mockReturnValue(chain);
    const client = {
      exists: jest.fn(async () => (opts.known ? 1 : 0)),
      eval: jest.fn(opts.evalImpl ?? (async () => [1, 0, 0])),
      del: jest.fn(async () => 1),
      multi: jest.fn(() => chain),
    };
    const limiter = new LoginAttemptLimiterService({ client } as never, env as never);
    return { limiter, client, chain };
  };
  const evalCall = (client: ReturnType<typeof make>['client'], n = 0) => {
    const args = client.eval.mock.calls[n] as unknown as [string, number, ...string[]];
    const [script, count, ...rest] = args;
    return { script, count, keys: rest.slice(0, count), specs: JSON.parse(rest[count]!) as Spec[] };
  };
  const outcome = async (p: Promise<unknown>) => {
    try {
      await p;
      return { status: 200, body: undefined as unknown };
    } catch (error) {
      if (error instanceof HttpException) return { status: error.getStatus(), body: error.getResponse() as Record<string, unknown> };
      throw error;
    }
  };

  it('defaults are Twenty\'s: (email, IP) 10, IP 50, email 100, each per 15 minutes; the daily tier is gone', () => {
    expect(defaults.AUTH_LOGIN_EMAIL_IP_BURST).toBe(10);
    expect(defaults.AUTH_LOGIN_EMAIL_IP_WINDOW_SECONDS).toBe(900);
    expect(defaults.AUTH_LOGIN_IP_BURST).toBe(50);
    expect(defaults.AUTH_LOGIN_IP_WINDOW_SECONDS).toBe(900);
    expect(defaults.AUTH_LOGIN_ACCOUNT_BURST).toBe(100);
    expect(defaults.AUTH_LOGIN_ACCOUNT_WINDOW_SECONDS).toBe(900);
    expect(defaults).not.toHaveProperty('AUTH_LOGIN_EMAIL_IP_DAILY_LIMIT');
  });

  it('an attempt from a never-seen address is charged one token from all three buckets in ONE atomic script call', async () => {
    const { limiter, client } = make();
    await limiter.admit('person@example.test', '203.0.113.9');
    expect(client.eval).toHaveBeenCalledTimes(1);
    const call = evalCall(client);
    expect(call.script).toBe(TOKEN_BUCKET_SCRIPT);
    expect(call.keys).toEqual([
      limiter.keyFor('email-ip', 'person@example.test\n203.0.113.9'),
      limiter.keyFor('ip', '203.0.113.9'),
      limiter.keyFor('account', 'person@example.test'),
    ]);
    expect(call.specs).toEqual([
      { capacity: 10, windowMs: 900_000, cost: 1 },
      { capacity: 50, windowMs: 900_000, cost: 1 },
      { capacity: 100, windowMs: 900_000, cost: 1 },
    ]);
    for (const key of call.keys) expect(key).not.toContain('@');
  });

  it('a known address (signed in to this account recently) is not charged the account-wide bucket — the deliberate difference from Twenty', async () => {
    const { limiter, client } = make({ known: true });
    await limiter.admit('person@example.test', '203.0.113.9');
    expect(evalCall(client).keys).toEqual([
      limiter.keyFor('email-ip', 'person@example.test\n203.0.113.9'),
      limiter.keyFor('ip', '203.0.113.9'),
    ]);
  });

  it('uniformity (denial test): an unknown and a real email are charged the same buckets, sizes and costs — admit() never looks up an account', async () => {
    const real = make();
    const unknown = make();
    await real.limiter.admit('real.person@example.test', '203.0.113.9');
    await unknown.limiter.admit('nobody-at-all@example.test', '203.0.113.9');
    expect(evalCall(unknown.client).specs).toEqual(evalCall(real.client).specs);
    expect(evalCall(unknown.client).keys.map((k) => k.split(':')[3])).toEqual(evalCall(real.client).keys.map((k) => k.split(':')[3]));
    // Its only Redis reads are the known-pair check and the bucket script; the service has no database dependency at all.
    expect(unknown.client.exists).toHaveBeenCalledTimes(1);
    expect(unknown.client.eval).toHaveBeenCalledTimes(1);
  });

  it('refused: 429 LOGIN_RATE_LIMITED with a whole-second retryAfter and the same wording whichever bucket was short', async () => {
    const short = async (index: number, retryMs: number) => (await outcome(make({ evalImpl: async () => [0, index, retryMs] }).limiter.admit('p@example.test', '203.0.113.9'))).body as Record<string, unknown>;
    const emailIp = await short(1, 89_500);
    const ip = await short(2, 89_500);
    const account = await short(3, 89_500);
    expect(emailIp).toEqual({ statusCode: 429, code: 'LOGIN_RATE_LIMITED', message: 'Too many sign-in attempts. Please try again in 2 minutes.', retryAfter: 90 });
    expect(ip).toEqual(emailIp);
    expect(account).toEqual(emailIp);
    // Never less than one second.
    expect((await short(1, 10)).retryAfter).toBe(1);
  });

  it('fail closed: a Redis error on the known-pair check or the script refuses with 503 RATE_LIMIT_UNAVAILABLE, never admits', async () => {
    const down = make({ evalImpl: async () => Promise.reject(new Error('ECONNREFUSED')) });
    expect(await outcome(down.limiter.admit('p@example.test', '203.0.113.9'))).toMatchObject({ status: 503, body: { code: 'RATE_LIMIT_UNAVAILABLE' } });
    const existsDown = make();
    existsDown.client.exists.mockRejectedValueOnce(new Error('timeout'));
    expect(await outcome(existsDown.limiter.admit('p@example.test', '203.0.113.9'))).toMatchObject({ status: 503 });
    expect(existsDown.client.eval).not.toHaveBeenCalled();
    const garbage = make({ evalImpl: async () => 'OK' });
    expect(await outcome(garbage.limiter.admit('p@example.test', '203.0.113.9'))).toMatchObject({ status: 503 });
  });

  it('success from a never-seen address refunds one token to the IP and account buckets, clears the pair, and marks it known', async () => {
    const { limiter, client, chain } = make({ known: false });
    await limiter.recordSuccess('person@example.test', '203.0.113.9');
    const call = evalCall(client);
    expect(call.keys).toEqual([limiter.keyFor('ip', '203.0.113.9'), limiter.keyFor('account', 'person@example.test')]);
    expect(call.specs).toEqual([
      { capacity: 50, windowMs: 900_000, cost: -1 },
      { capacity: 100, windowMs: 900_000, cost: -1 },
    ]);
    const pair = 'person@example.test\n203.0.113.9';
    expect(chain.del).toHaveBeenCalledWith(limiter.keyFor('email-ip', pair), limiter.keyFor('email-ip-daily', pair));
    expect(chain.set).toHaveBeenCalledWith(limiter.keyFor('known-ip', pair), '1', 'PX', 30 * 24 * 60 * 60 * 1000);
    expect(chain.exec).toHaveBeenCalledTimes(1);
  });

  it('success from a known address refunds only the IP bucket (the account bucket was never charged for it)', async () => {
    const { limiter, client } = make({ known: true });
    await limiter.recordSuccess('person@example.test', '203.0.113.9');
    expect(evalCall(client).keys).toEqual([limiter.keyFor('ip', '203.0.113.9')]);
    expect(evalCall(client).specs).toEqual([{ capacity: 50, windowMs: 900_000, cost: -1 }]);
  });

  it('recordSuccess and the reset refill are best effort: a Redis failure there never throws (the sign-in or reset already happened)', async () => {
    const down = make({ evalImpl: async () => Promise.reject(new Error('ECONNREFUSED')) });
    await expect(down.limiter.recordSuccess('p@example.test', '203.0.113.9')).resolves.toBeUndefined();
    down.client.del.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(down.limiter.refillAfterPasswordReset('p@example.test', '203.0.113.9')).resolves.toBeUndefined();
  });

  it('a password reset refills the email\'s buckets (Twenty): account-wide, plus the resetting address\'s (email, IP) — keyed exactly as admit() keys them', async () => {
    const { limiter, client } = make();
    await limiter.refillAfterPasswordReset('José@Example.test', '::ffff:203.0.113.9');
    expect(client.del).toHaveBeenCalledTimes(1);
    expect(client.del).toHaveBeenCalledWith(limiter.keyFor('account', 'jose@example.test'), limiter.keyFor('email-ip', 'jose@example.test\n203.0.113.9'));
    await limiter.admit('jose@example.test', '203.0.113.9');
    const keys = evalCall(client).keys;
    expect(keys[0]).toBe(limiter.keyFor('email-ip', 'jose@example.test\n203.0.113.9'));
    expect(keys[2]).toBe(limiter.keyFor('account', 'jose@example.test'));
    // The per-IP bucket is never refilled by a reset (it slows the address, not the account).
    expect(client.del.mock.calls.flat()).not.toContain(limiter.keyFor('ip', '203.0.113.9'));
    // No client address: only the account-wide bucket.
    client.del.mockClear();
    await limiter.refillAfterPasswordReset('jose@example.test', undefined);
    expect(client.del).toHaveBeenCalledWith(limiter.keyFor('account', 'jose@example.test'));
  });

  it('bypass switch: with RAB_DISABLE_RATE_LIMIT=true nothing touches Redis (and production never honours it: rate-limit-bypass.limiters.spec.ts)', async () => {
    process.env.RAB_DISABLE_RATE_LIMIT = 'true';
    try {
      const { limiter, client } = make();
      await limiter.admit('p@example.test', '203.0.113.9');
      await limiter.recordSuccess('p@example.test', '203.0.113.9');
      await limiter.refillAfterPasswordReset('p@example.test', '203.0.113.9');
      expect(client.exists).not.toHaveBeenCalled();
      expect(client.eval).not.toHaveBeenCalled();
      expect(client.del).not.toHaveBeenCalled();
    } finally {
      process.env.RAB_DISABLE_RATE_LIMIT = 'false';
    }
  });

  describe('limiterEmailIdentifier (Twenty\'s throttle normalisation)', () => {
    it.each([
      ['  Person@Example.TEST ', 'person@example.test'],
      ['José@example.test', 'jose@example.test'],
      ['jose\u0301@example.test', 'jose@example.test'], // combining accent
      ['ÅNGSTRÖM@example.test', 'angstrom@example.test'],
    ])('%j -> %j', (input, expected) => {
      expect(limiterEmailIdentifier(input)).toBe(expected);
    });
  });

  describe('limiterIpIdentifier', () => {
    it.each([
      ['203.0.113.9', '203.0.113.9'],
      ['::ffff:203.0.113.9', '203.0.113.9'],
      ['2001:db8:4:7::1', '2001:db8:4:7::/64'],
      ['2001:0db8:0004:0007:ffff:ffff:ffff:ffff', '2001:db8:4:7::/64'],
      ['2001:DB8:4:7:0:0:0:abc', '2001:db8:4:7::/64'],
      ['fe80::1%eth0', 'fe80:0:0:0::/64'],
      ['::1', '0:0:0:0::/64'],
      ['2001:db8::', '2001:db8:0:0::/64'],
      ['2001:db8:4:7::203.0.113.9', '2001:db8:4:7::/64'],
      [undefined, 'unknown'],
      ['not-an-ip', 'not-an-ip'],
    ])('%j -> %j', (input, expected) => {
      expect(limiterIpIdentifier(input)).toBe(expected);
    });

    it('two hosts in one /64 share the per-IP and (email, IP) keys; a neighbouring /64 does not', async () => {
      const { limiter, client } = make();
      await limiter.admit('p@example.test', '2001:db8:4:7::1');
      await limiter.admit('p@example.test', '2001:db8:4:7:aaaa:bbbb:cccc:dddd');
      await limiter.admit('p@example.test', '2001:db8:4:8::1');
      const [a, b, c] = [0, 1, 2].map((n) => evalCall(client, n).keys);
      expect(b).toEqual(a);
      expect(c![0]).not.toBe(a![0]);
      expect(c![1]).not.toBe(a![1]);
    });
  });
});
