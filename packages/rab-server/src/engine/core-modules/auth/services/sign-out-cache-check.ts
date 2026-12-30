import { ServiceUnavailableException } from '@nestjs/common';

import { requestCacheDeletesOutcome } from '../../session-snapshot-cache/pending-cache-deletes';

/**
 * Owner H153 (28 Dec 09:00): "Sign-out revokes the session in the database first, then deletes the cache key. If that
 * delete fails, the error is shown, not hidden." Like Twenty's `revokeSessionEntity` (the cache delete is awaited and its
 * error reaches the caller), re-implemented.
 *
 * The revoke has already COMMITTED when this runs (the session is dead in PostgreSQL either way); only the cache delete
 * failed. So the answer is a 503 with a stable code, the controller still clears the sign-in cookies, and the client tells
 * the person to sign out again. Nothing is retried silently and nothing is hidden.
 */
export const SIGN_OUT_CACHE_NOT_CLEARED = 'SIGN_OUT_CACHE_NOT_CLEARED';

export const SIGN_OUT_CACHE_NOT_CLEARED_MESSAGE =
  'You are signed out, but the server could not clear your session from its cache. Sign out again to make sure.';

export class SignOutCacheNotClearedException extends ServiceUnavailableException {
  constructor() {
    super({ code: SIGN_OUT_CACHE_NOT_CLEARED, message: SIGN_OUT_CACHE_NOT_CLEARED_MESSAGE });
  }
}

/**
 * Waits (bounded, REQUEST_DELETE_BUDGET_MS) for this request's session-cache deletes and throws
 * `SignOutCacheNotClearedException` if one failed or did not finish in time. With no session cache on there is nothing
 * to delete and nothing is awaited. `revoked`: the caller revoked at least one session in this request, so at least one
 * delete must have been started here (review-552-H153 L-2); none is a failure, never a silent success.
 *
 * Callers (every self-service sign-out, layer 2): `AuthService.logout` (POST /auth/logout), and `ProfileService`
 * `revokeSession` (DELETE /profile/sessions/:familyId), `revokeAllOtherSessions` (DELETE /profile/sessions) and
 * `revokeAllSessions` (POST /profile/sessions/logout-all).
 */
export async function assertSignOutCacheCleared(sessionCacheOn: boolean, options: { revoked?: boolean } = {}): Promise<void> {
  if (!sessionCacheOn) return;
  const outcome = await requestCacheDeletesOutcome(undefined, { expectAtLeast: options.revoked ? 1 : 0 });
  if (outcome !== 'ok') throw new SignOutCacheNotClearedException();
}
