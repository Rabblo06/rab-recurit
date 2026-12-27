/**
 * BUG-040: two tabs signing in at once (main run 52080282808, `session-race.spec.ts` "multi-tab race 4").
 *
 * Tab A is still on /login with its own sign-in waiting on the Web Lock when tab B signs in first and broadcasts its
 * identity. Before, A adopted it (A had no identity yet), and when the cookie then moved on to A's own sign-in and B
 * re-resolved and broadcast that, A saw a "different" identity and reloaded while still on /login. These run the real
 * `api.ts` broadcast handler, `withAuthLock` and `resolveIdentityViaCookie` against a fake BroadcastChannel and a
 * recording axios adapter. jsdom has no `navigator.locks`, so `withAuthLock` runs the call directly.
 */
import axios, {
  type AxiosAdapter,
  type InternalAxiosRequestConfig,
} from 'axios';

jest.mock('./api-base-url', () => ({ API_BASE_URL: '/rest/v1' }));

type BroadcastMessage =
  { type: 'identity'; userId: string; sessionId: string } | { type: 'logout' };

class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = [];
  onmessage: ((event: MessageEvent<BroadcastMessage>) => void) | null = null;
  posted: BroadcastMessage[] = [];
  constructor(readonly name: string) {
    FakeBroadcastChannel.instances.push(this);
  }
  postMessage(message: BroadcastMessage): void {
    this.posted.push(message);
  }
  close(): void {}
}
(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel =
  FakeBroadcastChannel;

const reload = jest.fn();
Object.defineProperty(window, 'location', {
  configurable: true,
  value: { ...window.location, pathname: '/login', reload },
});

// Loaded after the fake channel exists: api.ts opens its channel at module load.
const apiModule = require('../api') as typeof import('../api');
const session = require('./auth-session') as typeof import('./auth-session');
const { api, withAuthLock, resolveIdentityViaCookie } = apiModule;

const channel = (): FakeBroadcastChannel => {
  const found = FakeBroadcastChannel.instances.find(
    (c) => c.name === 'rab-auth-refresh-broadcast',
  );
  if (!found) throw new Error('api.ts opened no auth broadcast channel');
  return found;
};
/** Another tab's broadcast, delivered the way the browser does: a task of its own. */
const fromOtherTab = (message: BroadcastMessage): void =>
  channel().onmessage?.({ data: message } as MessageEvent<BroadcastMessage>);

type Reply = { status: number; data: unknown };
let pendingReplies: Map<
  string,
  { resolve: (reply: Reply) => void; promise: Promise<Reply> }
>;
/** A request to `path` waits until the test answers it with `answer(path, …)`. */
function hold(path: string): void {
  let resolve!: (reply: Reply) => void;
  const promise = new Promise<Reply>((r) => (resolve = r));
  pendingReplies.set(path, { resolve, promise });
}
function answer(path: string, reply: Reply): void {
  const entry = pendingReplies.get(path);
  if (!entry) throw new Error(`no held request for ${path}`);
  entry.resolve(reply);
}

const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
  const path = String(config.url).replace(/^.*\/rest\/v1/, '');
  const entry = pendingReplies.get(path);
  const { status, data } = entry
    ? await entry.promise
    : { status: 404, data: {} };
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

const me = (id: string) => ({
  status: 200,
  data: {
    id,
    sessionId: `session-${id}`,
    email: `${id}@example.test`,
    sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  },
});
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  pendingReplies = new Map();
  axios.defaults.adapter = adapter;
  api.defaults.adapter = adapter;
  reload.mockClear();
  session.markUnauthenticated();
});

