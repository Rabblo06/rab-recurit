import { runWithRequestContext, type RequestContextValue } from '../../observability/request-context';
import { resetCacheDeleteBreakerForTests } from '../session-snapshot-cache/cache-delete-breaker';
import { awaitAllPendingCacheDeletes, trackPendingCacheDelete } from '../session-snapshot-cache/pending-cache-deletes';
import { AuthController } from './controllers/auth.controller';
import { AuthService } from './services/auth.service';
import { SIGN_OUT_CACHE_NOT_CLEARED, SignOutCacheNotClearedException } from './services/sign-out-cache-check';

/**
 * Owner H153 (28 Dec 09:00): "Sign-out revokes the session in the database first, then deletes the cache key. If that delete
 * fails, the error is shown, not hidden." Abuse case: a sign-out whose session-cache delete fails must not answer 204 as if
 * everything were cleared. Unit level: the REAL AuthService.logout and AuthController.logout, with I/O faked. The revoke
 * runs inside the (fake) transaction; the cache delete runs after it, tracked against the request, exactly like
 * UserSessionCacheService.afterCommit.
 */
const CTX = { userId: 'u-1', organisationId: 'o-1', sessionId: 's-1', workspaceId: null, role: 'manager' } as never;
const requestContext = (): RequestContextValue => ({ requestId: 'r', method: 'POST', routeTemplate: '/auth/logout', startedAt: 0, metrics: { sqlCount: 0, transactionCount: 0, stages: {} } });

function service(opts: { cacheOn: boolean; deleteOk: boolean; track?: boolean }) {
  const order: string[] = [];
  const refreshTokenService = {
    revokeByToken: jest.fn(async () => 'revoked'),
    revokeFamily: jest.fn(async () => {
      order.push('db_revoke');
    }),
  };
  const tenantContext = {
    runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => {
      const result = await fn({});
      order.push('commit');
      // After the commit: the session-cache delete (UserSessionCacheService.afterCommit tracks it against this request).
      if (opts.track === false) return result; // a delete that never reached this request's tracking (review L-2)
      void trackPendingCacheDelete(
        Promise.resolve({ ok: opts.deleteOk }).then((r) => (order.push('cache_delete'), r)),
        (r) => !r.ok,
      );
      return result;
    }),
  };
  const auditService = { record: jest.fn(async () => undefined) };
  const env = { get: (k: string) => (k === 'USER_SESSION_CACHE_ENABLED' ? opts.cacheOn : undefined) };
  const deps: unknown[] = new Array(21).fill({});
  deps[1] = tenantContext;
  deps[4] = refreshTokenService;
  deps[8] = auditService;
  deps[9] = env;
  const auth = new (AuthService as unknown as new (...a: unknown[]) => AuthService)(...deps);
  jest.spyOn((auth as unknown as { logger: { error: (m: string) => void } }).logger, 'error').mockImplementation(() => undefined);
  return { auth, order, refreshTokenService, auditService };
}

describe('sign-out when the session-cache delete fails (owner H153)', () => {
  afterEach(async () => {
    await awaitAllPendingCacheDeletes(100);
    resetCacheDeleteBreakerForTests();
  });

  it('the session is revoked in the database FIRST, then the cache delete runs; a failed delete is a 503, not hidden', async () => {
    const { auth, order, refreshTokenService, auditService } = service({ cacheOn: true, deleteOk: false });
    const error = await runWithRequestContext(requestContext(), () => auth.logout(CTX, undefined)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignOutCacheNotClearedException);
    expect((error as SignOutCacheNotClearedException).getStatus()).toBe(503);
    expect(order).toEqual(['db_revoke', 'commit', 'cache_delete']);
    expect(refreshTokenService.revokeFamily).toHaveBeenCalledWith({}, 's-1', 'logout');
    expect(auditService.record).toHaveBeenCalledTimes(1);
  });

  it('a delete that completes: the sign-out succeeds', async () => {
    const { auth, order } = service({ cacheOn: true, deleteOk: true });
    await expect(runWithRequestContext(requestContext(), () => auth.logout(CTX, undefined))).resolves.toBeUndefined();
    expect(order).toEqual(['db_revoke', 'commit', 'cache_delete']);
  });

  it('review L-2: a revoke whose delete never reached this request\'s tracking is a 503 (no evidence is not success)', async () => {
    const { auth } = service({ cacheOn: true, deleteOk: true, track: false });
    await expect(runWithRequestContext(requestContext(), () => auth.logout(CTX, undefined))).rejects.toBeInstanceOf(SignOutCacheNotClearedException);
  });

  it('review L-2: nothing revoked (no session id, no refresh token found) expects no delete', async () => {
    const { auth } = service({ cacheOn: true, deleteOk: true, track: false });
    const noSession = { ...(CTX as object), sessionId: undefined } as never;
    await expect(runWithRequestContext(requestContext(), () => auth.logout(noSession, undefined))).resolves.toBeUndefined();
  });

  it('no session cache on: nothing to clear, nothing awaited', async () => {
    const { auth } = service({ cacheOn: false, deleteOk: false });
    await expect(runWithRequestContext(requestContext(), () => auth.logout(CTX, undefined))).resolves.toBeUndefined();
  });

  it('the controller still clears every sign-in cookie, then shows the error (code SIGN_OUT_CACHE_NOT_CLEARED)', async () => {
    const controller = Object.create(AuthController.prototype) as AuthController;
    Object.assign(controller, {
      env: { get: () => undefined, isProduction: false },
      authService: { logout: jest.fn(async () => Promise.reject(new SignOutCacheNotClearedException())) },
      resolvePresentedRefreshToken: () => ({ token: undefined, fromCookie: false, duplicateLegacy: false }),
    });
    const response = { clearCookie: jest.fn(), setHeader: jest.fn() };
    const error = await controller.logout({} as never, CTX, {} as never, response as never).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignOutCacheNotClearedException);
    expect((error as SignOutCacheNotClearedException).getResponse()).toMatchObject({ code: SIGN_OUT_CACHE_NOT_CLEARED });
    expect(response.clearCookie).toHaveBeenCalledTimes(2);
    expect(response.setHeader).toHaveBeenCalledWith('Clear-Site-Data', '"cache", "storage"');
  });

  it('any other logout error clears nothing (unchanged behaviour)', async () => {
    const controller = Object.create(AuthController.prototype) as AuthController;
    Object.assign(controller, {
      env: { get: () => undefined, isProduction: false },
      authService: { logout: jest.fn(async () => Promise.reject(new Error('Invalid refresh token'))) },
      resolvePresentedRefreshToken: () => ({ token: undefined, fromCookie: false, duplicateLegacy: false }),
    });
    const response = { clearCookie: jest.fn(), setHeader: jest.fn() };
    await expect(controller.logout({} as never, CTX, {} as never, response as never)).rejects.toThrow('Invalid refresh token');
    expect(response.clearCookie).not.toHaveBeenCalled();
  });
});
