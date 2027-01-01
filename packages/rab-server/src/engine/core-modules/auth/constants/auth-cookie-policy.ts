import { CookieOptions, Request, Response } from 'express';

import {
  buildOAuthHandoffCookieOptions,
  buildOAuthTxCookieOptions,
  clearOAuthHandoffCookieOptions,
  clearOAuthTxCookieOptions,
  OAUTH_HANDOFF_COOKIE_NAME,
  OAUTH_HANDOFF_TTL_MS,
  OAUTH_TX_COOKIE_NAME,
  OAUTH_TX_TTL_MS,
} from './oauth-cookies.constants';
import { AuthCookieAttributes, AuthCookieSameSite, DEFAULT_AUTH_COOKIE_SAME_SITE, isAuthCookieSameSite } from './cookie-attributes';
import { buildRefreshCookieOptions, clearRefreshCookieOptions, REFRESH_COOKIE_NAME } from './refresh-cookie.constants';
import { buildWebSessionCookieOptions, clearWebSessionCookieOptions, WEB_SESSION_COOKIE_NAME } from './web-session-cookie.constants';

/**
 * Wave 2 lane A2 (B3) — the ONE place that decides each browser auth cookie's name and attributes.
 *
 * Two modes, selected by AUTH_COOKIE_HOST_PREFIX_ENABLED (default false):
 *   legacy (flag off): `crewflow_session` Path=/rest/v1, `rab_rt` Path=/rest/v1/auth, `crewflow_oauth_tx` Path=/rest/v1/auth,
 *                      `crewflow_oauth_handoff` Path=/rest/v1/auth/oauth; Secure in production (and always with
 *                      SameSite=None).
 *   host (flag on):    the same names with the `__Host-` prefix. The browser then enforces Secure, Path=/ and no Domain,
 *                      so neither a sibling subdomain nor plain-http content can set, overwrite or shadow them (cookie
 *                      tossing). Path=/ is required by the prefix; every API route is under /rest/v1 and the only
 *                      non-/rest/v1 route (/healthz) never reads cookies, so the credential reaches no new handler.
 *                      Production turns this on (docker-compose.production.yml, BUG-001).
 *
 * SameSite (BUG-001), both modes: AUTH_COOKIE_SAME_SITE (`lax` default, `strict`, `none`) for the session, refresh and
 * OAuth handoff cookies; the OAuth transaction cookie is always Lax (the provider's callback is a cross-site top-level
 * GET). The web app reaches the API on its own address (`/rest/v1`), so these are first-party cookies; the old hard-coded
 * production `SameSite=None` (a cross-site web/API split) was dropped or partitioned by Safari ITP, Firefox Total Cookie
 * Protection, Brave and Chrome with third-party cookies off. `none` stays an opt-in: it forces Secure and logs a startup
 * warning (cookie-attributes.ts). Production reaches the API only through the edge Worker on the app address
 * (packages/rab-edge; main.ts refuses to boot otherwise). SameSite is never the CSRF control: cookie-csrf.util.ts
 * (Origin) still guards every unsafe request.
 *
 * Migration (host mode): login and OAuth completion set `__Host-` cookies and clear any legacy ones the browser sent.
 * Ordinary requests read ONLY the `__Host-` session cookie (JwtAuthGuard) — a legacy session cookie is never a
 * credential in host mode. `/auth/refresh` (Origin-checked) may read a legacy `rab_rt` once, while
 * AUTH_COOKIE_LEGACY_MIGRATION_ENABLED=true and no `__Host-rab_rt` is present: the refresh token is single-use, so the
 * legacy value dies in that rotation, and the rotated one is issued only under `__Host-rab_rt`. The legacy session
 * cookie is promoted to `__Host-crewflow_session` only if it resolves to the SAME session as that refresh family
 * (AuthCookieMigrationService). When both names are present the `__Host-` one wins and the legacy one is ignored and
 * cleared; a duplicated legacy name (a tossed copy) is never migrated.
 *
 * Per-workspace hosts: every cookie here is host-only, so a session issued by `<workspace>.<base>` is scoped to that host
 * alone (the login handoff, login-handoff.controller.ts, issues a fresh one there). The `__Host-` prefix is what makes that
 * safe — another workspace's host is same-site and could otherwise plant a Domain=<base> cookie with the same name.
 */
export const HOST_COOKIE_PREFIX = '__Host-';

export type AuthCookieKind = 'session' | 'refresh' | 'oauthTx' | 'oauthHandoff';

