import type { ExecutionContext, Type } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import jwt from 'jsonwebtoken';

import { AccessTokenService, DERIVED_JWT_KID } from '../auth/token/services/access-token.service';
import type { EnvironmentService } from '../environment/environment.service';
import { rabThrottlerOptions } from './throttler-options.factory';
import { RateLimitRequired } from './rab-throttler.guard';
import { MAX_TRACKED_BEARER_LENGTH, resolveThrottleTracker, routeCountsPerAddressOnly, ThrottlePerAddress } from './throttle-tracker';
import type { ThrottlerRedisClientProvider } from './throttler-redis-client.provider';

/**
 * B1 venue Wi-Fi limit: which counter a request lands in. Real AccessTokenService (real HS256 signing and verification),
 * a request object shaped like Express's. The abuse cases are the point: nothing a client can make up without a valid
 * access token ever gets a counter other than its address's.
 */
const SECRET = 'a'.repeat(32);
const VENUE_IP = '203.0.113.10';
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

function buildTokens(secret = SECRET): AccessTokenService {
  const values: Record<string, unknown> = { APP_SECRET: secret };
  const env = { get: jest.fn((key: string) => values[key]) } as unknown as EnvironmentService;
  return new AccessTokenService(new JwtService(), env);
}

const tokens = buildTokens();
const verify = (token: string) => tokens.verify(token);
const tokenFor = (sub: string) => tokens.sign({ sub, org: 'org-1', roles: ['staff'], sid: `sid-${sub}` });

function req(headers: Record<string, string> = {}, ip = VENUE_IP) {
  return { headers, ip, socket: { remoteAddress: ip } };
}

describe('resolveThrottleTracker (venue Wi-Fi: per address + verified user)', () => {
  it('a verified Bearer token counts per address AND user', () => {
    expect(resolveThrottleTracker(req({ authorization: `Bearer ${tokenFor(USER_A)}` }), [], verify)).toBe(`${VENUE_IP}|u:${USER_A}`);
  });

  it('two people on one venue Wi-Fi get two counters; one person keeps one counter whatever session they use', () => {
    const a = resolveThrottleTracker(req({ authorization: `Bearer ${tokenFor(USER_A)}` }), [], verify);
    const b = resolveThrottleTracker(req({ authorization: `Bearer ${tokenFor(USER_B)}` }), [], verify);
    const a2 = resolveThrottleTracker(
      req({ authorization: `Bearer ${tokens.sign({ sub: USER_A, org: 'org-2', roles: ['staff'], sid: 'another-session' })}` }),
      [],
      verify,
    );
    expect(a).not.toBe(b);
    expect(a2).toBe(a);
  });

  it('the address stays in the key: the same user from another address is another counter (never fewer limits than before)', () => {
    const here = resolveThrottleTracker(req({ authorization: `Bearer ${tokenFor(USER_A)}` }), [], verify);
    const there = resolveThrottleTracker(req({ authorization: `Bearer ${tokenFor(USER_A)}` }, '198.51.100.7'), [], verify);
    expect(here.startsWith(`${VENUE_IP}|`)).toBe(true);
    expect(there.startsWith('198.51.100.7|')).toBe(true);
  });

  it('no Authorization header, or a non-Bearer scheme, counts per address (unchanged)', () => {
    expect(resolveThrottleTracker(req(), [], verify)).toBe(VENUE_IP);
    expect(resolveThrottleTracker(req({ authorization: `Basic ${Buffer.from('a:b').toString('base64')}` }), [], verify)).toBe(VENUE_IP);
    expect(resolveThrottleTracker(req({ authorization: 'Bearer ' }), [], verify)).toBe(VENUE_IP);
  });

  describe('abuse cases: a made-up token never buys a new counter', () => {
    it('a token signed with another key counts per address', () => {
      const forged = buildTokens('b'.repeat(32)).sign({ sub: USER_A, org: 'org-1', roles: ['staff'], sid: 'x' });
      expect(resolveThrottleTracker(req({ authorization: `Bearer ${forged}` }), [], verify)).toBe(VENUE_IP);
    });

    it('random Bearer strings (a counter per request, if they were trusted) all count per address', () => {
      for (let i = 0; i < 20; i++) {
        const junk = `eyJ${Math.random().toString(36).slice(2)}.${Math.random().toString(36).slice(2)}.sig${i}`;
        expect(resolveThrottleTracker(req({ authorization: `Bearer ${junk}` }), [], verify)).toBe(VENUE_IP);
      }
    });

    it('an unsigned (alg none) token with a chosen sub counts per address', () => {
      // Everything a real access token carries (issuer, audience, the signing kid) except a signature, so only the pinned
      // algorithm can reject it (#572 review L2: the old token also had the wrong issuer and audience).
      const none = jwt.sign({ sub: USER_A, org: 'org-1', roles: ['staff'], sid: 'x', iss: 'rab-auth', aud: 'rab-api' }, '', {
        algorithm: 'none',
        keyid: DERIVED_JWT_KID,
      });
      expect(resolveThrottleTracker(req({ authorization: `Bearer ${none}` }), [], verify)).toBe(VENUE_IP);
    });

    it('an expired token counts per address', () => {
      const expired = tokens.sign({ sub: USER_A, org: 'org-1', roles: ['staff'], sid: 'x' }, 0);
      expect(resolveThrottleTracker(req({ authorization: `Bearer ${expired}` }), [], verify)).toBe(VENUE_IP);
    });

    it('an over-long Bearer value is never verified and counts per address', () => {
      const verifySpy = jest.fn(verify);
      const long = `${tokenFor(USER_A)}${'A'.repeat(MAX_TRACKED_BEARER_LENGTH)}`;
      expect(resolveThrottleTracker(req({ authorization: `Bearer ${long}` }), [], verifySpy)).toBe(VENUE_IP);
      expect(verifySpy).not.toHaveBeenCalled();
    });

    it('a web session value sent as Bearer counts per address and is never verified', () => {
      const verifySpy = jest.fn(verify);
      expect(resolveThrottleTracker(req({ authorization: `Bearer crewflow_sess_${'a'.repeat(43)}` }), [], verifySpy)).toBe(VENUE_IP);
      expect(verifySpy).not.toHaveBeenCalled();
    });

    it('a verified token whose sub is not an id (e.g. contains the key separator) counts per address', () => {
      const odd = tokens.sign({ sub: `${USER_A}|u:${USER_B}`, org: 'org-1', roles: ['staff'], sid: 'x' });
      expect(resolveThrottleTracker(req({ authorization: `Bearer ${odd}` }), [], verify)).toBe(VENUE_IP);
    });
  });

  it.each(['crewflow_session', '__Host-crewflow_session'])(
    'a request carrying a web session cookie (%s) counts per address even with a valid Bearer (browser path unchanged)',
    (name) => {
      const headers = { cookie: `theme=dark; ${name}=whatever`, authorization: `Bearer ${tokenFor(USER_A)}` };
      expect(resolveThrottleTracker(req(headers), [], verify)).toBe(VENUE_IP);
    },
  );

  it('an unrelated cookie (for example a CDN cookie on a phone) does not stop the per-user counter', () => {
    const headers = { cookie: '__cf_bm=abc', authorization: `Bearer ${tokenFor(USER_A)}` };
    expect(resolveThrottleTracker(req(headers), [], verify)).toBe(`${VENUE_IP}|u:${USER_A}`);
  });

  it('without a verifier (wiring absent) everything counts per address, as before', () => {
    expect(resolveThrottleTracker(req({ authorization: `Bearer ${tokenFor(USER_A)}` }), [], undefined)).toBe(VENUE_IP);
  });
});

