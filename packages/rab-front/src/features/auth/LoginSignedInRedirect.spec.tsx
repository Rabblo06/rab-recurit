import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { api, getLastMeSnapshot } from '../../shared/api';
import type { SessionStatus } from '../../shared/lib/auth-session';
import Login from './Login';

jest.mock('../../shared/api', () => ({
  api: {
    get: jest.fn(),
    post: jest.fn(),
    defaults: { baseURL: 'http://api.test/rest/v1' },
  },
  withAuthLock: jest.fn((run: () => unknown) => run()),
  resolveIdentityViaCookie: jest.fn().mockResolvedValue(true),
  getLastMeSnapshot: jest.fn().mockReturnValue(null),
}));
const mockSession: { status: SessionStatus; listeners: Set<() => void> } = {
  status: 'loading',
  listeners: new Set(),
};
jest.mock('../../shared/lib/SessionProvider', () => {
  const { useSyncExternalStore } = jest.requireActual('react');
  return {
    useSessionStatus: () =>
      useSyncExternalStore(
        (listener: () => void) => {
          mockSession.listeners.add(listener);
          return () => mockSession.listeners.delete(listener);
        },
        () => mockSession.status,
      ),
  };
});
jest.mock('./workspaceHandoff', () => ({
  continueOnWorkspaceHost: jest.fn().mockResolvedValue(false),
}));

/**
 * BUG-040 (b), like Twenty (`usePageChangeEffectNavigateLocation.ts:192-209`): the sign-in page sends a visitor whose
 * page-load session check found a valid session to "/", decided once. It never does so during the page's own sign-in,
 * and a signed-out visitor stays.
 */
const get = api.get as jest.Mock;
const post = api.post as jest.Mock;
const snapshot = getLastMeSnapshot as jest.Mock;
/** What SessionBootstrap's page-load check (or anything later) sets in the real store. */
function setStatus(next: SessionStatus): void {
  act(() => {
    mockSession.status = next;
    mockSession.listeners.forEach((listener) => listener());
  });
}

function renderLogin(at = '/login') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[at]}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/" element={<p>Home page</p>} />
          <Route path="/set-password" element={<p>Set password page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockSession.status = 'loading';
  snapshot.mockReset().mockReturnValue(null);
  get.mockReset().mockResolvedValue({
    data: {
      authProviders: { password: true, google: false, microsoft: false },
    },
  });
  post.mockReset();
});

describe('Login: a visitor who is already signed in', () => {
  it('goes to "/" once the page-load session check finds a valid session', async () => {
    renderLogin();
    expect(
      await screen.findByRole('button', { name: 'Continue with email' }),
    ).toBeInTheDocument();
    setStatus('authenticated');
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('ignores ?returnTo= (never an open redirect): //evil.example still lands on "/"', async () => {
    mockSession.status = 'authenticated';
    renderLogin('/login?returnTo=%2F%2Fevil.example');
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('goes to "/" at once when the session is already valid on arrival', async () => {
    mockSession.status = 'authenticated';
    renderLogin();
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('goes to "/set-password" when that session must set a new password first', async () => {
    mockSession.status = 'authenticated';
    snapshot.mockReturnValue({ mustResetPassword: true });
    renderLogin();
    expect(await screen.findByText('Set password page')).toBeInTheDocument();
  });

  it('stays on the sign-in page when the check finds no session, and a later sign-in elsewhere does not move it', async () => {
    mockSession.status = 'unauthenticated';
    renderLogin();
    expect(
      await screen.findByRole('button', { name: 'Continue with email' }),
    ).toBeInTheDocument();
    // A status change after the one decision (another tab's broadcast, say) is not a second decision.
    setStatus('authenticated');
    expect(screen.queryByText('Home page')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Continue with email' }),
    ).toBeInTheDocument();
  });

  it('stays while the API could not be reached (unavailable is not signed in)', async () => {
    mockSession.status = 'unavailable';
    renderLogin();
    expect(
      await screen.findByRole('button', { name: 'Continue with email' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Home page')).not.toBeInTheDocument();
  });

  it("never redirects during the page's own sign-in: the sign-in decides where to go", async () => {
    let finishPost!: (value: unknown) => void;
    post.mockReturnValueOnce(new Promise((resolve) => (finishPost = resolve)));
    snapshot.mockReturnValue({ mustResetPassword: true });
    renderLogin();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Continue with email' }),
    );
    fireEvent.change(await screen.findByLabelText('Work email'), {
      target: { value: 'ada@example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.change(await screen.findByLabelText('Password'), {
      target: { value: 'pw' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    // The page load's check settles while this page's own sign-in is in flight.
    setStatus('authenticated');
    expect(screen.queryByText('Home page')).not.toBeInTheDocument();
    await act(async () => finishPost({ data: { mustResetPassword: true } }));
    // The sign-in's own answer decides: set-password, not "/".
    expect(await screen.findByText('Set password page')).toBeInTheDocument();
  });
});
