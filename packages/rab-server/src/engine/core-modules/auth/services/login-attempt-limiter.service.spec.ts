import { HttpException, Logger } from '@nestjs/common';

import { EnvironmentVariables } from '../../environment/environment-variables';
import { TOKEN_BUCKET_SCRIPT } from '../../rate-limit/token-bucket';
import {
  LIMITER_EMAIL_KEY_SQL,
  LoginAttemptLimiterService,
  REFRESH_REFUSED_TOKEN_IP_SCOPE,
  REFRESH_UNVERIFIED_IP_SCOPE,
  REFRESH_USER_IP_SCOPE,
  limiterEmailIdentifier,
  limiterIpIdentifier,
} from './login-attempt-limiter.service';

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
  /** Stands in for the database fold; the integration spec uses the real one. `fold` lets a test decide what it returns. */
  const pgFold = (value: string) => value;
  const make = (
    opts: { known?: boolean; generation?: string | null; evalImpl?: () => Promise<unknown>; databaseDown?: boolean; fold?: (value: string) => string } = {},
  ) => {
    const exec = jest.fn(async (): Promise<Array<[Error | null, unknown]> | null> => []);
    const chain = { del: jest.fn(), set: jest.fn(), exec };
    chain.del.mockReturnValue(chain);
    chain.set.mockReturnValue(chain);
    const client = {
      exists: jest.fn(async () => (opts.known ? 1 : 0)),
      get: jest.fn(async () => opts.generation ?? null),
      set: jest.fn(async (): Promise<string | null> => 'OK'),
      eval: jest.fn(opts.evalImpl ?? (async () => [1, 0, 0])),
      del: jest.fn(async () => 1),
      multi: jest.fn(() => chain),
    };
    const dataSource = {
      query: jest.fn(async (_sql: string, params: unknown[]) => {
        if (opts.databaseDown) throw Object.assign(new Error('connection refused for person@example.test'), { code: 'ECONNREFUSED' });
        return [{ email_key: (opts.fold ?? pgFold)(String(params[0])) }];
      }),
    };
    const limiter = new LoginAttemptLimiterService({ client } as never, env as never, dataSource as never);
    return { limiter, client, chain, dataSource };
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

  const charge = (over: Partial<{ email: string; ip: string; accountCharged: boolean; generation: string }> = {}) => ({
    email: 'person@example.test',
    ip: '203.0.113.9',
    accountCharged: true,
    generation: '0',
    ...over,
  });

  it('an attempt from a never-seen address is charged one token from all three buckets in ONE atomic script call, and says so', async () => {
    const { limiter, client } = make();
    await expect(limiter.admit('person@example.test', '203.0.113.9')).resolves.toEqual(charge());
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
    await expect(limiter.admit('person@example.test', '203.0.113.9')).resolves.toEqual(charge({ accountCharged: false }));
    expect(client.exists).toHaveBeenCalledWith(limiter.keyFor('known-ip', 'person@example.test\n203.0.113.9'));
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
    // Its only Redis reads are the generation, the known-pair check and the bucket script; no database dependency at all.
    expect(unknown.client.get).toHaveBeenCalledTimes(1);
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
    const generationDown = make();
    generationDown.client.get.mockRejectedValueOnce(new Error('timeout'));
    expect(await outcome(generationDown.limiter.admit('p@example.test', '203.0.113.9'))).toMatchObject({ status: 503 });
    expect(generationDown.client.eval).not.toHaveBeenCalled();
    const garbage = make({ evalImpl: async () => 'OK' });
    expect(await outcome(garbage.limiter.admit('p@example.test', '203.0.113.9'))).toMatchObject({ status: 503 });
  });

  it('success from a never-seen address refunds one token to the IP and account buckets, clears the pair, and marks it known', async () => {
    const { limiter, client, chain } = make();
    await limiter.recordSuccess(charge());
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
    await limiter.recordSuccess(charge({ accountCharged: false }));
    expect(evalCall(client).keys).toEqual([limiter.keyFor('ip', '203.0.113.9')]);
    expect(evalCall(client).specs).toEqual([{ capacity: 50, windowMs: 900_000, cost: -1 }]);
  });

  it('#503 review L2: the refund is exactly the charge — its address and account flag — and reads nothing from the request', async () => {
    const { limiter, client, chain } = make({ known: true });
    // Charged at A (203.0.113.9) with the account bucket; the code may be verified from anywhere: the refund is A's.
    await limiter.recordSuccess(charge({ ip: '198.51.100.20', accountCharged: true }));
    expect(evalCall(client).keys).toEqual([limiter.keyFor('ip', '198.51.100.20'), limiter.keyFor('account', 'person@example.test')]);
    // No Redis read decides the refund (the old code re-read the known flag, which could differ from what was charged).
    expect(client.exists).not.toHaveBeenCalled();
    expect(chain.set).toHaveBeenCalledWith(limiter.keyFor('known-ip', 'person@example.test\n198.51.100.20'), '1', 'PX', 30 * 24 * 60 * 60 * 1000);
  });

  it('#503 review L3: known addresses are per generation — the key a reset starts is read at admit and written on success', async () => {
    const { limiter, client, chain } = make({ generation: 'gen-after-reset' });
    const charged = await limiter.admit('person@example.test', '203.0.113.9');
    expect(charged).toEqual(charge({ generation: 'gen-after-reset' }));
    expect(client.get).toHaveBeenCalledWith(limiter.keyFor('known-generation', 'person@example.test'));
    // The pre-reset known key (generation '0') is not the one consulted.
    expect(client.exists).toHaveBeenCalledWith(limiter.keyFor('known-ip', 'person@example.test\n203.0.113.9\ngen-after-reset'));
    expect(client.exists).not.toHaveBeenCalledWith(limiter.keyFor('known-ip', 'person@example.test\n203.0.113.9'));
    await limiter.recordSuccess(charged);
    expect(chain.set).toHaveBeenCalledWith(limiter.keyFor('known-ip', 'person@example.test\n203.0.113.9\ngen-after-reset'), '1', 'PX', 30 * 24 * 60 * 60 * 1000);
  });

  it('recordSuccess and the reset refill are best effort: a Redis failure there never throws (the sign-in or reset already happened)', async () => {
    const down = make({ evalImpl: async () => Promise.reject(new Error('ECONNREFUSED')) });
    await expect(down.limiter.recordSuccess(charge())).resolves.toBeUndefined();
    down.chain.exec.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(down.limiter.refillAfterPasswordReset('p@example.test', '203.0.113.9')).resolves.toBeUndefined();
  });

  it('a password reset refills the email\'s buckets (Twenty): account-wide, plus the resetting address\'s (email, IP) — keyed exactly as admit() keys them — and starts a new known-address generation', async () => {
    const { limiter, client, chain } = make();
    await limiter.refillAfterPasswordReset('Jose@Example.test', '::ffff:203.0.113.9');
    expect(chain.del).toHaveBeenCalledTimes(1);
    expect(chain.del).toHaveBeenCalledWith(limiter.keyFor('account', 'jose@example.test'), limiter.keyFor('email-ip', 'jose@example.test\n203.0.113.9'));
    // The generation is its own command, written BEFORE the refill (#503 re-review L2).
    expect(client.set).toHaveBeenCalledTimes(1);
    expect(client.set.mock.invocationCallOrder[0]).toBeLessThan(client.multi.mock.invocationCallOrder[0]!);
    const [generationKey, generation, px, ttl] = client.set.mock.calls[0] as unknown as [string, string, string, number];
    expect(generationKey).toBe(limiter.keyFor('known-generation', 'jose@example.test'));
    expect(generation).toMatch(/^[0-9a-f-]{36}$/); // random, never a counter: an expired key cannot bring an old one back
    expect([px, ttl]).toEqual(['PX', 30 * 24 * 60 * 60 * 1000]);
    expect(chain.exec).toHaveBeenCalledTimes(1);
    await limiter.admit('jose@example.test', '203.0.113.9');
    const keys = evalCall(client).keys;
    expect(keys[0]).toBe(limiter.keyFor('email-ip', 'jose@example.test\n203.0.113.9'));
    expect(keys[2]).toBe(limiter.keyFor('account', 'jose@example.test'));
    // The per-IP bucket is never refilled by a reset (it slows the address, not the account).
    expect(chain.del.mock.calls.flat()).not.toContain(limiter.keyFor('ip', '203.0.113.9'));
    // No client address: only the account-wide bucket.
    chain.del.mockClear();
    await limiter.refillAfterPasswordReset('jose@example.test', undefined);
    expect(chain.del).toHaveBeenCalledWith(limiter.keyFor('account', 'jose@example.test'));
  });

  it('#503 review M1 (denial): a reset of the look-alike José@ account never touches jose@\'s buckets or generation', async () => {
    const { limiter, client, chain } = make();
    await limiter.refillAfterPasswordReset('José@example.test', '203.0.113.9');
    const touched = [...chain.del.mock.calls.flat(), ...client.set.mock.calls.map((call) => (call as unknown[])[0])];
    for (const key of [
      limiter.keyFor('account', 'jose@example.test'),
      limiter.keyFor('email-ip', 'jose@example.test\n203.0.113.9'),
      limiter.keyFor('known-generation', 'jose@example.test'),
    ]) {
      expect(touched).not.toContain(key);
    }
    expect(touched).toContain(limiter.keyFor('account', 'josé@example.test'));
  });

  describe('#503 re-review L2: per-command MULTI failures are never a silent success', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());
    const warnings = () => warn.mock.calls.map((call) => String(call[0]));

    it('recordSuccess: exec resolving [[null, 1], [Error(OOM), null]] logs a warning naming the failed command, no email; still resolves', async () => {
      const { limiter, chain } = make();
      chain.exec.mockResolvedValueOnce([[null, 1], [new Error('OOM command not allowed'), null]]);
      await expect(limiter.recordSuccess(charge())).resolves.toBeUndefined();
      expect(warnings()).toEqual([expect.stringContaining('SET known-ip: OOM command not allowed')]);
      for (const line of warnings()) expect(line).not.toMatch(/@|203\.0\.113/);
    });

    it('refillAfterPasswordReset: a failed generation SET is retried once and logged; a failed DEL is logged; the call still resolves', async () => {
      const { limiter, client, chain } = make();
      client.set.mockRejectedValueOnce(new Error('OOM command not allowed'));
      chain.exec.mockResolvedValueOnce([[new Error('OOM command not allowed'), null]]);
      await expect(limiter.refillAfterPasswordReset('person@example.test', '203.0.113.9')).resolves.toBeUndefined();
      expect(client.set).toHaveBeenCalledTimes(2);
      expect((client.set.mock.calls[0] as unknown[])[0]).toBe((client.set.mock.calls[1] as unknown[])[0]);
      expect(warnings()).toEqual([
        expect.stringContaining('SET known-generation after a password reset failed (attempt 1 of 2)'),
        expect.stringContaining('DEL account,email-ip: OOM command not allowed'),
      ]);
      for (const line of warnings()) expect(line).not.toMatch(/@|203\.0\.113/);
    });

    it('refillAfterPasswordReset: a generation SET that fails twice is logged twice and never throws (the reset already committed)', async () => {
      const { limiter, client } = make();
      client.set.mockRejectedValue(new Error('ECONNRESET'));
      await expect(limiter.refillAfterPasswordReset('person@example.test', undefined)).resolves.toBeUndefined();
      expect(client.set).toHaveBeenCalledTimes(2);
      expect(warnings().filter((line) => line.includes('known-generation'))).toHaveLength(2);
    });

    it('a discarded MULTI (exec resolves null) is logged too', async () => {
      const { limiter, chain } = make();
      chain.exec.mockResolvedValueOnce(null);
      await limiter.recordSuccess(charge());
      expect(warnings()).toEqual([expect.stringContaining('transaction discarded')]);
    });
  });

  it('bypass switch: with RAB_DISABLE_RATE_LIMIT=true nothing touches Redis (and production never honours it: rate-limit-bypass.limiters.spec.ts)', async () => {
    process.env.RAB_DISABLE_RATE_LIMIT = 'true';
    try {
      const { limiter, client } = make();
      await limiter.admit('p@example.test', '203.0.113.9');
      await limiter.recordSuccess(charge());
      await limiter.refillAfterPasswordReset('p@example.test', '203.0.113.9');
      expect(client.get).not.toHaveBeenCalled();
      expect(client.exists).not.toHaveBeenCalled();
      expect(client.multi).not.toHaveBeenCalled();
      expect(client.set).not.toHaveBeenCalled();
      expect(client.eval).not.toHaveBeenCalled();
      expect(client.del).not.toHaveBeenCalled();
    } finally {
      process.env.RAB_DISABLE_RATE_LIMIT = 'false';
    }
  });

  describe('limiterEmailIdentifier (the account lookup\'s normalisation, NOT Twenty\'s diacritic folding: #503 review M1)', () => {
    it.each([
      ['  Person@Example.TEST ', 'person@example.test'],
      ['José@example.test', 'josé@example.test'],
      ['ÅNGSTRÖM@example.test', 'ångström@example.test'],
    ])('%j -> %j', (input, expected) => {
      expect(limiterEmailIdentifier(input)).toBe(expected);
    });

    it('look-alike addresses (separate accounts) never share a key', () => {
      expect(limiterEmailIdentifier('ädmin@corp.test')).not.toBe(limiterEmailIdentifier('admin@corp.test'));
      expect(limiterEmailIdentifier('admin@cörp.test')).not.toBe(limiterEmailIdentifier('admin@corp.test'));
    });
  });

  describe('H75 (a): the email key is folded by the database (TW-6)', () => {
    it('runs the approved statement on the trimmed, JS-lowered address, before any Redis call', async () => {
      const { limiter, client, dataSource } = make();
      await limiter.admit('  Person@Example.TEST ', '203.0.113.9');
      expect(dataSource.query).toHaveBeenCalledWith(LIMITER_EMAIL_KEY_SQL, ['person@example.test']);
      expect(LIMITER_EMAIL_KEY_SQL).toBe('SELECT lower($1::public.citext)::text AS email_key');
      expect(dataSource.query.mock.invocationCallOrder[0]!).toBeLessThan(client.get.mock.invocationCallOrder[0]!);
    });

    it('the key is what the database returns, not the JS fold: the charge and every Redis key follow it', async () => {
      const { limiter, client } = make({ fold: (value) => `db:${value}` });
      const charged = await limiter.admit('Person@Example.test', '203.0.113.9');
      expect(charged.email).toBe('db:person@example.test');
      expect(client.get).toHaveBeenCalledWith(limiter.keyFor('known-generation', 'db:person@example.test'));
      expect(evalCall(client).keys).toContain(limiter.keyFor('account', 'db:person@example.test'));
    });

    it('ABUSE: two submitted addresses the database folds alike share every bucket, whatever the JS fold says', async () => {
      const fold = (value: string) => (value === 'b@corp.test' ? 'a@corp.test' : value);
      const first = make({ fold });
      const second = make({ fold });
      await first.limiter.admit('a@corp.test', '203.0.113.9');
      await second.limiter.admit('b@corp.test', '203.0.113.9');
      expect(evalCall(first.client).keys).toEqual(evalCall(second.client).keys);
    });

    it('addresses the database keeps apart (look-alikes) get separate buckets', async () => {
      const accented = make();
      const plain = make();
      await accented.limiter.admit('ädmin@corp.test', '203.0.113.9');
      await plain.limiter.admit('admin@corp.test', '203.0.113.9');
      expect(evalCall(accented.client).keys).not.toEqual(evalCall(plain.client).keys);
    });

    it('fails closed: a database error refuses the attempt with 503, touches no bucket, and never falls back to the JS fold', async () => {
      const down = make({ databaseDown: true });
      expect(await outcome(down.limiter.admit('p@example.test', '203.0.113.9'))).toMatchObject({ status: 503, body: { code: 'RATE_LIMIT_UNAVAILABLE' } });
      expect(down.client.get).not.toHaveBeenCalled();
      expect(down.client.eval).not.toHaveBeenCalled();
    });

    it('refill after a reset never throws when the database is down (the reset has committed), and writes nothing', async () => {
      const down = make({ databaseDown: true });
      await expect(down.limiter.refillAfterPasswordReset('p@example.test', '203.0.113.9')).resolves.toBeUndefined();
      expect(down.dataSource.query).toHaveBeenCalledTimes(2);
      expect(down.client.set).not.toHaveBeenCalled();
      expect(down.client.multi).not.toHaveBeenCalled();
    });
  });

  describe('limiterIpIdentifier', () => {
    it.each([
      ['203.0.113.9', '203.0.113.9'],
      ['::ffff:203.0.113.9', '203.0.113.9'],
      // #503 review I6a: every IPv4-mapped spelling unmaps (ipaddr.js process()).
      ['::FFFF:203.0.113.9', '203.0.113.9'],
      ['::ffff:cb00:7109', '203.0.113.9'],
      ['0:0:0:0:0:ffff:203.0.113.9', '203.0.113.9'],
      ['0000:0000:0000:0000:0000:ffff:cb00:7109', '203.0.113.9'],
      [' 203.0.113.9 ', '203.0.113.9'],
      ['2001:db8:4:7::1', '2001:db8:4:7::/64'],
      ['2001:0db8:0004:0007:ffff:ffff:ffff:ffff', '2001:db8:4:7::/64'],
      ['2001:DB8:4:7:0:0:0:abc', '2001:db8:4:7::/64'],
      ['fe80::1%eth0', 'fe80:0:0:0::/64'],
      ['::1', '0:0:0:0::/64'],
      ['2001:db8::', '2001:db8:0:0::/64'],
      ['2001:db8:4:7::203.0.113.9', '2001:db8:4:7::/64'],
      [undefined, 'unknown'],
      ['not-an-ip', 'not-an-ip'],
      // #503 re-review I3(1): forms ipaddr.js would read as an address, but Node does not, stay literal keys.
      ['1', '1'],
      ['3232235777', '3232235777'],
      ['010.0.0.1', '010.0.0.1'],
      ['0x7f.1', '0x7f.1'],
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
  describe('H243: sign-in renewal buckets (venue Wi-Fi)', () => {
    const USER_A = '00000000-0000-4000-8000-00000000000a';
    const USER_B = '00000000-0000-4000-8000-00000000000b';
    const TOKEN_HASH = 'a'.repeat(64);
    const OTHER_TOKEN_HASH = 'b'.repeat(64);

    it('defaults: 5 per 60 s per (address, user) and 5 per 60 s per address for unverified renewals', () => {
      expect(defaults.AUTH_REFRESH_USER_IP_BURST).toBe(5);
      expect(defaults.AUTH_REFRESH_USER_IP_WINDOW_SECONDS).toBe(60);
      expect(defaults.AUTH_REFRESH_INVALID_IP_BURST).toBe(5);
      expect(defaults.AUTH_REFRESH_INVALID_IP_WINDOW_SECONDS).toBe(60);
    });

    it('a matched token charges ONE bucket, (address, user), in one script call; no email fold, no database read', async () => {
      const { limiter, client, dataSource } = make();
      await limiter.admitRefresh(USER_A, '203.0.113.9');
      expect(client.eval).toHaveBeenCalledTimes(1);
      const call = evalCall(client);
      expect(call.script).toBe(TOKEN_BUCKET_SCRIPT);
      expect(call.keys).toEqual([limiter.keyFor(REFRESH_USER_IP_SCOPE, `${USER_A}\n203.0.113.9`)]);
      expect(call.specs).toEqual([{ capacity: 5, windowMs: 60_000, cost: 1 }]);
      expect(dataSource.query).not.toHaveBeenCalled();
    });

    it('denial: two people behind one address never share a bucket, and the unverified bucket is a third, separate one', async () => {
      const { limiter, client } = make();
      await limiter.admitRefresh(USER_A, '203.0.113.9');
      await limiter.admitRefresh(USER_B, '203.0.113.9');
      await limiter.chargeUnverifiedRefresh('203.0.113.9');
      const keys = [0, 1, 2].map((n) => evalCall(client, n).keys[0]);
      expect(new Set(keys).size).toBe(3);
      expect(keys[2]).toBe(limiter.keyFor(REFRESH_UNVERIFIED_IP_SCOPE, '203.0.113.9'));
      expect(evalCall(client, 2).specs).toEqual([{ capacity: 5, windowMs: 60_000, cost: 1 }]);
    });

    it('denial: every unverified value from one /64 lands on the SAME bucket (no value, and no address in the /64, buys a fresh counter)', async () => {
      const { limiter, client } = make();
      await limiter.chargeUnverifiedRefresh('2001:db8:4:7::1');
      await limiter.chargeUnverifiedRefresh('2001:db8:4:7:aaaa:bbbb:cccc:dddd');
      await limiter.chargeUnverifiedRefresh('2001:db8:4:8::1');
      const [a, b, c] = [0, 1, 2].map((n) => evalCall(client, n).keys[0]);
      expect(b).toBe(a);
      expect(c).not.toBe(a);
      // The (address, user) bucket groups the /64 the same way.
      await limiter.admitRefresh(USER_A, '2001:db8:4:7::1');
      await limiter.admitRefresh(USER_A, '2001:db8:4:7::2');
      expect(evalCall(client, 4).keys).toEqual(evalCall(client, 3).keys);
    });

    it('no token, user id or address appears in a Redis key', async () => {
      const { limiter, client } = make();
      await limiter.admitRefresh(USER_A, '203.0.113.9');
      await limiter.chargeUnverifiedRefresh('203.0.113.9');
      for (const n of [0, 1]) {
        const [key] = evalCall(client, n).keys;
        expect(key).toMatch(/^crewflow:test:login-rate:refresh-(user|unverified|refused-token)-ip:[0-9a-f]{64}$/);
        expect(key).not.toContain(USER_A);
        expect(key).not.toContain('203.0.113.9');
      }
    });

    it('refused: 429 REFRESH_RATE_LIMITED with a whole-second retryAfter and the same wording whichever bucket was short', async () => {
      const { limiter } = make({ evalImpl: async () => [0, 1, 11_200] });
      const user = await outcome(limiter.admitRefresh(USER_A, '203.0.113.9'));
      const unverified = await outcome(limiter.chargeUnverifiedRefresh('203.0.113.9'));
      expect(user.status).toBe(429);
      expect(user.body).toEqual({
        statusCode: 429,
        code: 'REFRESH_RATE_LIMITED',
        message: 'Too many sign-in renewals. Please try again in 12 seconds.',
        retryAfter: 12,
      });
      expect(unverified).toEqual(user);
    });

    it('a matched token that is then refused gives the user token back and charges THAT token\'s bucket at the address (two calls, refund first)', async () => {
      const { limiter, client } = make();
      await limiter.refuseMatchedRefresh(USER_A, TOKEN_HASH, '203.0.113.9');
      expect(client.eval).toHaveBeenCalledTimes(2);
      expect(evalCall(client, 0).keys).toEqual([limiter.keyFor(REFRESH_USER_IP_SCOPE, `${USER_A}\n203.0.113.9`)]);
      expect(evalCall(client, 0).specs).toEqual([{ capacity: 5, windowMs: 60_000, cost: -1 }]);
      expect(evalCall(client, 1).keys).toEqual([limiter.keyFor(REFRESH_REFUSED_TOKEN_IP_SCOPE, `${TOKEN_HASH}\n203.0.113.9`)]);
      expect(evalCall(client, 1).specs).toEqual([{ capacity: 5, windowMs: 60_000, cost: 1 }]);
    });

    it('#654 review M2 (denial): a refused real token never charges the per-address unknown-value bucket, and two refused tokens never share a bucket', async () => {
      const { limiter, client } = make();
      await limiter.refuseMatchedRefresh(USER_A, TOKEN_HASH, '203.0.113.9');
      await limiter.refuseMatchedRefresh(USER_A, OTHER_TOKEN_HASH, '203.0.113.9');
      await limiter.chargeUnverifiedRefresh('203.0.113.9');
      const charged = [1, 3, 4].map((n) => evalCall(client, n).keys[0]);
      expect(new Set(charged).size).toBe(3);
      expect(charged.slice(0, 2)).not.toContain(limiter.keyFor(REFRESH_UNVERIFIED_IP_SCOPE, '203.0.113.9'));
      expect(charged[0]).not.toContain(TOKEN_HASH); // the stored hash is hashed again into the key, never written as is
      // The refused-token bucket groups an IPv6 /64 like the others.
      await limiter.refuseMatchedRefresh(USER_A, TOKEN_HASH, '2001:db8:4:7::1');
      await limiter.refuseMatchedRefresh(USER_A, TOKEN_HASH, '2001:db8:4:7::2');
      expect(evalCall(client, 8).keys).toEqual(evalCall(client, 6).keys);
    });

    it('a refused token whose own bucket is short answers the same 429 REFRESH_RATE_LIMITED, after the person\'s refund was written', async () => {
      const replies = [[1, 0, 0], [0, 1, 7_000]];
      const { limiter, client } = make({ evalImpl: async () => replies.shift() });
      const result = await outcome(limiter.refuseMatchedRefresh(USER_A, TOKEN_HASH, '203.0.113.9'));
      expect(result.status).toBe(429);
      expect(result.body).toMatchObject({ code: 'REFRESH_RATE_LIMITED', retryAfter: 7 });
      expect(evalCall(client, 0).specs).toEqual([{ capacity: 5, windowMs: 60_000, cost: -1 }]);
    });

    it('#654 review I3: Redis failing on either half of the refused-token path is a 503 (the refund or the charge)', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      for (const failAt of [0, 1]) {
        let n = 0;
        const { limiter } = make({ evalImpl: async () => (n++ === failAt ? Promise.reject(new Error('Connection is closed.')) : [1, 0, 0]) });
        const result = await outcome(limiter.refuseMatchedRefresh(USER_A, TOKEN_HASH, '203.0.113.9'));
        expect(result.status).toBe(503);
        expect(result.body).toMatchObject({ code: 'RATE_LIMIT_UNAVAILABLE', retryAfter: 5 });
      }
    });

    it('fail closed: a Redis error or an unexpected reply refuses every renewal path with 503 RATE_LIMIT_UNAVAILABLE (retryAfter 5)', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      for (const evalImpl of [async () => Promise.reject(new Error('Connection is closed.')), async () => 'OK']) {
        const { limiter } = make({ evalImpl });
        for (const run of [
          () => limiter.admitRefresh(USER_A, '203.0.113.9'),
          () => limiter.chargeUnverifiedRefresh('203.0.113.9'),
          () => limiter.refuseMatchedRefresh(USER_A, TOKEN_HASH, '203.0.113.9'),
        ]) {
          const result = await outcome(run());
          expect(result.status).toBe(503);
          expect(result.body).toMatchObject({ code: 'RATE_LIMIT_UNAVAILABLE', retryAfter: 5 });
        }
      }
    });

    it('bypass switch: with RAB_DISABLE_RATE_LIMIT=true the renewal buckets never touch Redis', async () => {
      process.env.RAB_DISABLE_RATE_LIMIT = 'true';
      try {
        const { limiter, client } = make();
        await limiter.admitRefresh(USER_A, '203.0.113.9');
        await limiter.chargeUnverifiedRefresh('203.0.113.9');
        await limiter.refuseMatchedRefresh(USER_A, TOKEN_HASH, '203.0.113.9');
        expect(client.eval).not.toHaveBeenCalled();
      } finally {
        process.env.RAB_DISABLE_RATE_LIMIT = 'false';
      }
    });
  });
});
