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
const fakeLocation = {
  ...window.location,
  pathname: '/login',
  href: '/login',
  reload,
};
Object.defineProperty(window, 'location', {
  configurable: true,
  value: fakeLocation,
});

// Loaded after the fake channel exists: api.ts opens its channel at module load.
const apiModule = require('../api') as typeof import('../api');
const session = require('./auth-session') as typeof import('./auth-session');
const { api, withAuthLock, resolveIdentityViaCookie, OWN_SIGN_IN_HOLD_MAX_MS } =
  apiModule;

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
const identity = (id: string): BroadcastMessage => ({
  type: 'identity',
  userId: id,
  sessionId: `session-${id}`,
});

type Reply = { status: number; data: unknown };
/** Requests per path, answered in order. An unheld request gets 404. */
let queues: Map<string, Array<{ promise: Promise<Reply> }>>;
let sent: string[];
/** The next request to `path` waits until the returned function answers it. */
function hold(path: string): (reply: Reply) => void {
  let resolve!: (reply: Reply) => void;
  const promise = new Promise<Reply>((r) => (resolve = r));
  const queue = queues.get(path) ?? [];
  queue.push({ promise });
  queues.set(path, queue);
  return resolve;
}

const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
  const path = String(config.url).replace(/^.*\/rest\/v1/, '');
  sent.push(path);
  const entry = queues.get(path)?.shift();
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

const me = (id: string): Reply => ({
  status: 200,
  data: {
    id,
    sessionId: `session-${id}`,
    email: `${id}@example.test`,
    sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  },
});
const settle = () => new Promise((r) => setTimeout(r, 0));
const meReads = () => sent.filter((p) => p === '/auth/me').length;

/** This tab signs in as `id` through its own read-back (no hold left afterwards). */
async function signedInAs(id: string): Promise<void> {
  const answer = hold('/auth/me');
  const done = resolveIdentityViaCookie();
  answer(me(id));
  await done;
  await settle();
  expect(session.getUserId()).toBe(id);
}

beforeEach(async () => {
  // Anything a previous case left in flight settles first.
  await settle();
  queues = new Map();
  sent = [];
  axios.defaults.adapter = adapter;
  api.defaults.adapter = adapter;
  reload.mockClear();
  fakeLocation.pathname = '/login';
  fakeLocation.href = '/login';
  session.markUnauthenticated();
});

describe('BUG-040: a broadcast while this tab is signing in', () => {
  it('is not adopted while the sign-in POST is in flight, and does not reload the tab; the tab keeps its own /auth/me result', async () => {
    const answerLogin = hold('/auth/login');
    const answerMe = hold('/auth/me');
    const signIn = withAuthLock(
      () =>
        api.post('/auth/login', { email: 'a@example.test', password: 'pw' }),
      { ownSignIn: true },
    );
    await settle();

    // Tab B signed in first and says "identity C".
    fromOtherTab(identity('user-c'));
    expect(session.getUserId()).toBeNull();
    expect(reload).not.toHaveBeenCalled();

    answerLogin({ status: 200, data: { mustResetPassword: false } });
    await signIn;
    const finishing = resolveIdentityViaCookie();
    await settle();

    // Tab B re-resolved to this tab's own sign-in and says so, before this tab's own read-back lands.
    fromOtherTab(identity('user-a'));
    // And a stale one for C arriving late changes nothing either.
    fromOtherTab(identity('user-c'));
    expect(session.getUserId()).toBeNull();
    expect(reload).not.toHaveBeenCalled();

    // The end-of-hold check re-reads /auth/me once (the dropped C names another session); the cookie is still A's.
    hold('/auth/me')(me('user-a'));
    answerMe(me('user-a'));
    await expect(finishing).resolves.toBe(true);
    await settle();
    expect(session.getUserId()).toBe('user-a');
    expect(session.getSessionId()).toBe('session-user-a');
    expect(reload).not.toHaveBeenCalled();
    expect(meReads()).toBe(2);
    // This tab tells the others who it is now, as before.
    expect(channel().posted).toContainEqual(
      expect.objectContaining({ type: 'identity', userId: 'user-a' }),
    );
  });

  it('once the sign-in has finished, a broadcast for a DIFFERENT identity still reloads the tab (unchanged)', async () => {
    await signedInAs('user-a');
    fromOtherTab(identity('user-c'));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(session.getUserId()).toBe('user-a');
  });

  it('with no sign-in in flight, a tab with no identity adopts a broadcast as before', () => {
    fromOtherTab(identity('user-c'));
    expect(session.getUserId()).toBe('user-c');
    expect(reload).not.toHaveBeenCalled();
  });

  it('a failed sign-in ends the hold: the next broadcast is handled as before', async () => {
    const answerLogin = hold('/auth/login');
    const signIn = withAuthLock(
      () =>
        api.post('/auth/login', { email: 'a@example.test', password: 'wrong' }),
      { ownSignIn: true },
    );
    await settle();
    answerLogin({
      status: 401,
      data: { message: 'Invalid email or password.' },
    });
    await expect(signIn).rejects.toBeTruthy();

    fromOtherTab(identity('user-c'));
    expect(session.getUserId()).toBe('user-c');
  });

  it.each([
    ['a wrong second-factor code', '/auth/mfa/challenge/verify', 400],
    [
      'a refused enrolment confirm',
      '/auth/mfa/challenge/enrolment/confirm',
      400,
    ],
  ])(
    '%s ends the hold too (the MfaChallengeStep sites)',
    async (_label, path, status) => {
      const answerStep = hold(path);
      const step = withAuthLock(
        () => api.post(path, { challengeToken: 't', code: '000000' }),
        {
          ownSignIn: true,
        },
      );
      await settle();
      fromOtherTab(identity('user-c'));
      expect(session.getUserId()).toBeNull();
      // The dropped C is checked once the hold ends: the cookie is C's, so this tab with no identity adopts it.
      hold('/auth/me')(me('user-c'));
      answerStep({ status, data: { code: 'MFA_CODE_INVALID' } });
      await expect(step).rejects.toBeTruthy();
      await settle();
      expect(session.getUserId()).toBe('user-c');
      expect(reload).not.toHaveBeenCalled();

      fromOtherTab(identity('user-c'));
      expect(session.getUserId()).toBe('user-c');
    },
  );

  it.each([401, 503])(
    'a read-back answered %s ends the hold',
    async (status) => {
      const answerMe = hold('/auth/me');
      const finishing = resolveIdentityViaCookie();
      await settle();
      answerMe({ status, data: { message: 'Invalid session.' } });
      await expect(finishing).resolves.toBe(false);

      fromOtherTab(identity('user-c'));
      expect(session.getUserId()).toBe('user-c');
    },
  );

  it('a lock call that is not a sign-in (logout, devices) holds nothing off', async () => {
    const answerLogout = hold('/auth/logout');
    const other = withAuthLock(() => api.post('/auth/logout'));
    await settle();
    fromOtherTab(identity('user-c'));
    expect(session.getUserId()).toBe('user-c');
    answerLogout({ status: 204, data: null });
    await other;
  });

  it('a sign-out in another tab still signs this tab out DURING a hold (never held)', async () => {
    await signedInAs('user-a');
    fakeLocation.pathname = '/dashboard';
    fakeLocation.href = '/dashboard';
    window.sessionStorage.setItem('kept-for-this-tab', '1');
    const answerMe = hold('/auth/me');
    const again = resolveIdentityViaCookie();
    await settle();

    fromOtherTab({ type: 'logout' });
    expect(session.getUserId()).toBeNull();
    expect(session.getSessionStatus()).toBe('unauthenticated');
    expect(window.sessionStorage.getItem('kept-for-this-tab')).toBeNull();
    expect(fakeLocation.href).toBe('/login');

    answerMe({ status: 401, data: { message: 'Invalid session.' } });
    await again;
  });
});

