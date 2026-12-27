import { authCookieName, legacyAuthCookieName, countCookieOccurrences } from '../auth/constants/auth-cookie-policy';
import { isWellFormedWebSessionToken } from '../auth/constants/web-session-cookie.constants';
import { resolveClientIp } from '../../utils/client-ip.util';

/** Verifies an access token's signature, algorithm, issuer, audience and expiry; throws on any failure (no database read). */
export type AccessTokenSignatureVerifier = (token: string) => { sub?: unknown };

/** A Bearer value longer than this is never verified: it counts per address (a real access token is far shorter). */
export const MAX_TRACKED_BEARER_LENGTH = 4096;

const SUB_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

type TrackerRequest = { headers: Record<string, any>; ip?: string; socket?: { remoteAddress?: string } };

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
