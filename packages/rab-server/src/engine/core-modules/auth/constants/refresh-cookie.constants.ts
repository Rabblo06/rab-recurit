import { CookieOptions } from 'express';

import type { AuthCookieAttributes } from './cookie-attributes';

/**
 * Web's long-lived refresh credential moved out of JS-readable storage
 * (localStorage) into this HttpOnly cookie — see rab-workforce-architecture.md
 * §8.1 and the security remediation history. Mobile is unaffected: it
 * continues to receive the refresh token in the JSON body and store it in
 * `flutter_secure_storage` (already OS-secured, no browser XSS surface to
 * defend against) — see `PLATFORM_HEADER` below for how a request opts into
 * that legacy body-based shape.
 *
 * BUG-001: the web app and the API share ONE public address (the web host's own `/rest/v1`), so this is a
 * first-party cookie. Secure / SameSite come from the caller (`auth-cookie-policy.ts`, from
 * `AUTH_COOKIE_SAME_SITE`, default `lax`). It used to be `SameSite=None` in production for a cross-site
 * Vercel/Render topology, which Safari ITP, Firefox Total Cookie Protection, Brave and Chrome with
 * third-party cookies off block or partition: sign-in succeeded and the next request was "not signed in".
 */
export const REFRESH_COOKIE_NAME = 'rab_rt';

/**
 * Every route that legitimately reads this cookie or issues it lives under
 * this prefix — scoping `Path` here means the browser never attaches it to
 * an ordinary API call (`/rest/v1/staff`, etc.), shrinking both the
 * transmission surface and the CSRF-relevant endpoint set to exactly the
 * three routes reasoned about in `AuthController`'s own comments.
 */
export const REFRESH_COOKIE_PATH = '/rest/v1/auth';

/** Mobile sends this to opt into the legacy body-based refresh-token shape; its absence is treated as "this is a browser," matching CLAUDE.md's fail-closed default (never assume a client can hold a long-lived secret safely unless it proves otherwise). */
export const CLIENT_PLATFORM_HEADER = 'x-client-platform';
export const MOBILE_PLATFORM_VALUE = 'mobile';

export function buildRefreshCookieOptions(attributes: AuthCookieAttributes, maxAgeMs: number): CookieOptions {
  return {
    httpOnly: true,
    secure: attributes.secure,
    sameSite: attributes.sameSite,
    path: REFRESH_COOKIE_PATH,
    maxAge: maxAgeMs,
    // No `domain` set — omitting it scopes the cookie to the exact host
    // that issued it, the narrowest possible option. A wildcard like
    // `.rab.example.com` would leak this cookie to every Workspace
    // subdomain — deliberately not done.
  };
}

export function clearRefreshCookieOptions(attributes: AuthCookieAttributes): CookieOptions {
  return {
    httpOnly: true,
    secure: attributes.secure,
    sameSite: attributes.sameSite,
    path: REFRESH_COOKIE_PATH,
  };
}
