import { Request, Response } from 'express';

import {
  authCookieClearOptions,
  authCookieModeFromEnv,
  authCookieName,
  authCookieSetOptions,
  clearLegacyAuthCookieIfPresent,
  hasLegacyAuthCookie,
  presentedWebSessionTokens,
  readAuthCookie,
} from './auth-cookie-policy';
import { buildOAuthHandoffCookieOptions, buildOAuthTxCookieOptions, clearOAuthHandoffCookieOptions, clearOAuthTxCookieOptions } from './oauth-cookies.constants';
import { buildRefreshCookieOptions, clearRefreshCookieOptions } from './refresh-cookie.constants';
import { buildWebSessionCookieOptions, clearWebSessionCookieOptions } from './web-session-cookie.constants';

import { AUTH_COOKIE_SAME_SITE_VALUES, AuthCookieSameSite } from './cookie-attributes';

const legacy = (isProduction: boolean, sameSite: AuthCookieSameSite = 'lax') => ({ isProduction, hostPrefix: false, legacyMigration: true, sameSite });
const host = (isProduction: boolean, sameSite: AuthCookieSameSite = 'lax') => ({ isProduction, hostPrefix: true, legacyMigration: true, sameSite });
const KINDS = ['session', 'refresh', 'oauthTx', 'oauthHandoff'] as const;

function req(cookieHeader: string): Request {
  const cookies: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name && !(name in cookies)) cookies[name] = rest.join('=');
  }
  return { headers: { cookie: cookieHeader }, cookies } as unknown as Request;
}

function res(): Response & { cleared: Array<[string, unknown]> } {
  const cleared: Array<[string, unknown]> = [];
  return { cleared, clearCookie: (name: string, opts: unknown) => cleared.push([name, opts]) } as unknown as Response & { cleared: Array<[string, unknown]> };
}

