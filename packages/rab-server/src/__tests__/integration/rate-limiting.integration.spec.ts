import 'reflect-metadata';

// Must be set before AppModule compiles — jest-setup.ts sets this 'true' for
// every spec file (the integration suite shares one IP across many spec
// files that each hit /auth/login repeatedly within the same 60s window,
// none of which is the abuse RabThrottlerModule exists to catch). This is
// the one file that deliberately flips it back, to exercise the real 5
// req/min/IP auth-endpoint limit end-to-end. Restored in afterAll — Jest
// runs spec files in a worker sequentially, not each in its own process, so
// a later file's own AppModule boot must see 'true' again, not this file's
// leftover override.
const ORIGINAL_FLAG = process.env.RAB_DISABLE_RATE_LIMIT;
process.env.RAB_DISABLE_RATE_LIMIT = 'false';
// PHASE 11 / EDGE-01: this suite's own "trust proxy (SEC-03)" tests below
// simulate a client talking through a trusted reverse proxy — supertest's
// direct connection has to stand in for that proxy's own immediate-peer
// address (loopback), so it must be explicitly configured as trusted here,
// the same way a real deployment would configure its actual proxy's
// address range. Set before AppModule compiles, same reasoning as the flag
// above. Restored in afterAll for the same reason.
const ORIGINAL_TRUSTED_PROXY_CIDRS = process.env.TRUSTED_PROXY_CIDRS;
process.env.TRUSTED_PROXY_CIDRS = '127.0.0.1/32,::1/128,::ffff:127.0.0.1/128';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../../app.module';
import { AccessTokenService } from '../../engine/core-modules/auth/token/services/access-token.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { ThrottlerRedisClientProvider } from '../../engine/core-modules/throttler/throttler-redis-client.provider';
import { buildTrustProxyPredicate } from '../../engine/utils/trusted-proxy.util';
import { clearThrottleState } from './helpers/throttle-state';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('rate limiting (integration)', () => {
  let app: INestApplication;
  let redis: ThrottlerRedisClientProvider;
  let accessTokens: AccessTokenService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    redis = moduleRef.get(ThrottlerRedisClientProvider);
    accessTokens = moduleRef.get(AccessTokenService);
    // Buckets left by an earlier suite in the same minute (e.g. attendance's throttle test) would make the first
    // login attempts below already count against this IP.
    await clearThrottleState(redis);
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    // Mirrors main.ts's bootstrap() — Test.createTestingModule never runs
    // that function, so this app-level Express setting has to be duplicated
    // here the same way ValidationPipe already is above, or the tracker
    // tests below would exercise Express's default (trust nothing) instead
    // of the real production setting. Uses the same trusted-CIDR predicate
    // main.ts builds, driven by TRUSTED_PROXY_CIDRS set above.
    const environmentService = moduleRef.get(EnvironmentService);
    app
      .getHttpAdapter()
      .getInstance()
      .set('trust proxy', buildTrustProxyPredicate(environmentService.trustedProxyCidrs));
    // Test-only introspection route, registered directly on the raw Express
    // instance this Jest-created app never exposes outside this process —
    // it lets the tests below assert on the exact `req.ip`/`req.ips` value
    // Express computes for a given X-Forwarded-For chain, which is what the
    // rate limiter's tracker actually keys on. Never present in the app
    // built by main.ts's real bootstrap().
    app.getHttpAdapter().getInstance().get('/__test-req-ip', (req: any, res: any) => {
      res.json({ ip: req.ip, ips: req.ips });
    });
    await app.init();
  });

  afterAll(async () => {
    await clearThrottleState(redis);
    await app.close();
    process.env.RAB_DISABLE_RATE_LIMIT = ORIGINAL_FLAG;
    process.env.TRUSTED_PROXY_CIDRS = ORIGINAL_TRUSTED_PROXY_CIDRS;
  });

  it('throttles repeated /auth/login attempts from the same IP — 5 pass, the 6th gets 429', async () => {
    // A fresh, never-reused email per run — this hits real Postgres (not
    // reset between test runs), and AuthService's own per-account lockout
    // (10 failures/15min) would otherwise eventually trip on a hardcoded
    // email shared with auth-abuse-cases.integration.spec.ts's own
    // unknown-email test, masking the 429 this test is actually checking for.
    const email = `ratelimit-${randomUUID()}@example.test`;
    const attempt = () => request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email, password: 'wrong' });

    for (let i = 0; i < 5; i++) {
      const res = await attempt();
      expect(res.status).toBe(401);
    }

    const sixth = await attempt();
    expect(sixth.status).toBe(429);
  });

  it('throttles repeated /auth/forgot-password attempts the same way', async () => {
    // A different address per attempt: one address alone stops at 3 (X1.4 per-address limit,
    // forgot-password-email-limit.integration.spec.ts); this test is about the per-IP route limit.
    const attempt = () => request(app.getHttpServer()).post('/rest/v1/auth/forgot-password').send({ email: `ratelimit-${randomUUID()}@example.test` });

    for (let i = 0; i < 5; i++) {
      const res = await attempt();
      expect(res.status).toBe(204);
    }

    const sixth = await attempt();
    expect(sixth.status).toBe(429);
  });

  it('the GLOBAL limit (120/min/IP) answers the 121st request with 429 and a Retry-After in seconds, which pollers rely on', async () => {
    // Phase C1 (contract §4): every polling client waits `Retry-After` after a 429. This is the global tier, not a
    // per-route @Throttle override: an ordinary authenticated route, unauthenticated here (the throttler guard runs
    // before the JWT guard, so 120 cheap 401s fill the bucket). A unique trusted client IP (CF-Connecting-IP, honoured
    // because loopback is a trusted proxy in this suite) keeps this bucket away from every other test.
    const clientIp = `198.51.100.${120 + Math.floor(Math.random() * 100)}`;
    const hit = () => request(app.getHttpServer()).get('/rest/v1/offers/mine').set('CF-Connecting-IP', clientIp);
    for (let i = 0; i < 120; i++) {
      const res = await hit();
      expect(res.status).toBe(401);
    }
    const limited = await hit();
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers['retry-after']);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });

  it('B1 venue Wi-Fi: behind ONE address each verified user has their own 120/min per route; no-token and forged-token requests share the address counter', async () => {
    // Phones on one venue Wi-Fi share one public address. A verified Bearer access token (signature only, checked in
    // memory) counts per address + user; the session behind it need not exist (these get 401 from JwtAuthGuard, which
    // still runs after the throttler and still refuses them). Anything without a verifiable token counts per address.
    const clientIp = `203.0.113.${10 + Math.floor(Math.random() * 200)}`;
    const bearer = () => accessTokens.sign({ sub: randomUUID(), org: randomUUID(), roles: ['staff'], sid: randomUUID() });
    const userA = bearer();
    const userB = bearer();
    const hit = (token?: string) => {
      const req = request(app.getHttpServer()).get('/rest/v1/offers/mine').set('CF-Connecting-IP', clientIp);
      return token ? req.set('Authorization', `Bearer ${token}`) : req;
    };

    for (let i = 0; i < 120; i++) expect((await hit(userA)).status).not.toBe(429);
    expect((await hit(userA)).status).toBe(429); // user A's own 121st: the limit per counter is unchanged
    expect((await hit(userB)).status).not.toBe(429); // the next person on the same Wi-Fi is unaffected
    expect((await hit()).status).toBe(401); // the address's own counter was not used by user A

    // Abuse case: forged tokens (a new made-up sub each time) never buy new counters; they fill the address's one.
    const forged = () => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: randomUUID() })).toString('base64url')}.forged`;
    for (let i = 0; i < 119; i++) expect((await hit(forged())).status).toBe(401);
    expect((await hit(forged())).status).toBe(429);
    expect((await hit()).status).toBe(429);
  });

  it.each([
    ['/rest/v1/auth/login', 5, () => ({ email: `ratelimit-${randomUUID()}@example.test`, password: 'wrong' })],
    ['/rest/v1/auth/forgot-password', 5, () => ({ email: `ratelimit-${randomUUID()}@example.test` })],
    ['/rest/v1/auth/mfa/challenge/verify', 10, () => ({ challengeToken: randomUUID(), code: '000000' })],
  ] as const)(
    '#572 M-1: %s stays per address when the caller attaches their own valid tokens (no extra credential budget per account)',
    async (path, limit, body) => {
      // A person holding several real accounts (a tenant admin can create staff accounts) attaches one of their own
      // verified tokens to each batch of attempts. Credential routes (@RateLimitRequired) never use the per-user counter,
      // so the second account's token, and a bare request, meet the same exhausted address counter.
      const clientIp = `192.0.2.${10 + Math.floor(Math.random() * 200)}`;
      const own = () => accessTokens.sign({ sub: randomUUID(), org: randomUUID(), roles: ['staff'], sid: randomUUID() });
      const tA = own();
      const tB = own();
      const attempt = (token?: string) => {
        const req = request(app.getHttpServer()).post(path).set('CF-Connecting-IP', clientIp).send(body());
        return token ? req.set('Authorization', `Bearer ${token}`) : req;
      };
      for (let i = 0; i < limit; i++) expect((await attempt(tA)).status).not.toBe(429);
      expect((await attempt(tB)).status).toBe(429);
      expect((await attempt()).status).toBe(429);
    },
  );

  it('does not throttle a normal authenticated GET route at the same volume', async () => {
    for (let i = 0; i < 6; i++) {
      const res = await request(app.getHttpServer()).get('/readyz');
      expect(res.status).toBe(200);
    }
  });

  // X1.2 (audit XA-01 / DUP-03): the one rate-limit switch is read per request, so these flip the flag for one test only.
  // A unique trusted client IP per test keeps each bucket away from every other test.
  const forgotFrom = (clientIp: string) => () =>
    request(app.getHttpServer())
      .post('/rest/v1/auth/forgot-password')
      .set('CF-Connecting-IP', clientIp)
      .send({ email: `ratelimit-bypass-${randomUUID()}@example.test` });
  const withFlag = async (value: string | undefined, body: () => Promise<void>) => {
    const previous = process.env.RAB_DISABLE_RATE_LIMIT;
    if (value === undefined) delete process.env.RAB_DISABLE_RATE_LIMIT;
    else process.env.RAB_DISABLE_RATE_LIMIT = value;
    try {
      await body();
    } finally {
      if (previous === undefined) delete process.env.RAB_DISABLE_RATE_LIMIT;
      else process.env.RAB_DISABLE_RATE_LIMIT = previous;
    }
  };

  it('X1.2: the explicit switch still works (RAB_DISABLE_RATE_LIMIT=true): 8 auth requests from one IP, no 429', async () => {
    const attempt = forgotFrom(`198.51.100.${10 + Math.floor(Math.random() * 50)}`);
    await withFlag('true', async () => {
      for (let i = 0; i < 8; i++) expect((await attempt()).status).toBe(204);
    });
  });

  it('X1.2 abuse case: JEST_WORKER_ID with the flag UNSET no longer skips the throttle (the old hidden `!== "false"` bypass did)', async () => {
    expect(process.env.JEST_WORKER_ID).toBeDefined();
    const attempt = forgotFrom(`203.0.113.${10 + Math.floor(Math.random() * 50)}`);
    await withFlag(undefined, async () => {
      for (let i = 0; i < 5; i++) expect((await attempt()).status).toBe(204);
      expect((await attempt()).status).toBe(429);
    });
  });

  describe('trust proxy (SEC-03 / PHASE 11 EDGE-01)', () => {
    // Deliberately no assertion pinned to a specific literal IP anywhere
    // below — supertest's direct connection resolves to whatever loopback
    // address Node picks (v4 vs v6 depends on the environment), so every
    // check here compares relative behavior (does the untrusted-hop value
    // survive into req.ip, or get discarded) rather than an exact string.
    //
    // TRUSTED_PROXY_CIDRS is set (top of file) to include loopback for this
    // whole suite — supertest's direct connection has to stand in for a
    // real trusted reverse proxy's own immediate-peer address. The tests
    // below prove Express's function-form `trust proxy` predicate resolves
    // X-Forwarded-For/CF-Connecting-IP correctly ONCE a hop is trusted;
    // `client-ip-trust.integration.spec.ts` proves the OPPOSITE, untrusted-
    // by-default topology, where none of this is honoured at all.

    it('a direct request with no X-Forwarded-For resolves req.ip to the real socket peer, not a proxy header', async () => {
      const res = await request(app.getHttpServer()).get('/__test-req-ip');
      expect(res.status).toBe(200);
      // No forwarded chain at all — req.ips must be empty (Express only
      // populates it from a trusted X-Forwarded-For), and req.ip must be a
      // real address, not undefined/empty.
      expect(res.body.ips).toEqual([]);
      expect(typeof res.body.ip).toBe('string');
      expect(res.body.ip.length).toBeGreaterThan(0);
    });

    it('one legitimate proxy hop (Render-like): the single forwarded value is trusted as the client IP', async () => {
      const claimedClientIp = '203.0.113.42'; // TEST-NET-3, RFC 5737 — never a routable real address
      const res = await request(app.getHttpServer())
        .get('/__test-req-ip')
        .set('X-Forwarded-For', claimedClientIp);
      expect(res.status).toBe(200);
      // The predicate trusts loopback (the immediate peer here) as a proxy
      // and walks one hop further into X-Forwarded-For; that next entry is
      // itself NOT in TRUSTED_PROXY_CIDRS, so the walk stops there and it
      // becomes the resolved req.ip — with a single-entry header, that
      // entry IS the claimed client IP.
      expect(res.body.ip).toBe(claimedClientIp);
    });

    it('a spoofed multi-hop X-Forwarded-For does not let a client inject an arbitrary "real" IP', async () => {
      // An attacker prepending their own fake hop in front of whatever a
      // real reverse proxy itself appends. If trust proxy were
      // misconfigured as `true` (trust every hop unconditionally), Express
      // would take the LEFTMOST entry — attacker-controlled — as req.ip.
      // With the CIDR-based predicate, the walk stops at the first address
      // NOT in TRUSTED_PROXY_CIDRS; this test simulates a real proxy's own
      // appended address as that first untrusted-as-a-further-hop entry and
      // asserts the attacker's own prepended, further-away entry is never
      // selected.
      const attackerClaimed = '10.0.0.1';
      const rendersRealAppend = '198.51.100.7'; // TEST-NET-2, RFC 5737
      const res = await request(app.getHttpServer())
        .get('/__test-req-ip')
        .set('X-Forwarded-For', `${attackerClaimed}, ${rendersRealAppend}`);
      expect(res.status).toBe(200);
      expect(res.body.ip).toBe(rendersRealAppend);
      expect(res.body.ip).not.toBe(attackerClaimed);
    });

    it('CF-Connecting-IP (Cloudflare-set, un-spoofable at the edge) takes priority over any X-Forwarded-For value when both are present', async () => {
      // Production is verified Cloudflare-fronted (live response headers:
      // Server: cloudflare, CF-RAY) — Cloudflare sets this header itself
      // from the real TCP connection, overwriting rather than appending, so
      // it stays trustworthy across however many additional hops sit
      // between Cloudflare and this process. A client-forged
      // X-Forwarded-For alongside it must not win.
      const realCfIp = '198.51.100.55';
      const forgedXff = '10.0.0.1';
      const attempt = () =>
        request(app.getHttpServer())
          .post('/rest/v1/auth/forgot-password')
          .set('CF-Connecting-IP', realCfIp)
          .set('X-Forwarded-For', forgedXff)
          .send({ email: `ratelimit-cf-${randomUUID()}@example.test` });

      for (let i = 0; i < 5; i++) {
        const res = await attempt();
        expect(res.status).toBe(204);
      }
      const sixth = await attempt();
      expect(sixth.status).toBe(429);

      // A different CF-Connecting-IP behind the SAME forged X-Forwarded-For
      // must NOT share that bucket — proving the tracker actually reads
      // CF-Connecting-IP, not silently falling back to the XFF value both
      // requests share.
      const otherCfRes = await request(app.getHttpServer())
        .post('/rest/v1/auth/forgot-password')
        .set('CF-Connecting-IP', '198.51.100.56')
        .set('X-Forwarded-For', forgedXff)
        .send({ email: `ratelimit-cf-${randomUUID()}@example.test` });
      expect(otherCfRes.status).toBe(204);
    });

    it('the throttler keys on the trusted client IP, not the raw header — two spoofed "first hops" behind the same real proxy still share one bucket', async () => {
      // Same real-proxy-appended IP, different attacker-supplied leftmost
      // entries. If the tracker were reading the untrusted leftmost value,
      // these would land in different buckets and never trip the limit
      // together; because trust proxy = 1 always resolves to the trusted
      // rightmost-of-the-trusted-boundary entry, they must share one bucket.
      const realProxyIp = '198.51.100.99';
      const attempt = (fakeLeftHop: string) =>
        request(app.getHttpServer())
          .post('/rest/v1/auth/forgot-password')
          .set('X-Forwarded-For', `${fakeLeftHop}, ${realProxyIp}`)
          .send({ email: `ratelimit-xff-${randomUUID()}@example.test` });

      for (let i = 0; i < 5; i++) {
        const res = await attempt(`10.0.0.${i}`);
        expect(res.status).toBe(204);
      }
      const sixth = await attempt('10.0.0.99');
      expect(sixth.status).toBe(429);
    });
  });
});
