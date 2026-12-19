import { authCookieModeFromEnv, authCookieSetOptions } from './auth-cookie-policy';
import { authCookieSameSiteStartupWarning } from './cookie-attributes';

/**
 * BUG-001 regression: the browser session cookies must not depend on a cross-site API. With the web app and the API on
 * one address, the default production policy is SameSite=Lax (Secure), like Twenty's AUTH_COOKIE_SAME_SITE default.
 * On main @ 9312a9db8 production hard-coded SameSite=None, which Safari ITP, Firefox TCP, Brave and Chrome with
 * third-party cookies off block or partition: sign-in succeeds, the next request is "not signed in".
 */
describe('BUG-001: production auth cookies are first-party by default', () => {
  const productionDefaults = { isProduction: true, get: () => undefined };

  it.each(['session', 'refresh', 'oauthHandoff'] as const)('%s: SameSite=Lax and Secure in production with no AUTH_COOKIE_SAME_SITE set', (kind) => {
    const options = authCookieSetOptions(kind, authCookieModeFromEnv(productionDefaults), 60_000);
    expect(options.sameSite).toBe('lax');
    expect(options.secure).toBe(true);
  });
});

describe('BUG-001: AUTH_COOKIE_SAME_SITE=none startup warning', () => {
  it('warns (names only) for none, and is silent for lax and strict', () => {
    expect(authCookieSameSiteStartupWarning('none')).toMatch(/AUTH_COOKIE_SAME_SITE=none/);
    expect(authCookieSameSiteStartupWarning('lax')).toBeNull();
    expect(authCookieSameSiteStartupWarning('strict')).toBeNull();
  });
});
