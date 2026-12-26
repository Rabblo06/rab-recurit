import { CookieOptions } from 'express';

import type { AuthCookieAttributes } from './cookie-attributes';

/**
 * Google/Microsoft sign-in cookies (OAuthBrowserBindingAndHandoff1786717000000). Both are HttpOnly, host-only and
 * short-lived; neither is ever an authentication credential for ordinary API routes.
 *
 * `crewflow_oauth_tx` — set when the flow starts; its SHA-256 must match the OAuth transaction row at the
 * callback, so only the browser that started a sign-in can finish it. `SameSite=Lax`: the callback is a top-level
 * GET navigation from the provider, for which Lax cookies are sent; cross-site subrequests never carry it.
 *
 * `crewflow_oauth_handoff` — set on the callback redirect, carrying the one-time handoff secret (never in the URL).
 * It is presented by the web app's own (same-address) `fetch` to `/rest/v1/auth/oauth/*`, so it uses the same SameSite
 * policy as `crewflow_session` (`AUTH_COOKIE_SAME_SITE`, default `lax`; auth-cookie-policy.ts).
 */
export const OAUTH_TX_COOKIE_NAME = 'crewflow_oauth_tx';
export const OAUTH_TX_COOKIE_PATH = '/rest/v1/auth';
export const OAUTH_TX_TTL_MS = 10 * 60 * 1000;

export const OAUTH_HANDOFF_COOKIE_NAME = 'crewflow_oauth_handoff';
export const OAUTH_HANDOFF_COOKIE_PATH = '/rest/v1/auth/oauth';
/** Twenty's SSO exchange token default (SHORT_TERM_TOKEN_EXPIRES_IN = 5m). */
export const OAUTH_HANDOFF_TTL_MS = 5 * 60 * 1000;

/** 32 random bytes, base64url: exactly 43 characters. */
export function isWellFormedOAuthSecret(value: unknown): value is string {
  return typeof value === 'string' && value.length === 43 && /^[A-Za-z0-9_-]+$/.test(value);
}

/** The transaction cookie is always Lax: the provider's callback is a cross-site top-level GET, and Strict would drop it. */
export function buildOAuthTxCookieOptions(secure: boolean, maxAgeMs = OAUTH_TX_TTL_MS): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'lax', path: OAUTH_TX_COOKIE_PATH, maxAge: maxAgeMs };
}

export function clearOAuthTxCookieOptions(secure: boolean): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'lax', path: OAUTH_TX_COOKIE_PATH };
}

export function buildOAuthHandoffCookieOptions(attributes: AuthCookieAttributes, maxAgeMs = OAUTH_HANDOFF_TTL_MS): CookieOptions {
  return { httpOnly: true, secure: attributes.secure, sameSite: attributes.sameSite, path: OAUTH_HANDOFF_COOKIE_PATH, maxAge: maxAgeMs };
}

export function clearOAuthHandoffCookieOptions(attributes: AuthCookieAttributes): CookieOptions {
  return { httpOnly: true, secure: attributes.secure, sameSite: attributes.sameSite, path: OAUTH_HANDOFF_COOKIE_PATH };
}
