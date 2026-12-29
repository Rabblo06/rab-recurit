import { HttpStatus } from '@nestjs/common';

import { runWithRequestContext, type RequestContextValue } from '../../../observability/request-context';
import { resetCacheDeleteBreakerForTests } from '../../session-snapshot-cache/cache-delete-breaker';
import { awaitAllPendingCacheDeletes, markRequestCacheDeleteFailed, trackPendingCacheDelete } from '../../session-snapshot-cache/pending-cache-deletes';
import { assertSignOutCacheCleared, SIGN_OUT_CACHE_NOT_CLEARED, SignOutCacheNotClearedException } from './sign-out-cache-check';

/** Owner H153: "If that delete fails, the error is shown, not hidden." */
function context(): RequestContextValue {
  return { requestId: 'r', method: 'POST', routeTemplate: '/auth/logout', startedAt: 0, metrics: { sqlCount: 0, transactionCount: 0, stages: {} } };
}

describe('sign-out session-cache check (owner H153)', () => {
  afterEach(async () => {
    await awaitAllPendingCacheDeletes(100);
    resetCacheDeleteBreakerForTests();
  });

  it('a failed delete is a 503 SIGN_OUT_CACHE_NOT_CLEARED (never a silent 204)', async () => {
    const done = runWithRequestContext(context(), async () => {
      void trackPendingCacheDelete(Promise.resolve({ ok: false }), (r) => !r.ok);
      return assertSignOutCacheCleared(true);
    });
    const error = await done.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignOutCacheNotClearedException);
    const ex = error as SignOutCacheNotClearedException;
    expect(ex.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(ex.getResponse()).toMatchObject({ code: SIGN_OUT_CACHE_NOT_CLEARED });
    expect(JSON.stringify(ex.getResponse())).not.toMatch(/usersession|crewflow:/);
  });

  it('a delete that could not be scheduled is shown too', async () => {
    await expect(
      runWithRequestContext(context(), async () => {
        markRequestCacheDeleteFailed();
        return assertSignOutCacheCleared(true);
      }),
    ).rejects.toBeInstanceOf(SignOutCacheNotClearedException);
  });

  it('completed deletes, or no session cache on, pass', async () => {
    await expect(
      runWithRequestContext(context(), async () => {
        void trackPendingCacheDelete(Promise.resolve({ ok: true }), (r) => !r.ok);
        return assertSignOutCacheCleared(true);
      }),
    ).resolves.toBeUndefined();
    await expect(
      runWithRequestContext(context(), async () => {
        markRequestCacheDeleteFailed();
        return assertSignOutCacheCleared(false);
      }),
    ).resolves.toBeUndefined();
  });

  it('review L-2: revoked but no delete started in this request is a 503; outside a request too (fail closed)', async () => {
    await expect(runWithRequestContext(context(), () => assertSignOutCacheCleared(true, { revoked: true }))).rejects.toBeInstanceOf(
      SignOutCacheNotClearedException,
    );
    await expect(assertSignOutCacheCleared(true, { revoked: true })).rejects.toBeInstanceOf(SignOutCacheNotClearedException);
    await expect(runWithRequestContext(context(), () => assertSignOutCacheCleared(true))).resolves.toBeUndefined();
  });
});
