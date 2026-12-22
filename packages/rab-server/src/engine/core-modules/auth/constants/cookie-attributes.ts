/**
 * BUG-001: the SameSite values AUTH_COOKIE_SAME_SITE accepts (Twenty's AUTH_COOKIE_SAME_SITE, re-implemented). `lax` is the
 * default: the web app and the API share one public address, so every auth cookie is first-party.
 *   - `strict`: never sent on any cross-site request, including a top-level link from another site (the SPA's own fetches
 *     are same-site, so it still works; the OAuth transaction cookie stays Lax regardless, see oauth-cookies.constants.ts).
 *   - `none`: opt-in only. It always forces Secure (browsers refuse SameSite=None without it) and logs a startup warning:
 *     a web app on another site than the API would still be signed out by third-party-cookie blocking (Safari ITP,
 *     Firefox Total Cookie Protection, Brave, Chrome with third-party cookies off).
 */
export const AUTH_COOKIE_SAME_SITE_VALUES = ['lax', 'strict', 'none'] as const;
export type AuthCookieSameSite = (typeof AUTH_COOKIE_SAME_SITE_VALUES)[number];
export const DEFAULT_AUTH_COOKIE_SAME_SITE: AuthCookieSameSite = 'lax';

/** The Secure / SameSite pair one auth cookie is issued (and cleared) with. */
export interface AuthCookieAttributes {
  secure: boolean;
  sameSite: AuthCookieSameSite;
}

export function isAuthCookieSameSite(value: unknown): value is AuthCookieSameSite {
  return typeof value === 'string' && (AUTH_COOKIE_SAME_SITE_VALUES as readonly string[]).includes(value);
}

/** One startup line when the opt-in `none` is configured (null otherwise). Names only, never a value. */
export function authCookieSameSiteStartupWarning(sameSite: AuthCookieSameSite): string | null {
  if (sameSite !== 'none') return null;
  return '[auth-cookies] WARNING: AUTH_COOKIE_SAME_SITE=none: the browser session cookies are cross-site (forced Secure). Safari, Firefox, Brave and Chrome with third-party cookies blocked will sign users straight back out. Serve the web app and the API from one address and remove AUTH_COOKIE_SAME_SITE (default lax).';
}
