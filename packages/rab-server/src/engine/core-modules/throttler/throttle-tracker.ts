import { SetMetadata, type ExecutionContext } from '@nestjs/common';

import { authCookieName, legacyAuthCookieName, countCookieOccurrences } from '../auth/constants/auth-cookie-policy';
import { isWellFormedWebSessionToken } from '../auth/constants/web-session-cookie.constants';
import { resolveClientIp } from '../../utils/client-ip.util';
import { RATE_LIMIT_REQUIRED } from './rab-throttler.guard';

/** Verifies an access token's signature, algorithm, issuer, audience and expiry; throws on any failure (no database read). */
export type AccessTokenSignatureVerifier = (token: string) => { sub?: unknown };

/** A Bearer value longer than this is never verified: it counts per address (a real access token is far shorter). */
export const MAX_TRACKED_BEARER_LENGTH = 4096;

const SUB_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

type TrackerRequest = { headers: Record<string, any>; ip?: string; socket?: { remoteAddress?: string } };

/** Marks a throttled route whose counter must stay per address whatever token is sent, without @RateLimitRequired's
 * Redis-outage behaviour (503). For public probes such as the workspace-host lookup. */
export const THROTTLE_PER_ADDRESS = 'throttlePerAddress';
export const ThrottlePerAddress = () => SetMetadata(THROTTLE_PER_ADDRESS, true);

const PER_ADDRESS_ONLY_MARKERS = [RATE_LIMIT_REQUIRED, THROTTLE_PER_ADDRESS] as const;

/**
 * Must this route count per address only? Yes for every credential route (`@RateLimitRequired`: sign-in, refresh, the
 * MFA challenge, forgot/reset/set-password, activate, OAuth and handoff, invitation redemption, email-change confirm)
 * and every `@ThrottlePerAddress` route, on the handler or the class. Otherwise a person could attach their OWN valid
 * Bearer token to a sign-in attempt and get one more credential budget per account they hold (#572 review, M-1).
 * Fails closed: no route context, or reading it throws, counts per address.
 */
export function routeCountsPerAddressOnly(context: Pick<ExecutionContext, 'getHandler' | 'getClass'> | undefined): boolean {
  if (!context) return true;
  try {
    const targets = [context.getHandler(), context.getClass()];
    return targets.some((target) => !target || PER_ADDRESS_ONLY_MARKERS.some((key) => Reflect.getMetadata(key, target) === true));
  } catch {
    return true;
  }
}

/**
 * B1 / Phase B "venue Wi-Fi limit" (owner hard stop, draft): the global throttler's tracker.
 *
 * Every phone on one venue Wi-Fi shares one public address, so a per-address tracker makes them share one 120 a minute
 * per route. Here a request whose Bearer access token VERIFIES (signature, algorithm, issuer, audience, expiry, all in
 * memory, no database read) counts as "this address + this user" (`<ip>|u:<sub>`): each signed-in person behind the
 * address gets their own budget, and one person on one address keeps exactly the old one (both the address and the user
 * are in the key, so moving between users never escapes the address, and a stolen token used from many addresses still
 * gets one budget per address, as before).
 *
 * Everything else counts per address, unchanged (`<ip>`):
 *   - every credential route and per-address probe (`routeCountsPerAddressOnly`: the caller passes no verifier there);
 *   - no Authorization header, or not `Bearer `;
 *   - a forged, expired, malformed, over-long or wrong-audience token (so a made-up token can never buy a fresh counter);
 *   - a web session value presented as Bearer (refused by JwtAuthGuard anyway);
 *   - any request carrying a web session cookie (either name): its value can only be checked against PostgreSQL, which
 *     this guard never reads, so the browser path stays per address.
 *
 * The tracker only chooses a counter. It never authenticates or authorises: JwtAuthGuard still runs afterwards and
 * refuses a revoked session, a suspended account or a wrong organisation exactly as before.
 */
export function resolveThrottleTracker(
  req: TrackerRequest,
  trustedProxyCidrs: readonly string[],
  verify: AccessTokenSignatureVerifier | undefined,
): string {
  const ip = resolveClientIp(req, trustedProxyCidrs);
  if (!verify) return ip;
  if (carriesWebSessionCookie(req.headers.cookie)) return ip;

  const authorization = req.headers.authorization;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return ip;
  const token = authorization.slice('Bearer '.length);
  if (!token || token.length > MAX_TRACKED_BEARER_LENGTH || isWellFormedWebSessionToken(token)) return ip;

  let sub: unknown;
  try {
    sub = verify(token).sub;
  } catch {
    return ip;
  }
  return typeof sub === 'string' && SUB_PATTERN.test(sub) ? `${ip}|u:${sub}` : ip;
}

const WEB_SESSION_COOKIE_NAMES = [
  legacyAuthCookieName('session'),
  authCookieName('session', { isProduction: false, hostPrefix: true, legacyMigration: false, sameSite: 'lax' }),
];

function carriesWebSessionCookie(header: unknown): boolean {
  if (typeof header !== 'string' || !header) return false;
  return WEB_SESSION_COOKIE_NAMES.some((name) => countCookieOccurrences(header, name) > 0);
}
