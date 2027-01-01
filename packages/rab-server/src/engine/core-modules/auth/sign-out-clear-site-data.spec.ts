import { UnauthorizedException } from '@nestjs/common';

import { SIGN_OUT_CLEAR_SITE_DATA, clearAuthCookies } from './constants/auth-cookie-policy';
import { AuthController } from './controllers/auth.controller';
import { MfaController } from './controllers/mfa.controller';
import { LoginHandoffController } from './login-handoff/login-handoff.controller';
import { LoginHandoffRefusedSignedOutException } from './login-handoff/login-handoff.service';

/**
 * Owner H113 (b), 1 Jan 2027 (#527 review Low-1): a sign-out answer tells the browser to drop this site's cache AND its
 * storage (localStorage, sessionStorage, IndexedDB, service workers), so the saved query cache is wiped even when the
 * page's own clear never runs. Abuse case: the wipe resting on client JavaScript alone. One helper (`clearAuthCookies`)
 * sends it on every path that signs the browser out: POST /auth/logout, POST /auth/mfa/disable and the login hand-over
 * refusal (H142 b2, where another user's saved data sits in that host's storage). Never on a plain 401. Unit level: the
 * REAL controllers with their services faked. The HTTP answers are pinned in cache-control-headers.integration.spec.ts.
 */
const CTX = { userId: 'u-1', organisationId: 'o-1', sessionId: 's-1', workspaceId: null, role: 'manager' } as never;

function controllerWith(logout: () => Promise<void>) {
  const controller = Object.create(AuthController.prototype) as AuthController;
  Object.assign(controller, {
    env: { get: () => undefined, isProduction: false },
    authService: { logout: jest.fn(logout) },
    resolvePresentedRefreshToken: () => ({ token: undefined, fromCookie: false, duplicateLegacy: false }),
  });
  return controller;
}

const directives = (value: string): string[] => value.split(',').map((d) => d.trim());
const fakeResponse = () => ({ clearCookie: jest.fn(), setHeader: jest.fn() });
const clearSiteDataSent = (response: ReturnType<typeof fakeResponse>) => response.setHeader.mock.calls.filter(([name]) => name === 'Clear-Site-Data');
const env = { get: () => undefined, isProduction: false, trustedProxyCidrs: [], isTrustedOrigin: () => true };

describe('sign-out Clear-Site-Data (owner H113 b)', () => {
  it('a sign-out sends Clear-Site-Data "cache", "storage", once', async () => {
    const response = { clearCookie: jest.fn(), setHeader: jest.fn() };
    await controllerWith(async () => undefined).logout({} as never, CTX, {} as never, response as never);
    const sent = response.setHeader.mock.calls.filter(([name]) => name === 'Clear-Site-Data');
    expect(sent).toEqual([['Clear-Site-Data', '"cache", "storage"']]);
  });

  it('exactly those two directives: never "cookies" or "*" (they reach the whole registrable domain, every workspace host)', async () => {
    const response = { clearCookie: jest.fn(), setHeader: jest.fn() };
    await controllerWith(async () => undefined).logout({} as never, CTX, {} as never, response as never);
    const [, value] = response.setHeader.mock.calls.find(([name]) => name === 'Clear-Site-Data') as [string, string];
    expect(directives(value)).toEqual(['"cache"', '"storage"']);
  });

  it('a logout that fails before anything is revoked clears no cookie and sends no Clear-Site-Data', async () => {
    const response = { clearCookie: jest.fn(), setHeader: jest.fn() };
    await expect(
      controllerWith(async () => Promise.reject(new Error('Invalid refresh token'))).logout({} as never, CTX, {} as never, response as never),
    ).rejects.toThrow('Invalid refresh token');
    expect(response.clearCookie).not.toHaveBeenCalled();
    expect(response.setHeader).not.toHaveBeenCalled();
  });
});

describe('the shared helper and the other sign-out paths (owner H113 b, #645 review)', () => {
  it('clearAuthCookies clears every auth cookie and sends exactly SIGN_OUT_CLEAR_SITE_DATA', () => {
    const response = fakeResponse();
    clearAuthCookies(response, { isProduction: false, hostPrefix: true, legacyMigration: true, sameSite: 'lax' } as never);
    expect(response.clearCookie).toHaveBeenCalledTimes(4);
    expect(SIGN_OUT_CLEAR_SITE_DATA).toBe('"cache", "storage"');
    expect(clearSiteDataSent(response)).toEqual([['Clear-Site-Data', '"cache", "storage"']]);
  });

  it('POST /auth/mfa/disable (every session ended): cookies cleared and Clear-Site-Data "cache", "storage" sent', async () => {
    const controller = new MfaController({ disable: jest.fn(async () => ({ signedOut: true as const })) } as never, {} as never, env as never);
    const response = fakeResponse();
    await expect(controller.disable(CTX, { currentPassword: 'p', code: '123456' } as never, response as never)).resolves.toEqual({ signedOut: true });
    expect(response.clearCookie).toHaveBeenCalled();
    expect(clearSiteDataSent(response)).toEqual([['Clear-Site-Data', '"cache", "storage"']]);
  });

  it('POST /auth/mfa/disable refused (e.g. required by the organisation): nothing cleared, no header', async () => {
    const controller = new MfaController({ disable: jest.fn(async () => Promise.reject(new Error('MFA_REQUIRED_BY_ORGANISATION'))) } as never, {} as never, env as never);
    const response = fakeResponse();
    await expect(controller.disable(CTX, { currentPassword: 'p', code: '123456' } as never, response as never)).rejects.toThrow('MFA_REQUIRED_BY_ORGANISATION');
    expect(response.clearCookie).not.toHaveBeenCalled();
    expect(response.setHeader).not.toHaveBeenCalled();
  });

  const exchangeRequest = () => ({ headers: { origin: 'https://acme.example.test', cookie: '' }, cookies: {}, socket: { remoteAddress: '127.0.0.1' }, workspaceHost: { kind: 'workspace', canonicalLabel: 'acme' } });

  it('ABUSE: the login hand-over refusal (another user signed in on this host, H142 b2): cookies cleared and Clear-Site-Data sent, so that user\'s saved data leaves this host', async () => {
    const handoffs = { exchange: jest.fn(async () => Promise.reject(new LoginHandoffRefusedSignedOutException())) };
    const controller = new LoginHandoffController(handoffs as never, {} as never, env as never);
    const response = fakeResponse();
    await expect(controller.exchange({ token: 't' } as never, exchangeRequest() as never, response as never)).rejects.toBeInstanceOf(LoginHandoffRefusedSignedOutException);
    expect(response.clearCookie).toHaveBeenCalled();
    expect(clearSiteDataSent(response)).toEqual([['Clear-Site-Data', '"cache", "storage"']]);
  });

  it('a plain 401 (an invalid or expired hand-over token) clears nothing and sends no Clear-Site-Data', async () => {
    const handoffs = { exchange: jest.fn(async () => Promise.reject(new UnauthorizedException('invalid'))) };
    const controller = new LoginHandoffController(handoffs as never, {} as never, env as never);
    const response = fakeResponse();
    await expect(controller.exchange({ token: 't' } as never, exchangeRequest() as never, response as never)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(response.clearCookie).not.toHaveBeenCalled();
    expect(response.setHeader).not.toHaveBeenCalled();
  });
});