describe('#574 review L1: the end of a hold re-checks what it dropped', () => {
  it('this tab had an identity; a broadcast for Z was dropped; the re-read shows the cookie moved on to Z → one reload', async () => {
    await signedInAs('user-a');
    const answerMe = hold('/auth/me');
    const again = resolveIdentityViaCookie();
    await settle();
    fromOtherTab(identity('user-z'));
    expect(reload).not.toHaveBeenCalled();

    hold('/auth/me')(me('user-z'));
    answerMe(me('user-a'));
    await again;
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("the same, but the re-read still shows this tab's identity → no reload", async () => {
    await signedInAs('user-a');
    const answerMe = hold('/auth/me');
    const again = resolveIdentityViaCookie();
    await settle();
    fromOtherTab(identity('user-z'));

    hold('/auth/me')(me('user-a'));
    answerMe(me('user-a'));
    await again;
    await settle();
    expect(reload).not.toHaveBeenCalled();
    expect(session.getUserId()).toBe('user-a');
  });

  it('a dropped broadcast for the session this tab ends with needs no re-read', async () => {
    const answerMe = hold('/auth/me');
    const finishing = resolveIdentityViaCookie();
    await settle();
    fromOtherTab(identity('user-a'));
    answerMe(me('user-a'));
    await finishing;
    await settle();
    expect(meReads()).toBe(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('a failed re-read changes nothing (the 401 path handles an ended session as before)', async () => {
    await signedInAs('user-a');
    const answerMe = hold('/auth/me');
    const again = resolveIdentityViaCookie();
    await settle();
    fromOtherTab(identity('user-z'));
    hold('/auth/me')({ status: 503, data: {} });
    answerMe(me('user-a'));
    await again;
    await settle();
    expect(reload).not.toHaveBeenCalled();
    expect(session.getUserId()).toBe('user-a');
  });
});

describe('#574 review L1: the hold is bounded', () => {
  afterEach(() => jest.useRealTimers());

  it(`a sign-in that never answers holds broadcasts off for at most ${OWN_SIGN_IN_HOLD_MAX_MS} ms; the request itself is not cut short`, async () => {
    jest.useFakeTimers();
    hold('/auth/login'); // never answered
    let settled = false;
    void withAuthLock(
      () =>
        api.post('/auth/login', { email: 'a@example.test', password: 'pw' }),
      { ownSignIn: true },
    ).finally(() => (settled = true));
    await jest.advanceTimersByTimeAsync(0);

    fromOtherTab(identity('user-c'));
    expect(session.getUserId()).toBeNull();

    // The dropped C is re-checked when the hold ends; the cookie is C's.
    hold('/auth/me')(me('user-c'));
    await jest.advanceTimersByTimeAsync(OWN_SIGN_IN_HOLD_MAX_MS);
    // The re-check is one task later, and its /auth/me answer a few microtasks after that.
    for (let i = 0; i < 5; i += 1) await jest.advanceTimersByTimeAsync(1);
    expect(session.getUserId()).toBe('user-c');
    expect(settled).toBe(false);

    // From now on a broadcast is handled as before: a different identity reloads.
    fromOtherTab(identity('user-z'));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it(`the hold limit is the client's longest request timeout (120 s), not shorter`, () => {
    expect(OWN_SIGN_IN_HOLD_MAX_MS).toBe(120_000);
  });
});
