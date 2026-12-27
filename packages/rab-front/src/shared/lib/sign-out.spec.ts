import { QueryClient } from '@tanstack/react-query';

import { api, broadcastLogout } from '../api';
import { getSessionStatus, markAuthenticated } from './auth-session';
import { pageNavigation, signOut } from './sign-out';
import { showPendingSignOutNotice, SIGN_OUT_UNCONFIRMED_KEY, SIGN_OUT_UNCONFIRMED_MESSAGE } from './sign-out-notice';
import { TOAST_EVENT, type ToastDetail } from './toast';

/** Owner WB2: sign-out does a full page reload and clears sessionStorage; the server logout is unchanged. */
jest.mock('../api', () => ({
  api: { post: jest.fn() },
  broadcastLogout: jest.fn(),
  withAuthLock: jest.fn((fn: () => Promise<unknown>) => fn()),
}));
const post = api.post as jest.Mock;

let assign: jest.SpyInstance;
let replace: jest.SpyInstance;
beforeEach(() => {
  post.mockReset().mockResolvedValue({ status: 204 });
  (broadcastLogout as jest.Mock).mockReset();
  assign = jest.spyOn(pageNavigation, 'assign').mockImplementation(() => {});
  replace = jest.spyOn(pageNavigation, 'replace').mockImplementation(() => {});
  window.sessionStorage.clear();
  markAuthenticated('token');
});
afterEach(() => jest.restoreAllMocks());

it('revokes on the server, tells the other tabs, clears this tab (query cache and sessionStorage), then a full page load to /login', async () => {
  window.sessionStorage.setItem('cf-pending-manager-welcome', 'ws-1');
  window.sessionStorage.setItem('cf-reauth-return', JSON.stringify({ intent: 'mfa', at: 1 }));
  const qc = new QueryClient();
  qc.setQueryData(['me'], { id: 'u1' });

  await expect(signOut({ queryClient: qc })).resolves.toEqual({ revoked: true });

  expect(post).toHaveBeenCalledWith('/auth/logout');
  expect(broadcastLogout).toHaveBeenCalledTimes(1);
  expect(getSessionStatus()).toBe('unauthenticated');
  expect(qc.getQueryData(['me'])).toBeUndefined();
  expect(window.sessionStorage.length).toBe(0);
  expect(assign).toHaveBeenCalledWith('/login');
  expect(replace).not.toHaveBeenCalled();
});

it('an automatic sign-out replaces the history entry', async () => {
  await signOut({ replace: true });
  expect(replace).toHaveBeenCalledWith('/login');
  expect(assign).not.toHaveBeenCalled();
});

it('a revoke the server could not confirm still signs out locally; the warning survives the reload and is shown once', async () => {
  post.mockRejectedValue(new Error('network down'));
  window.sessionStorage.setItem('cf-pending-manager-welcome', 'ws-1');

  await expect(signOut({ warnIfUnconfirmed: true })).resolves.toEqual({ revoked: false });

  expect(getSessionStatus()).toBe('unauthenticated');
  expect(assign).toHaveBeenCalledWith('/login');
  // sessionStorage was cleared; only the warning note (no identity, no token) is left for the next page.
  expect(Object.keys({ ...window.sessionStorage })).toEqual([SIGN_OUT_UNCONFIRMED_KEY]);

  const shown: ToastDetail[] = [];
  const listener = (e: Event) => shown.push((e as CustomEvent<ToastDetail>).detail);
  document.addEventListener(TOAST_EVENT, listener);
  showPendingSignOutNotice();
  showPendingSignOutNotice();
  document.removeEventListener(TOAST_EVENT, listener);
  expect(shown.map((t) => [t.variant, t.message])).toEqual([['warning', SIGN_OUT_UNCONFIRMED_MESSAGE]]);
  expect(window.sessionStorage.length).toBe(0);
});

it('a confirmed sign-out leaves no warning', async () => {
  await signOut({ warnIfUnconfirmed: true });
  expect(window.sessionStorage.length).toBe(0);
});