describe('auth-cookie-policy (wave 2 lane A2)', () => {
  describe('flag OFF: the legacy names and paths', () => {
    it.each([true, false])('names and options match the legacy builders exactly (production=%s)', (isProduction) => {
      const mode = legacy(isProduction);
      const attributes = { secure: isProduction, sameSite: 'lax' as const };
      expect(authCookieName('session', mode)).toBe('crewflow_session');
      expect(authCookieName('refresh', mode)).toBe('rab_rt');
      expect(authCookieName('oauthTx', mode)).toBe('crewflow_oauth_tx');
      expect(authCookieName('oauthHandoff', mode)).toBe('crewflow_oauth_handoff');
      expect(authCookieSetOptions('session', mode, 1000)).toEqual(buildWebSessionCookieOptions(attributes, 1000));
      expect(authCookieSetOptions('refresh', mode, 1000)).toEqual(buildRefreshCookieOptions(attributes, 1000));
      expect(authCookieSetOptions('oauthTx', mode)).toEqual(buildOAuthTxCookieOptions(isProduction));
      expect(authCookieSetOptions('oauthHandoff', mode)).toEqual(buildOAuthHandoffCookieOptions(attributes));
      expect(authCookieClearOptions('session', mode)).toEqual(clearWebSessionCookieOptions(attributes));
      expect(authCookieClearOptions('refresh', mode)).toEqual(clearRefreshCookieOptions(attributes));
      expect(authCookieClearOptions('oauthTx', mode)).toEqual(clearOAuthTxCookieOptions(isProduction));
      expect(authCookieClearOptions('oauthHandoff', mode)).toEqual(clearOAuthHandoffCookieOptions(attributes));
    });

    it('keeps the legacy paths (the session under /rest/v1, the refresh and OAuth cookies under /rest/v1/auth)', () => {
      expect(authCookieSetOptions('session', legacy(true), 1).path).toBe('/rest/v1');
      expect(authCookieSetOptions('refresh', legacy(true), 1).path).toBe('/rest/v1/auth');
      expect(authCookieSetOptions('oauthTx', legacy(true), 1).path).toBe('/rest/v1/auth');
      expect(authCookieSetOptions('oauthHandoff', legacy(true), 1).path).toBe('/rest/v1/auth/oauth');
    });

    it('never reports or clears a "legacy" cookie (no extra Set-Cookie headers)', () => {
      const r = req('crewflow_session=a; rab_rt=b');
      const out = res();
      expect(hasLegacyAuthCookie(r, 'session', legacy(true))).toBe(false);
      clearLegacyAuthCookieIfPresent(r, out, 'session', legacy(true));
      expect(out.cleared).toEqual([]);
      expect(presentedWebSessionTokens(r, legacy(true))).toEqual(['a']);
    });

    it('defaults from the environment: off, migration on, SameSite lax', () => {
      expect(authCookieModeFromEnv({ isProduction: true, get: () => undefined })).toEqual({ isProduction: true, hostPrefix: false, legacyMigration: true, sameSite: 'lax' });
      expect(
        authCookieModeFromEnv({ isProduction: false, get: (k) => (k === 'AUTH_COOKIE_HOST_PREFIX_ENABLED' ? true : k === 'AUTH_COOKIE_SAME_SITE' ? 'strict' : false) }),
      ).toEqual({ isProduction: false, hostPrefix: true, legacyMigration: false, sameSite: 'strict' });
    });
  });

  describe('flag ON: the __Host- contract', () => {
    it.each(['session', 'refresh', 'oauthTx', 'oauthHandoff'] as const)('%s: __Host- name, HttpOnly, Secure, Path=/, no Domain (even outside production)', (kind) => {
      for (const isProduction of [true, false]) {
        const opts = authCookieSetOptions(kind, host(isProduction), 60_000);
        expect(authCookieName(kind, host(isProduction)).startsWith('__Host-')).toBe(true);
        expect(opts).toMatchObject({ httpOnly: true, secure: true, path: '/', maxAge: 60_000 });
        expect(opts.domain).toBeUndefined();
        const clear = authCookieClearOptions(kind, host(isProduction));
        expect(clear).toMatchObject({ httpOnly: true, secure: true, path: '/' });
        expect(clear.domain).toBeUndefined();
      }
    });

    it('SameSite follows AUTH_COOKIE_SAME_SITE (default Lax, production too); the OAuth tx cookie stays Lax', () => {
      expect(authCookieSetOptions('session', host(true), 1).sameSite).toBe('lax');
      expect(authCookieSetOptions('refresh', host(true), 1).sameSite).toBe('lax');
      expect(authCookieSetOptions('oauthHandoff', host(true), 1).sameSite).toBe('lax');
      expect(authCookieSetOptions('oauthTx', host(true), 1).sameSite).toBe('lax');
      expect(authCookieSetOptions('session', host(false), 1).sameSite).toBe('lax');
      expect(authCookieSetOptions('session', host(true, 'strict'), 1).sameSite).toBe('strict');
      expect(authCookieSetOptions('oauthTx', host(true, 'strict'), 1).sameSite).toBe('lax');
      expect(authCookieSetOptions('refresh', host(true, 'none'), 1).sameSite).toBe('none');
      expect(authCookieSetOptions('oauthTx', host(true, 'none'), 1).sameSite).toBe('lax');
    });

    it('reads ONLY the __Host- name — a legacy cookie is never read as the current credential', () => {
      expect(readAuthCookie(req('crewflow_session=legacy-value'), 'session', host(true))).toBeUndefined();
      expect(readAuthCookie(req('__Host-crewflow_session=new; crewflow_session=old'), 'session', host(true))).toBe('new');
    });

    it('clears a legacy copy only when the browser sent one, with the legacy Path', () => {
      const out = res();
      clearLegacyAuthCookieIfPresent(req('__Host-rab_rt=x'), out, 'refresh', host(true));
      expect(out.cleared).toEqual([]);
      clearLegacyAuthCookieIfPresent(req('rab_rt=y'), out, 'refresh', host(true));
      expect(out.cleared).toEqual([['rab_rt', clearRefreshCookieOptions({ secure: true, sameSite: 'lax' })]]);
    });

    it('supersede-on-login sees both the __Host- and a different legacy session value', () => {
      expect(presentedWebSessionTokens(req('__Host-crewflow_session=a; crewflow_session=b'), host(true))).toEqual(['a', 'b']);
      expect(presentedWebSessionTokens(req('__Host-crewflow_session=a; crewflow_session=a'), host(true))).toEqual(['a']);
      expect(presentedWebSessionTokens(req(''), host(true))).toEqual([]);
    });
  });

  describe('BUG-001: AUTH_COOKIE_SAME_SITE policy', () => {
    const env = (isProduction: boolean, values: Record<string, unknown>) => ({ isProduction, get: (k: string) => values[k] });

    it.each(AUTH_COOKIE_SAME_SITE_VALUES)('%s: session, refresh and handoff use it; the OAuth tx cookie is Lax (both modes, both runtimes)', (sameSite) => {
      for (const isProduction of [true, false]) {
        for (const mode of [legacy(isProduction, sameSite), host(isProduction, sameSite)]) {
          expect(authCookieSetOptions('session', mode, 1).sameSite).toBe(sameSite);
          expect(authCookieSetOptions('refresh', mode, 1).sameSite).toBe(sameSite);
          expect(authCookieSetOptions('oauthHandoff', mode, 1).sameSite).toBe(sameSite);
          expect(authCookieSetOptions('oauthTx', mode, 1).sameSite).toBe('lax');
          // Clearing uses the same attributes, so the browser matches and expires the cookie it holds.
          for (const kind of KINDS) expect(authCookieClearOptions(kind, mode).sameSite).toBe(authCookieSetOptions(kind, mode, 1).sameSite);
        }
      }
    });

    it('SameSite=None is never issued without Secure: every kind, mode, runtime and value, set and clear', () => {
      for (const sameSite of AUTH_COOKIE_SAME_SITE_VALUES) {
        for (const isProduction of [true, false]) {
          for (const mode of [legacy(isProduction, sameSite), host(isProduction, sameSite)]) {
            for (const kind of KINDS) {
              for (const opts of [authCookieSetOptions(kind, mode, 1), authCookieClearOptions(kind, mode)]) {
                if (opts.sameSite === 'none') expect(opts.secure).toBe(true);
              }
            }
          }
        }
      }
      // Development with `none`: Secure is forced even though dev cookies are otherwise not Secure.
      expect(authCookieSetOptions('session', legacy(false, 'none'), 1)).toMatchObject({ sameSite: 'none', secure: true });
      expect(authCookieSetOptions('session', legacy(false, 'lax'), 1)).toMatchObject({ sameSite: 'lax', secure: false });
    });

    it('production is always Secure, whatever SameSite is', () => {
      for (const sameSite of AUTH_COOKIE_SAME_SITE_VALUES) {
        for (const mode of [legacy(true, sameSite), host(true, sameSite)]) {
          for (const kind of KINDS) expect(authCookieSetOptions(kind, mode, 1).secure).toBe(true);
        }
      }
    });

    it('an unknown AUTH_COOKIE_SAME_SITE fails closed (throws; no cookie options are produced)', () => {
      for (const bad of ['Lax ', 'LAX', 'None', 'off', '', 0, true]) {
        expect(() => authCookieModeFromEnv(env(true, { AUTH_COOKIE_SAME_SITE: bad }))).toThrow(/AUTH_COOKIE_SAME_SITE/);
      }
      expect(authCookieModeFromEnv(env(true, { AUTH_COOKIE_SAME_SITE: 'none' })).sameSite).toBe('none');
    });
  });
});
