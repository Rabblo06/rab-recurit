import axios, {
  type AxiosAdapter,
  type InternalAxiosRequestConfig,
} from 'axios';

import {
  api,
  bootstrapSession,
  getLastIdentityFailure,
  isAdminProxyRequired,
  observeIdentityErrors,
} from '../../../shared/api';
import {
  getSessionStatus,
  markAuthenticated,
  markUnauthenticated,
} from '../../../shared/lib/auth-session';
import {
  notifyIfAdminProxyRequired,
  onAdminProxyRequired,
} from './admin-proxy';

/**
 * Contract §7.7 against the REAL `api` client and identity read (shared/api.ts), with a recording adapter: a 403
 * `ADMIN_IDENTITY_ASSERTION_REQUIRED` never triggers a refresh, a replay or a sign-out; 503 `AUTH_UNAVAILABLE` keeps
 * its transient handling. The network is mocked here only.
 */
jest.mock('../../../shared/lib/api-base-url', () => ({
  API_BASE_URL: '/rest/v1',
}));

const PROXY_403 = {
  status: 403,
  data: {
    code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED',
    message:
      'Platform administration is only available through your organisation’s identity proxy. Sign in through it and try again.',
  },
};
const ME = {
  id: 'admin-1',
  email: 'admin@example.test',
  sessionId: 'session-1',
  sessionExpiresAt: '2027-06-01T00:00:00.000Z',
};

let sent: string[] = [];
let reply: (
  path: string,
  config: InternalAxiosRequestConfig,
) => { status: number; data: unknown } = () => ({ status: 200, data: {} });

const adapter: AxiosAdapter = async (config) => {
  const path = String(config.url).replace(/^.*\/rest\/v1/, '');
  sent.push(`${String(config.method).toUpperCase()} ${path}`);
  const { status, data } = reply(path, config);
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

let notices = 0;
observeIdentityErrors(notifyIfAdminProxyRequired);
onAdminProxyRequired(() => {
  notices += 1;
});

beforeEach(() => {
  sent = [];
  notices = 0;
  api.defaults.adapter = adapter;
  axios.defaults.adapter = adapter;
  markUnauthenticated();
});

afterEach(() => {
  api.defaults.adapter = undefined;
  axios.defaults.adapter = undefined;
});

describe('§7.7 the admin identity proxy 403 in shared/api', () => {
  it('isAdminProxyRequired matches only a 403 with that code', () => {
    const error = (status: number, code?: string) =>
      Object.assign(new axios.AxiosError('x'), {
        response: { status, data: code ? { code } : {} },
      });
    expect(
      isAdminProxyRequired(error(403, 'ADMIN_IDENTITY_ASSERTION_REQUIRED')),
    ).toBe(true);
    expect(
      isAdminProxyRequired(error(401, 'ADMIN_IDENTITY_ASSERTION_REQUIRED')),
    ).toBe(false);
    expect(isAdminProxyRequired(error(403, 'STEP_UP_REQUIRED'))).toBe(false);
    expect(isAdminProxyRequired(error(403))).toBe(false);
    expect(
      isAdminProxyRequired(new Error('ADMIN_IDENTITY_ASSERTION_REQUIRED')),
    ).toBe(false);
  });

  it('boot: /auth/me answering the proxy 403 is its own failure, never "rejected", and never refreshes', async () => {
    reply = (path) =>
      path === '/auth/me' ? PROXY_403 : { status: 200, data: {} };

    await expect(bootstrapSession()).resolves.toBe(false);

    expect(getLastIdentityFailure()).toBe('admin-proxy-required');
    expect(sent).toEqual(['GET /auth/me']);
    expect(notices).toBe(1);
  });

  it('boot: 503 AUTH_UNAVAILABLE keeps its transient handling (unavailable, no gate)', async () => {
    reply = (path) =>
      path === '/auth/me'
        ? { status: 503, data: { code: 'AUTH_UNAVAILABLE' } }
        : { status: 200, data: {} };

    await expect(bootstrapSession()).resolves.toBe(false);

    expect(getLastIdentityFailure()).toBe('unavailable');
    expect(sent).toEqual(['GET /auth/me']);
    expect(notices).toBe(0);
  });

  it('boot: any other 403 on /auth/me is still a rejected session (unchanged)', async () => {
    reply = (path) =>
      path === '/auth/me'
        ? { status: 403, data: { message: 'Session identity mismatch.' } }
        : { status: 200, data: {} };

    await expect(bootstrapSession()).resolves.toBe(false);

    expect(getLastIdentityFailure()).toBe('rejected');
    expect(notices).toBe(0);
  });

  it('mid-session: a 401, then /auth/me answering the proxy 403 → the request fails, no refresh, no replay, still signed in', async () => {
    markAuthenticated('token');
    reply = (path) => {
      if (path === '/admin/organisations')
        return { status: 401, data: { message: 'Unauthorized' } };
      if (path === '/auth/me') return PROXY_403;
      return { status: 200, data: {} };
    };

    await expect(api.get('/admin/organisations')).rejects.toMatchObject({
      response: { status: 401 },
    });

    expect(sent).toEqual(['GET /admin/organisations', 'GET /auth/me']);
    expect(getSessionStatus()).toBe('authenticated');
    expect(window.location.pathname).not.toBe('/login');
    expect(getLastIdentityFailure()).toBe('admin-proxy-required');
  });

  it('a request answered the proxy 403 directly fails once: no identity check, no refresh, no retry, still signed in', async () => {
    markAuthenticated('token');
    reply = (path) =>
      path === '/admin/organisations' ? PROXY_403 : { status: 200, data: {} };

    const failure = await api
      .get('/admin/organisations')
      .catch((error: unknown) => error);

    expect(isAdminProxyRequired(failure)).toBe(true);
    expect(sent).toEqual(['GET /admin/organisations']);
    expect(getSessionStatus()).toBe('authenticated');
  });

  it('a later successful identity read clears the failure', async () => {
    reply = (path) =>
      path === '/auth/me' ? PROXY_403 : { status: 200, data: {} };
    await bootstrapSession();
    reply = (path) =>
      path === '/auth/me'
        ? { status: 200, data: ME }
        : { status: 200, data: {} };

    await expect(bootstrapSession()).resolves.toBe(true);
    expect(getLastIdentityFailure()).toBeNull();
  });
});