describe('rabThrottlerOptions wiring', () => {
  const redis = { client: {} } as unknown as ThrottlerRedisClientProvider;
  const env = { trustedProxyCidrs: [] } as unknown as EnvironmentService;

  it('keeps the global tier at 120 per 60 s (the number per counter is unchanged)', () => {
    const options = rabThrottlerOptions(redis, env, tokens) as { throttlers: Array<{ name: string; ttl: number; limit: number }> };
    expect(options.throttlers).toEqual([{ name: 'default', ttl: 60_000, limit: 120 }]);
  });

  type GetTracker = (r: unknown, context?: unknown) => string | Promise<string>;
  const getTracker = () => (rabThrottlerOptions(redis, env, tokens) as { getTracker: GetTracker }).getTracker;

  it('getTracker uses the verified user on an ordinary route when the module passes AccessTokenService', async () => {
    const context = contextFor(OrdinaryController, 'list');
    await expect(Promise.resolve(getTracker()(req({ authorization: `Bearer ${tokenFor(USER_A)}` }), context))).resolves.toBe(
      `${VENUE_IP}|u:${USER_A}`,
    );
    await expect(Promise.resolve(getTracker()(req({ authorization: 'Bearer forged.token.here' }), context))).resolves.toBe(VENUE_IP);
  });

  it('#572 M-1: a credential route counts per address even with the caller\'s own valid token (no extra sign-in budget per account)', async () => {
    for (const [cls, handler] of [
      [CredentialController, 'login'],
      [MarkedClassController, 'anything'],
      [ProbeController, 'lookup'],
    ] as const) {
      await expect(Promise.resolve(getTracker()(req({ authorization: `Bearer ${tokenFor(USER_A)}` }), contextFor(cls, handler)))).resolves.toBe(
        VENUE_IP,
      );
    }
  });

  it('fails closed: no route context, or one that throws, counts per address', async () => {
    const bearer = req({ authorization: `Bearer ${tokenFor(USER_A)}` });
    await expect(Promise.resolve(getTracker()(bearer))).resolves.toBe(VENUE_IP);
    const broken = { getHandler: () => { throw new Error('boom'); }, getClass: () => OrdinaryController };
    await expect(Promise.resolve(getTracker()(bearer, broken))).resolves.toBe(VENUE_IP);
  });
});

describe('routeCountsPerAddressOnly', () => {
  it('true for @RateLimitRequired on the handler or the class, and for @ThrottlePerAddress; false otherwise', () => {
    expect(routeCountsPerAddressOnly(contextFor(CredentialController, 'login'))).toBe(true);
    expect(routeCountsPerAddressOnly(contextFor(MarkedClassController, 'anything'))).toBe(true);
    expect(routeCountsPerAddressOnly(contextFor(ProbeController, 'lookup'))).toBe(true);
    expect(routeCountsPerAddressOnly(contextFor(OrdinaryController, 'list'))).toBe(false);
    expect(routeCountsPerAddressOnly(undefined)).toBe(true);
  });
});

class CredentialController {
  @RateLimitRequired()
  login(): void {}
}

@RateLimitRequired()
class MarkedClassController {
  anything(): void {}
}

class ProbeController {
  @ThrottlePerAddress()
  lookup(): void {}
}

class OrdinaryController {
  list(): void {}
}

function contextFor(cls: Type<unknown>, handler: string): Pick<ExecutionContext, 'getHandler' | 'getClass'> {
  const fn = (cls.prototype as Record<string, unknown>)[handler] as () => void;
  return { getHandler: () => fn, getClass: (() => cls) as ExecutionContext['getClass'] };
}