export interface AuthCookieMode {
  isProduction: boolean;
  hostPrefix: boolean;
  /** Host mode only: may `/auth/refresh` still read legacy-named cookies once? */
  legacyMigration: boolean;
  /** AUTH_COOKIE_SAME_SITE: the session, refresh and handoff cookies' SameSite (the OAuth tx cookie is always Lax). */
  sameSite: AuthCookieSameSite;
}

interface EnvLike {
  isProduction: boolean;
  get(key: 'AUTH_COOKIE_HOST_PREFIX_ENABLED' | 'AUTH_COOKIE_LEGACY_MIGRATION_ENABLED' | 'AUTH_COOKIE_SAME_SITE'): unknown;
}

export function authCookieModeFromEnv(env: EnvLike): AuthCookieMode {
  const sameSite = env.get('AUTH_COOKIE_SAME_SITE') ?? DEFAULT_AUTH_COOKIE_SAME_SITE;
  // Boot validation already refused any other value; fail closed if one ever reaches here (no cookie is issued).
  if (!isAuthCookieSameSite(sameSite)) throw new Error('AUTH_COOKIE_SAME_SITE must be lax, strict or none.');
  return {
    isProduction: env.isProduction,
    hostPrefix: env.get('AUTH_COOKIE_HOST_PREFIX_ENABLED') === true,
    legacyMigration: env.get('AUTH_COOKIE_LEGACY_MIGRATION_ENABLED') !== false,
    sameSite,
  };
}

const LEGACY_NAMES: Record<AuthCookieKind, string> = {
  session: WEB_SESSION_COOKIE_NAME,
  refresh: REFRESH_COOKIE_NAME,
  oauthTx: OAUTH_TX_COOKIE_NAME,
  oauthHandoff: OAUTH_HANDOFF_COOKIE_NAME,
};

const DEFAULT_MAX_AGE: Partial<Record<AuthCookieKind, number>> = { oauthTx: OAUTH_TX_TTL_MS, oauthHandoff: OAUTH_HANDOFF_TTL_MS };

export function legacyAuthCookieName(kind: AuthCookieKind): string {
  return LEGACY_NAMES[kind];
}

export function authCookieName(kind: AuthCookieKind, mode: AuthCookieMode): string {
  return mode.hostPrefix ? `${HOST_COOKIE_PREFIX}${LEGACY_NAMES[kind]}` : LEGACY_NAMES[kind];
}

function sameSiteFor(kind: AuthCookieKind, mode: AuthCookieMode): AuthCookieSameSite {
  // The OAuth tx cookie must survive the provider's top-level cross-site redirect back to the callback: Lax, always.
  if (kind === 'oauthTx') return 'lax';
  return mode.sameSite;
}

/** Legacy mode: Secure in production, and ALWAYS with SameSite=None (a browser refuses None without Secure). */
function legacySecure(kind: AuthCookieKind, mode: AuthCookieMode): boolean {
  return mode.isProduction || sameSiteFor(kind, mode) === 'none';
}

function legacyAttributes(kind: AuthCookieKind, mode: AuthCookieMode): AuthCookieAttributes {
  return { secure: legacySecure(kind, mode), sameSite: sameSiteFor(kind, mode) };
}

function legacySetOptions(kind: AuthCookieKind, mode: AuthCookieMode, maxAgeMs: number): CookieOptions {
  const attributes = legacyAttributes(kind, mode);
  switch (kind) {
    case 'session':
      return buildWebSessionCookieOptions(attributes, maxAgeMs);
    case 'refresh':
      return buildRefreshCookieOptions(attributes, maxAgeMs);
    case 'oauthTx':
      return buildOAuthTxCookieOptions(attributes.secure, maxAgeMs);
    case 'oauthHandoff':
      return buildOAuthHandoffCookieOptions(attributes, maxAgeMs);
  }
}

/** Clear options for the LEGACY-named cookie of `kind` (whatever mode this is: host mode clears legacy copies with it). */
export function legacyAuthCookieClearOptions(kind: AuthCookieKind, mode: AuthCookieMode): CookieOptions {
  const attributes = legacyAttributes(kind, mode);
  switch (kind) {
    case 'session':
      return clearWebSessionCookieOptions(attributes);
    case 'refresh':
      return clearRefreshCookieOptions(attributes);
    case 'oauthTx':
      return clearOAuthTxCookieOptions(attributes.secure);
    case 'oauthHandoff':
      return clearOAuthHandoffCookieOptions(attributes);
  }
}