describe('BUG-040: a broadcast while this tab is signing in', () => {
  it('is not adopted while the sign-in POST is in flight, and does not reload the tab; the tab keeps its own /auth/me result', async () => {
    hold('/auth/login');
    hold('/auth/me');
    const signIn = withAuthLock(
      () =>
        api.post('/auth/login', { email: 'a@example.test', password: 'pw' }),
      { ownSignIn: true },
    );
    await settle();

    // Tab B signed in first and says "identity C".
    fromOtherTab({
      type: 'identity',
      userId: 'user-c',
      sessionId: 'session-user-c',
    });
    expect(session.getUserId()).toBeNull();
    expect(reload).not.toHaveBeenCalled();

    answer('/auth/login', { status: 200, data: { mustResetPassword: false } });
    await signIn;
    const finishing = resolveIdentityViaCookie();
    await settle();

    // Tab B re-resolved to this tab's own sign-in and says so, before this tab's own read-back lands.
    fromOtherTab({
      type: 'identity',
      userId: 'user-a',
      sessionId: 'session-user-a',
    });
    // And a stale one for C arriving late changes nothing either.
    fromOtherTab({
      type: 'identity',
      userId: 'user-c',
      sessionId: 'session-user-c',
    });
    expect(session.getUserId()).toBeNull();
    expect(reload).not.toHaveBeenCalled();

    answer('/auth/me', me('user-a'));
    await expect(finishing).resolves.toBe(true);
    expect(session.getUserId()).toBe('user-a');
    expect(session.getSessionId()).toBe('session-user-a');
    expect(reload).not.toHaveBeenCalled();
    // This tab tells the others who it is now, as before.
    expect(channel().posted).toContainEqual(
      expect.objectContaining({ type: 'identity', userId: 'user-a' }),
    );
  });

  it('once the sign-in has finished, a broadcast for a DIFFERENT identity still reloads the tab (unchanged)', async () => {
    hold('/auth/me');
    const finishing = resolveIdentityViaCookie();
    answer('/auth/me', me('user-a'));
    await finishing;
    expect(session.getUserId()).toBe('user-a');

    fromOtherTab({
      type: 'identity',
      userId: 'user-c',
      sessionId: 'session-user-c',
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(session.getUserId()).toBe('user-a');
  });

  it('with no sign-in in flight, a tab with no identity adopts a broadcast as before', () => {
    fromOtherTab({
      type: 'identity',
      userId: 'user-c',
      sessionId: 'session-user-c',
    });
    expect(session.getUserId()).toBe('user-c');
    expect(reload).not.toHaveBeenCalled();
  });

  it('a failed sign-in ends the hold: the next broadcast is handled as before', async () => {
    hold('/auth/login');
    const signIn = withAuthLock(
      () =>
        api.post('/auth/login', { email: 'a@example.test', password: 'wrong' }),
      { ownSignIn: true },
    );
    await settle();
    answer('/auth/login', {
      status: 401,
      data: { message: 'Invalid email or password.' },
    });
    await expect(signIn).rejects.toBeTruthy();

    fromOtherTab({
      type: 'identity',
      userId: 'user-c',
      sessionId: 'session-user-c',
    });
    expect(session.getUserId()).toBe('user-c');
  });

  it('a lock call that is not a sign-in (logout, devices) holds nothing off', async () => {
    hold('/auth/logout');
    const other = withAuthLock(() => api.post('/auth/logout'));
    await settle();
    fromOtherTab({
      type: 'identity',
      userId: 'user-c',
      sessionId: 'session-user-c',
    });
    expect(session.getUserId()).toBe('user-c');
    answer('/auth/logout', { status: 204, data: null });
    await other;
  });

  it('a sign-in in flight while this tab already has an identity: a different broadcast neither switches nor reloads; the read-back decides', async () => {
    hold('/auth/me');
    const first = resolveIdentityViaCookie();
    answer('/auth/me', me('user-a'));
    await first;

    hold('/auth/me');
    const again = resolveIdentityViaCookie();
    await settle();
    fromOtherTab({
      type: 'identity',
      userId: 'user-c',
      sessionId: 'session-user-c',
    });
    expect(session.getUserId()).toBe('user-a');
    expect(reload).not.toHaveBeenCalled();
    answer('/auth/me', me('user-a'));
    await again;
    expect(session.getUserId()).toBe('user-a');
  });
});
