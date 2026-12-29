import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { api, getLastMeSnapshot, resolveIdentityViaCookie, withAuthLock } from '../../shared/api';
import { toast } from '../../shared/lib/toast';
import LoginHandoffLanding, { HANDOFF_EXPIRED_MESSAGE, HANDOFF_UNREACHABLE_MESSAGE } from './LoginHandoffLanding';

jest.mock('../../shared/api', () => ({
  api: { post: jest.fn() },
  resolveIdentityViaCookie: jest.fn(),
  getLastIdentityFailure: jest.fn().mockReturnValue(null),
  getLastMeSnapshot: jest.fn().mockReturnValue(null),
  withAuthLock: jest.fn((run: () => unknown) => run()),
  isTransientAuthFailure: (e: { response?: { status?: number } }) => !e?.response || (e.response.status ?? 0) >= 500,
}));
jest.mock('../../shared/lib/toast', () => ({ toast: { error: jest.fn(), info: jest.fn(), success: jest.fn(), warning: jest.fn(), dismiss: jest.fn() } }));

const post = api.post as jest.Mock;
const resolveIdentity = resolveIdentityViaCookie as jest.Mock;
const meSnapshot = getLastMeSnapshot as jest.Mock;
const toastError = toast.error as jest.Mock;
const toastInfo = toast.info as jest.Mock;
const token = `lho_${'d'.repeat(43)}`;
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response: { status, data: { code: 'LOGIN_HANDOFF_INVALID' } } });

function mount() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/auth/handoff']}>
        <Routes>
          <Route path="/auth/handoff" element={<LoginHandoffLanding />} />
          <Route path="/" element={<p>Dashboard</p>} />
          <Route path="/set-password" element={<p>Set password</p>} />
          <Route path="/login" element={<p>Login page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const calls = (path: string) => post.mock.calls.filter(([p]) => p === path);

beforeEach(() => {
  post.mockReset();
  resolveIdentity.mockReset().mockResolvedValue(true);
  meSnapshot.mockReset().mockReturnValue(null);
  toastError.mockReset();
  toastInfo.mockReset();
});

it('BUG-002: strips the token BEFORE anything is sent and swaps it silently, once: no "Continue as" step, no peek', async () => {
  window.history.replaceState(null, '', `/auth/handoff#t=${token}`);
  let hashAtExchange = 'unset';
  post.mockImplementation(async () => {
    hashAtExchange = window.location.hash;
    return { data: { mustResetPassword: false } };
  });
  mount();
  expect(await screen.findByText('Dashboard')).toBeInTheDocument();
  expect(hashAtExchange).toBe('');
  expect(window.location.hash).toBe('');
  expect(post.mock.calls).toEqual([['/auth/login-handoff/exchange', { token }]]);
  expect(calls('/auth/login-handoff/peek')).toHaveLength(0);
  expect(resolveIdentity).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  expect(toastError).not.toHaveBeenCalled();
  expect(calls('/auth/login-handoff/exchange')).toEqual([['/auth/login-handoff/exchange', { token }]]);
  expect(resolveIdentity).toHaveBeenCalled();
  // BUG-040: the exchange is this tab's own sign-in step.
  expect(withAuthLock).toHaveBeenCalledWith(expect.any(Function), { ownSignIn: true });
});

it('BUG-002 (owner L5): after the swap an identity notice names the signed-in account and stays until dismissed', async () => {
  window.history.replaceState(null, '', `/auth/handoff#t=${token}`);
  post.mockResolvedValue({ data: { mustResetPassword: false } });
  meSnapshot.mockReturnValue({ id: 'u1', email: 'jo@example.test', firstName: 'Jo', lastName: 'Doe', organisationId: 'o1' });
  mount();
  expect(await screen.findByText('Dashboard')).toBeInTheDocument();
  expect(toastInfo).toHaveBeenCalledWith('Signed in as jo@example.test. If this isn’t your account, log out from the account menu.', { persistent: true });
});

it('a forced password reset still lands on /set-password', async () => {
  window.history.replaceState(null, '', `/auth/handoff#t=${token}`);
  post.mockResolvedValue({ data: { mustResetPassword: true } });
  mount();
  expect(await screen.findByText('Set password')).toBeInTheDocument();
});

it('ABUSE: a used, expired or foreign token (401) → a toast, then the sign-in page; never retried, no identity resolved', async () => {
  window.history.replaceState(null, '', `/auth/handoff#t=${token}`);
  post.mockRejectedValue(httpError(401));
  mount();
  expect(await screen.findByText('Login page')).toBeInTheDocument();
  expect(toastError).toHaveBeenCalledWith(HANDOFF_EXPIRED_MESSAGE);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(resolveIdentity).not.toHaveBeenCalled();
  expect(toastInfo).not.toHaveBeenCalled();
});

it('a network failure reads as "couldn’t reach", not "expired", and is not retried', async () => {
  window.history.replaceState(null, '', `/auth/handoff#t=${token}`);
  post.mockRejectedValue(Object.assign(new Error('Network Error'), { isAxiosError: true }));
  mount();
  expect(await screen.findByText('Login page')).toBeInTheDocument();
  expect(toastError).toHaveBeenCalledWith(HANDOFF_UNREACHABLE_MESSAGE);
  expect(post).toHaveBeenCalledTimes(1);
});

it('the session cookie does not resolve after the swap → a toast and the sign-in page', async () => {
  window.history.replaceState(null, '', `/auth/handoff#t=${token}`);
  post.mockResolvedValue({ data: { mustResetPassword: false } });
  resolveIdentity.mockResolvedValue(false);
  mount();
  expect(await screen.findByText('Login page')).toBeInTheDocument();
  expect(toastError).toHaveBeenCalledWith(HANDOFF_EXPIRED_MESSAGE);
});

it('no (or a malformed) token: nothing is sent, a toast, then the sign-in page', async () => {
  window.history.replaceState(null, '', '/auth/handoff#t=<script>');
  mount();
  expect(await screen.findByText('Login page')).toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('');
  expect(toastError).toHaveBeenCalledWith(HANDOFF_EXPIRED_MESSAGE);
});