/** Set-Cookie options for `kind` in this mode. Host mode: HttpOnly, Secure, Path=/, no Domain (the `__Host-` contract). */
export function authCookieSetOptions(kind: AuthCookieKind, mode: AuthCookieMode, maxAgeMs?: number): CookieOptions {
  const maxAge = maxAgeMs ?? DEFAULT_MAX_AGE[kind];
  if (maxAge === undefined) throw new Error(`authCookieSetOptions: ${kind} needs an explicit maxAge.`);
  if (!mode.hostPrefix) return legacySetOptions(kind, mode, maxAge);
  return { httpOnly: true, secure: true, sameSite: sameSiteFor(kind, mode), path: '/', maxAge };
}

export function authCookieClearOptions(kind: AuthCookieKind, mode: AuthCookieMode): CookieOptions {
  if (!mode.hostPrefix) return legacyAuthCookieClearOptions(kind, mode);
  return { httpOnly: true, secure: true, sameSite: sameSiteFor(kind, mode), path: '/' };
}

type RequestWithCookies = Request & { cookies?: Record<string, string | undefined> };

/** Number of `name=` pairs in a raw Cookie header (duplicates included, which the cookie parser hides). */
export function countCookieOccurrences(header: string | undefined, name: string): number {
  if (!header) return 0;
  return header.split(';').filter((part) => part.trim().split('=')[0] === name).length;
}

/** The value of this mode's cookie for `kind` (host mode never falls back to the legacy name). */
export function readAuthCookie(request: RequestWithCookies, kind: AuthCookieKind, mode: AuthCookieMode): string | undefined {
  const value = request.cookies?.[authCookieName(kind, mode)];
  return typeof value === 'string' ? value : undefined;
}

/** Host mode: was a legacy-named copy of `kind` sent? (Always false in legacy mode, where the legacy name IS the name.) */
export function hasLegacyAuthCookie(request: RequestWithCookies, kind: AuthCookieKind, mode: AuthCookieMode): boolean {
  return mode.hostPrefix && countCookieOccurrences(request.headers.cookie, LEGACY_NAMES[kind]) > 0;
}

/** Host mode: expire a legacy-named copy of `kind` if the browser sent one. No-op in legacy mode (no extra headers). */
export function clearLegacyAuthCookieIfPresent(request: RequestWithCookies, response: Response, kind: AuthCookieKind, mode: AuthCookieMode): void {
  if (hasLegacyAuthCookie(request, kind, mode)) response.clearCookie(LEGACY_NAMES[kind], legacyAuthCookieClearOptions(kind, mode));
}

/**
 * Every web-session credential this browser presented (for supersede-on-login). Legacy mode: the one cookie, as today.
 * Host mode: the `__Host-` value and, if different, a legacy one — revoking is never "accepting", so an old legacy
 * session the browser still holds is ended too rather than left alive.
 */
export function presentedWebSessionTokens(request: RequestWithCookies, mode: AuthCookieMode): string[] {
  const values = [readAuthCookie(request, 'session', mode)];
  if (mode.hostPrefix) values.push(request.cookies?.[LEGACY_NAMES.session]);
  return [...new Set(values.filter((v): v is string => typeof v === 'string'))];
}

/**
 * WB3/H24 + owner H113 (b): what a sign-out answer tells the browser to drop for this origin: its HTTP cache and its
 * storage (localStorage, sessionStorage, IndexedDB with the saved query cache, service workers), so the wipe never rests on
 * the page's own JavaScript alone. Never `"cookies"` or `"*"`: those reach the whole registrable domain and would sign the
 * browser out of every other workspace host; the auth cookies are cleared by name instead.
 */
export const SIGN_OUT_CLEAR_SITE_DATA = '"cache", "storage"';

/**
 * Signs this browser out on its side: removes its copy of every auth cookie (both names in host mode) and sends
 * `Clear-Site-Data: SIGN_OUT_CLEAR_SITE_DATA`. Used by POST /auth/logout, POST /auth/mfa/disable and the login hand-over
 * refusal (H142 b2). Never logout on its own: the caller has already revoked the rows the cookies point to (H67 2a:
 * two-factor turned off while required). Never called for a plain 401 or an expired token.
 */
export function clearAuthCookies(
  response: { clearCookie(name: string, options?: CookieOptions): unknown; setHeader(name: string, value: string): unknown },
  mode: AuthCookieMode,
): void {
  response.clearCookie(authCookieName('refresh', mode), authCookieClearOptions('refresh', mode));
  response.clearCookie(authCookieName('session', mode), authCookieClearOptions('session', mode));
  if (mode.hostPrefix) {
    response.clearCookie(legacyAuthCookieName('refresh'), legacyAuthCookieClearOptions('refresh', mode));
    response.clearCookie(legacyAuthCookieName('session'), legacyAuthCookieClearOptions('session', mode));
  }
  response.setHeader('Clear-Site-Data', SIGN_OUT_CLEAR_SITE_DATA);
}
