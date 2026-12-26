import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import axios, { type AxiosAdapter } from 'axios';

import {
  api,
  bootstrapSession,
  getLastIdentityFailure,
  resolveIdentityViaCookie,
  withAuthLock,
} from '../../../shared/api';
import {
  getAccessToken,
  markAuthenticated,
  markUnauthenticated,
} from '../../../shared/lib/auth-session';
import AdminProxyGate from './AdminProxyGate';

/**
 * Security review of #510: the REAL wiring. The real AdminProxyGate with the real shared/api (its module-level watcher
 * and identity observer) and a recording adapter; plus BUG-030, the logout 401 inside the cross-tab auth lock. The
 * network is mocked here only.
 */
jest.mock('../../../shared/lib/api-base-url', () => ({
  API_BASE_URL: '/rest/v1',
}));

const PROXY_403 = {
  status: 403,
  data: {
    code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED',
    message:
      'Platform administration is only available through your organisation’s identity proxy.',
  },
};
const MISSING = {
  status: 401,
  data: { statusCode: 401, message: 'Missing credentials' },
};
const GATE_TEXT = 'Open the admin console through your access gateway';

type Sent = { request: string; whileLockHeld: boolean };
let sent: Sent[] = [];
let reply: (path: string) => { status: number; data: unknown } = () => ({
  status: 200,
  data: {},
});
let lockHeld = false;

const adapter: AxiosAdapter = async (config) => {
  const path = String(config.url).replace(/^.*\/rest\/v1/, '');
  sent.push({
    request: `${String(config.method).toUpperCase()} ${path}`,
    whileLockHeld: lockHeld,
  });
  const { status, data } = reply(path);
  const response = {
    data,
    status,
    statusText: String(status),
    headers: {},
    config,
  };
  if (status >= 400)
    throw Object.assign(
      new axios.AxiosError(
        `HTTP ${status}`,
        undefined,
        config,
        undefined,
        response,
      ),
      { response },
    );
  return response;
};

/** A NON-re-entrant Web Locks stub (as the real API is): a second request for a held lock waits for its release. */
function installLocks(): void {
  const waiting: Array<() => void> = [];
  const request = (_name: string, callback: () => Promise<unknown>) =>
    new Promise((resolve, reject) => {
      const run = () => {
        lockHeld = true;
        Promise.resolve()
          .then(callback)
          .then(resolve, reject)
          .finally(() => {
            lockHeld = false;
            waiting.shift()?.();
          });
      };
      if (lockHeld) waiting.push(run);
      else run();
    });
  Object.defineProperty(navigator, 'locks', {
    value: { request },
    configurable: true,
  });
}

const settlesWithin = <T,>(promise: Promise<T>, ms: number) =>
  Promise.race([
    promise.then(
      () => 'settled',
      () => 'settled',
    ),
    new Promise((r) => setTimeout(() => r('hung'), ms)),
  ]);

function mountGate() {
  const qc = new QueryClient();
  render(
    <QueryClientProvider client={qc}>
      <AdminProxyGate location={{ replace: jest.fn() }}>
        <div>APP CONTENT</div>
      </AdminProxyGate>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  sent = [];
  lockHeld = false;
  api.defaults.adapter = adapter;
  axios.defaults.adapter = adapter;
  markUnauthenticated();
});

afterEach(() => {
  api.defaults.adapter = undefined;
  axios.defaults.adapter = undefined;
  delete (navigator as unknown as { locks?: unknown }).locks;
});

describe('the real gate wiring', () => {
  it('boot through bootstrapSession(): the proxy 403 on /auth/me shows the gate', async () => {
    reply = (path) =>
      path === '/auth/me' ? PROXY_403 : { status: 200, data: {} };
    mountGate();
    expect(screen.getByText('APP CONTENT')).toBeInTheDocument();

    await act(async () => {
      await bootstrapSession();
    });

    expect(screen.getByText(GATE_TEXT)).toBeInTheDocument();
    expect(screen.queryByText('APP CONTENT')).not.toBeInTheDocument();
  });

  it('a direct api.get answered the proxy 403 shows the gate', async () => {
    reply = (path) =>
      path === '/admin/organisations' ? PROXY_403 : { status: 200, data: {} };
    mountGate();

    await act(async () => {
      await api.get('/admin/organisations').catch(() => undefined);
    });

    expect(screen.getByText(GATE_TEXT)).toBeInTheDocument();
  });

  it('resolveIdentityViaCookie() (the sign-in path) yields admin-proxy-required', async () => {
    reply = (path) =>
      path === '/auth/me' ? PROXY_403 : { status: 200, data: {} };
    await expect(resolveIdentityViaCookie()).resolves.toBe(false);
    expect(getLastIdentityFailure()).toBe('admin-proxy-required');
  });
});

describe('BUG-030: a logout 401 inside the auth lock never re-enters the lock', () => {
  it('a cookie tab: the logout settles, nothing refreshes while the lock is held, and the next lock holder runs', async () => {
    installLocks();
    expect(getAccessToken()).toBeNull();
    reply = (path) =>
      path === '/auth/logout' || path === '/auth/me'
        ? MISSING
        : path === '/auth/refresh'
          ? MISSING
          : { status: 200, data: {} };

    const logout = withAuthLock(() => api.post('/auth/logout'));
    await expect(settlesWithin(logout, 1_000)).resolves.toBe('settled');
    await expect(logout).rejects.toMatchObject({ response: { status: 401 } });

    expect(
      sent.filter((s) => s.request === 'POST /auth/refresh' && s.whileLockHeld),
    ).toEqual([]);
    expect(sent.map((s) => s.request)).toEqual(['POST /auth/logout']);
    await expect(
      settlesWithin(
        withAuthLock(async () => 'next'),
        1_000,
      ),
    ).resolves.toBe('settled');
  });

  it('a legacy bearer tab (an access token in memory): the logout 401 settles too, and the next lock holder runs', async () => {
    installLocks();
    markAuthenticated('legacy-access-token');
    expect(getAccessToken()).toBe('legacy-access-token');
    reply = (path) =>
      path === '/auth/logout' || path === '/auth/me' || path === '/auth/refresh'
        ? MISSING
        : { status: 200, data: {} };

    const logout = withAuthLock(() => api.post('/auth/logout'));
    await expect(settlesWithin(logout, 1_000)).resolves.toBe('settled');
    await expect(logout).rejects.toMatchObject({ response: { status: 401 } });

    expect(sent.map((s) => s.request)).toEqual(['POST /auth/logout']);
    await expect(
      settlesWithin(
        withAuthLock(async () => 'next'),
        1_000,
      ),
    ).resolves.toBe('settled');
  });
});
