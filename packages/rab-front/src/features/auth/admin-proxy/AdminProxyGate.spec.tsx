import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import axios from 'axios';

import { api, broadcastLogout, withAuthLock } from '../../../shared/api';
import { markUnauthenticated } from '../../../shared/lib/auth-session';
import AdminProxyGate from './AdminProxyGate';
import {
  installAdminProxyWatcher,
  notifyIfAdminProxyRequired,
} from './admin-proxy';

/** Contract §7.7: the gate. The network is mocked here only. */
jest.mock('../../../shared/api', () => ({
  api: { post: jest.fn() },
  withAuthLock: jest.fn((run: () => unknown) => run()),
  broadcastLogout: jest.fn(),
  observeIdentityErrors: jest.fn(() => () => undefined),
  isAdminProxyRequired: (
    error: { response?: { status?: number; data?: { code?: unknown } } } | null,
  ) =>
    error?.response?.status === 403 &&
    error.response.data?.code === 'ADMIN_IDENTITY_ASSERTION_REQUIRED',
}));
jest.mock('../../../shared/lib/auth-session', () => ({
  markUnauthenticated: jest.fn(),
}));

const post = api.post as jest.Mock;
const proxy403 = {
  response: {
    status: 403,
    data: { code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED' },
  },
};

function mount() {
  const location = { replace: jest.fn() };
  const qc = new QueryClient();
  qc.setQueryData(['me'], { id: 'admin-1' });
  render(
    <QueryClientProvider client={qc}>
      <AdminProxyGate location={location}>
        <div>APP CONTENT</div>
      </AdminProxyGate>
    </QueryClientProvider>,
  );
  return { location, qc };
}

beforeEach(() => {
  post.mockReset();
  (markUnauthenticated as jest.Mock).mockClear();
  (broadcastLogout as jest.Mock).mockClear();
  (withAuthLock as jest.Mock).mockClear();
});

describe('AdminProxyGate', () => {
  it('renders the app until a proxy 403 is seen', () => {
    mount();
    expect(screen.getByText('APP CONTENT')).toBeInTheDocument();
    act(() =>
      notifyIfAdminProxyRequired({
        response: { status: 403, data: { code: 'STEP_UP_REQUIRED' } },
      }),
    );
    act(() =>
      notifyIfAdminProxyRequired({
        response: {
          status: 401,
          data: { code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED' },
        },
      }),
    );
    expect(screen.getByText('APP CONTENT')).toBeInTheDocument();
  });

  it('a proxy 403 replaces the whole app with the one message and Sign out; nothing is retried', () => {
    mount();
    act(() => notifyIfAdminProxyRequired(proxy403));
    expect(screen.queryByText('APP CONTENT')).not.toBeInTheDocument();
    expect(
      screen.getByText('Open the admin console through your access gateway'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/must go through your organisation's access proxy/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Sign out' }),
    ).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('Sign out, logout 204 (after #509 exempts it): local state cleared, then to /login', async () => {
    post.mockResolvedValue({ status: 204 });
    const { location, qc } = mount();
    act(() => notifyIfAdminProxyRequired(proxy403));

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() =>
      expect(location.replace).toHaveBeenCalledWith('/login'),
    );
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/auth/logout');
    expect(withAuthLock).toHaveBeenCalledTimes(1);
    expect(markUnauthenticated).toHaveBeenCalledTimes(1);
    expect(broadcastLogout).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(['me'])).toBeUndefined();
  });

  it('Sign out, logout still refused (before #509): local state cleared, the message stays, no reload, no loop', async () => {
    post.mockRejectedValue(proxy403);
    const { location, qc } = mount();
    act(() => notifyIfAdminProxyRequired(proxy403));

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByRole('status')).toHaveTextContent(
      "We couldn't finish signing you out here.",
    );
    expect(
      screen.getByText('Open the admin console through your access gateway'),
    ).toBeInTheDocument();
    expect(location.replace).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(markUnauthenticated).toHaveBeenCalledTimes(1);
    expect(broadcastLogout).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(['me'])).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
  });

  it('Sign out, logout 401 (another tab already signed out, or the session expired): treated as signed out', async () => {
    post.mockRejectedValue({
      response: { status: 401, data: { message: 'Missing credentials' } },
    });
    const { location } = mount();
    act(() => notifyIfAdminProxyRequired(proxy403));

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() =>
      expect(location.replace).toHaveBeenCalledWith('/login'),
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(markUnauthenticated).toHaveBeenCalledTimes(1);
    expect(broadcastLogout).toHaveBeenCalledTimes(1);
  });

  it('Sign out, logout 401 "Session identity mismatch." (another tab holds a different live session): NOT signed out', async () => {
    post.mockRejectedValue({
      response: {
        status: 401,
        data: { message: 'Session identity mismatch.' },
      },
    });
    const { location } = mount();
    act(() => notifyIfAdminProxyRequired(proxy403));

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByRole('status')).toHaveTextContent(
      "We couldn't finish signing you out here.",
    );
    expect(location.replace).not.toHaveBeenCalled();
    expect(
      screen.getByText('Open the admin console through your access gateway'),
    ).toBeInTheDocument();
  });

  it.each([
    ['a network failure', new Error('Network Error')],
    ['a 5xx', { response: { status: 502, data: {} } }],
  ])(
    'Sign out, %s: local state cleared, the message stays, no reload',
    async (_name, failure) => {
      post.mockRejectedValue(failure);
      const { location } = mount();
      act(() => notifyIfAdminProxyRequired(proxy403));

      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

      expect(await screen.findByRole('status')).toHaveTextContent(
        "We couldn't finish signing you out here.",
      );
      expect(location.replace).not.toHaveBeenCalled();
      expect(markUnauthenticated).toHaveBeenCalledTimes(1);
    },
  );

  it('the watcher reports a proxy 403 from a real client and still rejects to the caller', async () => {
    const client = axios.create({
      adapter: async (config) => {
        const response = {
          data: { code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED' },
          status: 403,
          statusText: '403',
          headers: {},
          config,
        };
        throw Object.assign(
          new axios.AxiosError(
            'HTTP 403',
            undefined,
            config,
            undefined,
            response,
          ),
          { response },
        );
      },
    });
    installAdminProxyWatcher(client);
    mount();

    await act(async () => {
      await expect(client.get('/admin/organisations')).rejects.toMatchObject({
        response: { status: 403 },
      });
    });

    expect(
      screen.getByText('Open the admin console through your access gateway'),
    ).toBeInTheDocument();
  });
});
