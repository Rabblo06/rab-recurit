import { UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';

import { WEB_SESSION_TOKEN_PREFIX } from '../constants/web-session-cookie.constants';
import { LoginHandoffController } from './login-handoff.controller';
import { LoginHandoffRefusedSignedOutException, LoginHandoffService } from './login-handoff.service';

/**
 * H142 (b2) on the hand-over exchange, without a database (#571 review L-1, L-2): the duplicate session cookie refusal
 * (CF-14) comes before consume; a lookup that fails is fail closed (nothing issued, no presented session ended; the consumed
 * source session finishes ending, item 16); a session that is not
 * live never blocks; in `__Host-` mode the legacy-named cookie is checked as well; and the different-user refusal ends
 * every presented session and clears the auth cookies (owner H142 (b2), 2026-12-31). The real functions are covered by
 * login-handoff-wave4 and bug-002-login-handoff-silent (integration).
 */
const sessionToken = () => `${WEB_SESSION_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const HANDOFF_TOKEN = `lho_${randomBytes(32).toString('base64url')}`;
const USER_A = '00000000-0000-4000-8000-00000000000a';
const USER_B = '00000000-0000-4000-8000-00000000000b';
const ORG = '00000000-0000-4000-8000-0000000000aa';
const WORKSPACE = '00000000-0000-4000-8000-0000000000ff';
const HOST = { kind: 'workspace', source: 'host', label: 'acme', workspaceId: WORKSPACE, organisationId: ORG, canonicalLabel: 'acme', canonicalOrigin: 'https://acme.rab.test', displayName: null } as never;
const CONSUMED = { organisation_id: ORG, user_id: USER_A, workspace_id: WORKSPACE, application_target: 'manager_web', auth_provider: 'password', source_session_id: 'source-session' };
const ISSUED = { refreshToken: 'r', refreshExpiresAt: new Date(Date.now() + 60_000), webSessionToken: sessionToken(), sessionExpiresAt: new Date(Date.now() + 60_000), mustResetPassword: false };
const INVALID = { code: 'LOGIN_HANDOFF_INVALID', message: 'This sign-in link has expired. Please sign in again.' };

function harness(opts: { hostPrefix?: boolean } = {}) {
  /** hash → the session row the lookup returns (absent = no row). */
  const sessions = new Map<string, { sessionId: string; userId: string; organisationId: string; absoluteExpiresAt: Date | null }>();
  const query = jest.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes('core.login_handoff_consume(')) return [CONSUMED];
    if (sql === 'SELECT * FROM core.auth_find_session_by_web_token_hash($1)') {
      const row = sessions.get(params[0] as string);
      return row ? [row] : [];
    }
    throw new Error(`unexpected statement: ${sql}`);
  });
  const assertActiveReadOnly = jest.fn(async () => undefined);
  const issueHandedOffSession = jest.fn(async () => ISSUED);
  const revokeFamily = jest.fn(async () => undefined);
  const revokeSupersededWebSession = jest.fn(async (_token: string) => undefined);
  const env = {
    isProduction: false,
    trustedProxyCidrs: [],
    isTrustedOrigin: (origin: unknown) => origin === 'https://acme.rab.test',
    get: (key: string) => (key === 'AUTH_LOGIN_HANDOFF_ENABLED' ? true : key === 'AUTH_COOKIE_HOST_PREFIX_ENABLED' ? opts.hostPrefix === true : undefined),
  };
  const service = new LoginHandoffService(
    env as never,
    { query } as never,
    { runInTenantContext: async (_ctx: unknown, fn: (manager: unknown) => unknown) => fn({}) } as never,
    { isRoutingEnabled: () => true } as never,
    { issueHandedOffSession, revokeSupersededWebSession } as never,
    { revokeFamily } as never,
    {} as never,
    { assertActiveReadOnly } as never,
  );
  const controller = new LoginHandoffController(service, { revokeSupersededWebSession } as never, env as never);
  const live = (token: string, userId: string, absoluteExpiresAt: Date | null = new Date(Date.now() + 3_600_000)) =>
    sessions.set(sha256(token), { sessionId: `sid-${userId}-${sessions.size}`, userId, organisationId: ORG, absoluteExpiresAt });
  /** The exchange through the controller with this raw Cookie header (parsed the way cookie-parser does: first copy wins). */
  const exchangeWithCookies = (cookieHeader: string) => {
    const cookies: Record<string, string> = {};
    for (const part of cookieHeader.split(';')) {
      const [name, value] = part.trim().split('=');
      if (name && !(name in cookies)) cookies[name] = value ?? '';
    }
    const req = { headers: { origin: 'https://acme.rab.test', cookie: cookieHeader }, cookies, workspaceHost: HOST, socket: { remoteAddress: '127.0.0.1' } };
    const res = { cookie: jest.fn(), clearCookie: jest.fn() };
    return { res, done: controller.exchange({ token: HANDOFF_TOKEN }, req as never, res as never) };
  };
  const consumeCalls = () => query.mock.calls.filter(([sql]) => sql.includes('core.login_handoff_consume(')).length;
  return { service, live, assertActiveReadOnly, issueHandedOffSession, revokeFamily, revokeSupersededWebSession, exchangeWithCookies, consumeCalls, query };
}

const refusedUniformly = async (done: Promise<unknown>) => {
  const error = await done.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(UnauthorizedException);
  expect((error as UnauthorizedException).getStatus()).toBe(401);
  expect((error as UnauthorizedException).getResponse()).toEqual(INVALID);
  return error;
};
/** The names `clearCookie` was called with (what POST /auth/logout clears: both auth cookies, both names in `__Host-` mode). */
const clearedNames = (res: { clearCookie: jest.Mock }) => res.clearCookie.mock.calls.map(([name]) => name as string).sort();

describe('LoginHandoffService.exchange — H142 (b2), #571 review L-1 / L-2', () => {
  describe('L-1: a duplicated session cookie name (CF-14 cookie tossing) is refused BEFORE consume (the token is not burned)', () => {
    it('legacy mode: crewflow_session twice → uniform 401, no lookup, no consume, nothing issued, no cookie set', async () => {
      const h = harness();
      const victim = sessionToken();
      h.live(victim, USER_B);
      const { res, done } = h.exchangeWithCookies(`crewflow_session=garbage; crewflow_session=${victim}`);
      await refusedUniformly(done);
      expect(h.query).not.toHaveBeenCalled();
      expect(h.issueHandedOffSession).not.toHaveBeenCalled();
      expect(h.revokeSupersededWebSession).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
      expect(res.clearCookie).not.toHaveBeenCalled();
    });

    it('__Host- mode: the __Host- name twice, or the legacy name twice, is refused the same way', async () => {
      for (const header of [`__Host-crewflow_session=${sessionToken()}; __Host-crewflow_session=${sessionToken()}`, `__Host-crewflow_session=${sessionToken()}; crewflow_session=x; crewflow_session=${sessionToken()}`]) {
        const h = harness({ hostPrefix: true });
        const { res, done } = h.exchangeWithCookies(header);
        await refusedUniformly(done);
        expect(h.consumeCalls()).toBe(0);
        expect(h.issueHandedOffSession).not.toHaveBeenCalled();
        expect(h.revokeSupersededWebSession).not.toHaveBeenCalled();
        expect(res.cookie).not.toHaveBeenCalled();
        expect(res.clearCookie).not.toHaveBeenCalled();
      }
    });

    it('one copy of each name in __Host- mode is not a duplicate (the hand-over goes ahead for the same user)', async () => {
      const h = harness({ hostPrefix: true });
      const own = sessionToken();
      const ownLegacy = sessionToken();
      h.live(own, USER_A);
      h.live(ownLegacy, USER_A);
      const { done } = h.exchangeWithCookies(`__Host-crewflow_session=${own}; crewflow_session=${ownLegacy}`);
      await expect(done).resolves.toEqual({ mustResetPassword: false, sessionExpiresAt: ISSUED.sessionExpiresAt.toISOString() });
      expect(h.issueHandedOffSession).toHaveBeenCalledTimes(1);
      // Same user: both presented sessions are superseded (no fixation).
      expect(h.revokeSupersededWebSession.mock.calls.map(([t]) => t).sort()).toEqual([own, ownLegacy].sort());
    });
  });

  describe('H142 (b2): a live session of another user refuses, ends every presented session and clears the cookies', () => {
    it('ABUSE, legacy mode: another user\'s live session → uniform 401 after consume, nothing issued, that session ended, both auth cookies cleared', async () => {
      const h = harness();
      const other = sessionToken();
      h.live(other, USER_B);
      const { res, done } = h.exchangeWithCookies(`crewflow_session=${other}`);
      await refusedUniformly(done);
      expect(h.consumeCalls()).toBe(1); // burned
      expect(h.issueHandedOffSession).not.toHaveBeenCalled();
      // Item 16: consume already ended the token owner's source session in the database; the rest of its revoke path runs too.
      expect(h.revokeFamily.mock.calls).toEqual([[{}, 'source-session', 'login_handoff']]);
      expect(h.revokeSupersededWebSession.mock.calls.map(([t]) => t)).toEqual([other]);
      expect(res.cookie).not.toHaveBeenCalled(); // no cookie for the hand-over's user
      expect(clearedNames(res)).toEqual(['crewflow_session', 'rab_rt']);
    });

    it('ABUSE, __Host- mode: only the LEGACY cookie belongs to a live other user → refused; BOTH presented sessions are ended; all four cookie names cleared', async () => {
      const h = harness({ hostPrefix: true });
      const own = sessionToken();
      const other = sessionToken();
      h.live(own, USER_A);
      h.live(other, USER_B);
      const { res, done } = h.exchangeWithCookies(`__Host-crewflow_session=${own}; crewflow_session=${other}`);
      await refusedUniformly(done);
      expect(h.consumeCalls()).toBe(1); // burned
      expect(h.issueHandedOffSession).not.toHaveBeenCalled();
      expect(h.revokeFamily.mock.calls).toEqual([[{}, 'source-session', 'login_handoff']]);
      expect(h.revokeSupersededWebSession.mock.calls.map(([t]) => t).sort()).toEqual([own, other].sort());
      expect(res.cookie).not.toHaveBeenCalled();
      expect(clearedNames(res)).toEqual(['__Host-crewflow_session', '__Host-rab_rt', 'crewflow_session', 'rab_rt'].sort());
    });

    it('a failing revoke does not turn the refusal into a success: the other presented session is still ended, the cookies are still cleared, nothing is issued', async () => {
      const h = harness({ hostPrefix: true });
      const own = sessionToken();
      const other = sessionToken();
      h.live(own, USER_B);
      h.live(other, USER_B);
      h.revokeSupersededWebSession.mockRejectedValueOnce(new Error('connection terminated'));
      const { res, done } = h.exchangeWithCookies(`__Host-crewflow_session=${own}; crewflow_session=${other}`);
      await refusedUniformly(done);
      expect(h.revokeSupersededWebSession).toHaveBeenCalledTimes(2);
      expect(h.issueHandedOffSession).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledTimes(4);
    });

    it('a revoke that rejects with a non-Error value still ends the rest, refuses uniformly and clears the cookies', async () => {
      const h = harness({ hostPrefix: true });
      const own = sessionToken();
      const other = sessionToken();
      h.live(own, USER_B);
      h.live(other, USER_B);
      h.revokeSupersededWebSession.mockRejectedValueOnce(undefined);
      const { res, done } = h.exchangeWithCookies(`__Host-crewflow_session=${own}; crewflow_session=${other}`);
      await refusedUniformly(done);
      expect(h.revokeSupersededWebSession).toHaveBeenCalledTimes(2);
      expect(h.issueHandedOffSession).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledTimes(4);
    });

    it('the service ends the presented sessions on its own (layer 2: not only through the controller)', async () => {
      const h = harness();
      const other = sessionToken();
      h.live(other, USER_B);
      await refusedUniformly(h.service.exchange(HANDOFF_TOKEN, HOST, { ip: '127.0.0.1', userAgent: undefined }, { tokens: [other], duplicated: false }));
      expect(h.revokeSupersededWebSession.mock.calls.map(([t]) => t)).toEqual([other]);
      expect(h.issueHandedOffSession).not.toHaveBeenCalled();
    });

    it('every other refusal is a plain uniform 401: the cookies are NOT cleared (only this refusal signs the browser out)', async () => {
      const h = harness();
      h.query.mockImplementation(async () => []); // consume finds nothing (unknown, used, expired, wrong host)
      const own = sessionToken();
      const { res, done } = h.exchangeWithCookies(`crewflow_session=${own}`);
      const error = await refusedUniformly(done);
      expect(error).not.toBeInstanceOf(LoginHandoffRefusedSignedOutException);
      expect(h.revokeSupersededWebSession).not.toHaveBeenCalled();
      expect(res.clearCookie).not.toHaveBeenCalled();
    });
  });

  describe('L-2: fail closed — a liveness lookup that throws issues nothing', () => {
    it('the session lookup statement fails → the exchange fails with that error; nothing issued, no supersede; the consumed source session finishes ending (item 16)', async () => {
      const h = harness();
      const presented = sessionToken();
      h.query.mockImplementation(async (sql: string) => {
        if (sql.includes('core.login_handoff_consume(')) return [CONSUMED];
        throw Object.assign(new Error('connection terminated'), { code: '57P01' });
      });
      const { res, done } = h.exchangeWithCookies(`crewflow_session=${presented}`);
      await expect(done).rejects.toThrow('connection terminated');
      expect(h.issueHandedOffSession).not.toHaveBeenCalled();
      expect(h.revokeFamily.mock.calls).toEqual([[{}, 'source-session', 'login_handoff']]);
      expect(h.revokeSupersededWebSession).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
      expect(res.clearCookie).not.toHaveBeenCalled();
    });

    it('the liveness check fails with anything but a 401 → the exchange fails; nothing issued', async () => {
      const h = harness();
      const presented = sessionToken();
      h.live(presented, USER_B);
      h.assertActiveReadOnly.mockRejectedValueOnce(new Error('statement timeout'));
      const { done } = h.exchangeWithCookies(`crewflow_session=${presented}`);
      await expect(done).rejects.toThrow('statement timeout');
      expect(h.issueHandedOffSession).not.toHaveBeenCalled();
      expect(h.revokeFamily.mock.calls).toEqual([[{}, 'source-session', 'login_handoff']]);
    });
  });

  describe('L-2: a session that is not live never blocks (it is superseded, never revived)', () => {
    it('another user\'s session the liveness check refuses (401: revoked, idle-expired, dead family) → the hand-over goes ahead', async () => {
      const h = harness();
      const dead = sessionToken();
      h.live(dead, USER_B);
      h.assertActiveReadOnly.mockRejectedValueOnce(new UnauthorizedException('Please sign in again.'));
      const { done } = h.exchangeWithCookies(`crewflow_session=${dead}`);
      await expect(done).resolves.toMatchObject({ mustResetPassword: false });
      expect(h.issueHandedOffSession).toHaveBeenCalledTimes(1);
      expect(h.revokeSupersededWebSession).toHaveBeenCalledWith(dead);
    });

    it('another user\'s session past its own absolute deadline → not live, never reaches the liveness check, does not block', async () => {
      const h = harness();
      const expired = sessionToken();
      h.live(expired, USER_B, new Date(Date.now() - 60_000));
      const { done } = h.exchangeWithCookies(`crewflow_session=${expired}`);
      await expect(done).resolves.toMatchObject({ mustResetPassword: false });
      expect(h.assertActiveReadOnly).not.toHaveBeenCalled();
      expect(h.issueHandedOffSession).toHaveBeenCalledTimes(1);
    });

    it('a malformed or unknown session value does not block', async () => {
      const h = harness();
      const { done } = h.exchangeWithCookies(`crewflow_session=${sessionToken()}`);
      await expect(done).resolves.toMatchObject({ mustResetPassword: false });
      const h2 = harness();
      const { done: done2 } = h2.exchangeWithCookies('crewflow_session=not-a-session');
      await expect(done2).resolves.toMatchObject({ mustResetPassword: false });
      expect(h2.assertActiveReadOnly).not.toHaveBeenCalled();
    });
  });

  describe('item 16: after a successful consume the source session finishes ending on every exit (revokeFamily, best effort on refusals)', () => {
    it('an accepted hand-over: the new session is issued first, then the source revoke path runs once', async () => {
      const h = harness();
      const order: string[] = [];
      h.issueHandedOffSession.mockImplementationOnce(async () => (order.push('issue'), ISSUED));
      h.revokeFamily.mockImplementationOnce(async () => void order.push('revokeFamily'));
      await expect(h.service.exchange(HANDOFF_TOKEN, HOST, { ip: '127.0.0.1', userAgent: undefined })).resolves.toBe(ISSUED);
      expect(order).toEqual(['issue', 'revokeFamily']);
      expect(h.revokeFamily.mock.calls).toEqual([[{}, 'source-session', 'login_handoff']]);
    });

    it('issueHandedOffSession refuses → that error is thrown unchanged, and the source revoke path still runs', async () => {
      const h = harness();
      const refusal = new UnauthorizedException('Please sign in again.');
      h.issueHandedOffSession.mockRejectedValueOnce(refusal);
      await expect(h.service.exchange(HANDOFF_TOKEN, HOST, { ip: '127.0.0.1', userAgent: undefined })).rejects.toBe(refusal);
      expect(h.revokeFamily.mock.calls).toEqual([[{}, 'source-session', 'login_handoff']]);
    });

    it('the source revoke path failing on a refusal never masks the refusal (the H142 uniform 401 and cookie clear stay)', async () => {
      const h = harness();
      const other = sessionToken();
      h.live(other, USER_B);
      h.revokeFamily.mockRejectedValueOnce(new Error('connection terminated'));
      const { res, done } = h.exchangeWithCookies(`crewflow_session=${other}`);
      const error = await refusedUniformly(done);
      expect(error).toBeInstanceOf(LoginHandoffRefusedSignedOutException);
      expect(h.revokeFamily).toHaveBeenCalledTimes(1);
      expect(clearedNames(res)).toEqual(['crewflow_session', 'rab_rt']);
    });

    it('the source revoke path failing after a crash rethrows the crash, not its own error', async () => {
      const h = harness();
      h.issueHandedOffSession.mockRejectedValueOnce(new Error('issue crashed'));
      h.revokeFamily.mockRejectedValueOnce(undefined);
      await expect(h.service.exchange(HANDOFF_TOKEN, HOST, { ip: '127.0.0.1', userAgent: undefined })).rejects.toThrow('issue crashed');
      expect(h.revokeFamily).toHaveBeenCalledTimes(1);
    });

    it('consume finds nothing → no source revoke path (there is no consumed source)', async () => {
      const h = harness();
      h.query.mockImplementation(async () => []);
      await refusedUniformly(h.service.exchange(HANDOFF_TOKEN, HOST, { ip: '127.0.0.1', userAgent: undefined }));
      expect(h.revokeFamily).not.toHaveBeenCalled();
    });
  });

  it('the service decides even without the controller: a duplicated flag refuses before consume', async () => {
    const h = harness();
    await refusedUniformly(h.service.exchange(HANDOFF_TOKEN, HOST, { ip: '127.0.0.1', userAgent: undefined }, { tokens: [], duplicated: true }));
    expect(h.query).not.toHaveBeenCalled();
  });
});
