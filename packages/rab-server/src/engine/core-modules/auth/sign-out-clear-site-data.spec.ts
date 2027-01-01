import { AuthController } from './controllers/auth.controller';

/**
 * Owner H113 (b), 1 Jan 2027 (#527 review Low-1): a sign-out answer tells the browser to drop this site's cache AND its
 * storage (localStorage, sessionStorage, IndexedDB, service workers), so the saved query cache is wiped even when the
 * page's own clear never runs. Abuse case: the wipe resting on client JavaScript alone. Unit level: the REAL
 * AuthController.logout with the service faked. The HTTP answer is pinned in cache-control-headers.integration.spec.ts.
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
