import { runWithRequestContext, type RequestContextValue } from '../../../engine/observability/request-context';
import { resetCacheDeleteBreakerForTests } from '../../../engine/core-modules/session-snapshot-cache/cache-delete-breaker';
import {
  awaitAllPendingCacheDeletes,
  markRequestCacheDeleteFailed,
  trackPendingCacheDelete,
} from '../../../engine/core-modules/session-snapshot-cache/pending-cache-deletes';
import { SIGN_OUT_CACHE_NOT_CLEARED, SignOutCacheNotClearedException } from '../../../engine/core-modules/auth/services/sign-out-cache-check';
import { ProfileService } from './profile.service';

/**
 * Owner H153, review-552-H153 M-1: "sign out this device" (DELETE /profile/sessions/:familyId), "sign out other devices"
 * (DELETE /profile/sessions) and "sign out everywhere" (POST /profile/sessions/logout-all) show a failed session-cache
 * delete, the same 503 SIGN_OUT_CACHE_NOT_CLEARED as POST /auth/logout, never a silent 200/204. Abuse case: the person whose
 * phone was stolen must not be told every device is cleared when the delete failed. The REAL ProfileService methods, I/O
 * faked; the delete runs after the (fake) commit, tracked against the request exactly like UserSessionCacheService.afterCommit.
 */
const CTX = { userId: 'u-1', organisationId: 'o-1', sessionId: 's-current', workspaceId: null, role: 'manager' } as never;
const requestContext = (): RequestContextValue => ({ requestId: 'r', method: 'POST', routeTemplate: '/rest/v1/profile/sessions', startedAt: 0, metrics: { sqlCount: 0, transactionCount: 0, stages: {} } });

type Delete = 'ok' | 'failed' | 'rejected' | 'unscheduled' | 'hung' | 'none';

function harness(opts: { cacheOn: boolean; delete: Delete }) {
  const order: string[] = [];
  let hung: (() => void) | null = null;
  const qb = { where: () => qb, andWhere: () => qb, getCount: async () => 2 };
  const manager = {
    findOne: jest.fn(async () => ({ id: 's-other', userId: 'u-1' })),
    createQueryBuilder: () => qb,
    // #557 (owner H148 (a) / H124 A1): both bulk sign-outs first run the approved §127 cancel of an open own-email change.
    // Only that statement is accepted here; any other SQL fails the test.
    query: jest.fn(async (sql: string) => {
      if (!sql.includes('UPDATE core.email_change_request')) throw new Error(`unexpected SQL: ${sql}`);
      return [[], 0];
    }),
  };
  const revoke = jest.fn(async () => {
    order.push('db_revoke');
  });
  const refreshTokenService = { revokeFamily: revoke, revokeAllForUserExcept: revoke, revokeAllForUser: revoke };
  const tenantContext = {
    runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => {
      const result = await fn(manager);
      order.push('commit');
      const after = (r: { ok: boolean }) => (order.push('cache_delete'), r);
      if (opts.delete === 'ok' || opts.delete === 'failed') void trackPendingCacheDelete(Promise.resolve({ ok: opts.delete === 'ok' }).then(after), (r) => !r.ok);
      if (opts.delete === 'rejected') void trackPendingCacheDelete(Promise.reject(new Error('down'))).catch(() => undefined);
      if (opts.delete === 'unscheduled') markRequestCacheDeleteFailed();
      if (opts.delete === 'hung') void trackPendingCacheDelete(new Promise<void>((r) => (hung = r)));
      return result;
    }),
  };
  const auditService = { record: jest.fn(async () => undefined) };
  const env = { get: (k: string) => (k === 'USER_SESSION_CACHE_ENABLED' ? opts.cacheOn : undefined) };
  const service = new ProfileService(tenantContext as never, refreshTokenService as never, auditService as never, {} as never, {} as never, {} as never, env as never, {} as never);
  return { service, order, revoke, auditService, release: () => hung?.() };
}

const ROUTES = [
  ['DELETE /profile/sessions/:familyId (revokeSession)', (s: ProfileService) => s.revokeSession(CTX, 's-other')],
  ['DELETE /profile/sessions (revokeAllOtherSessions)', (s: ProfileService) => s.revokeAllOtherSessions(CTX)],
  ['POST /profile/sessions/logout-all (revokeAllSessions)', (s: ProfileService) => s.revokeAllSessions(CTX)],
] as const;

describe('self-service sign-out routes when the session-cache delete fails (owner H153, review M-1)', () => {
  afterEach(async () => {
    await awaitAllPendingCacheDeletes(100);
    resetCacheDeleteBreakerForTests();
  });

  describe.each(ROUTES)('%s', (_name, call) => {
    it.each(['failed', 'rejected', 'unscheduled', 'none'] as const)('a %s delete: revoked in the database first, then a 503, not a 200/204', async (kind) => {
      const { service, order, revoke, auditService } = harness({ cacheOn: true, delete: kind });
      const error = await runWithRequestContext(requestContext(), () => call(service)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SignOutCacheNotClearedException);
      expect((error as SignOutCacheNotClearedException).getStatus()).toBe(503);
      expect((error as SignOutCacheNotClearedException).getResponse()).toMatchObject({ code: SIGN_OUT_CACHE_NOT_CLEARED });
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(auditService.record).toHaveBeenCalledTimes(1);
      expect(order.slice(0, 2)).toEqual(['db_revoke', 'commit']);
    });

    it('a delete still pending after the 500 ms budget is a 503 too', async () => {
      const h = harness({ cacheOn: true, delete: 'hung' });
      const error = await runWithRequestContext(requestContext(), () => call(h.service)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SignOutCacheNotClearedException);
      h.release();
    });

    it('a delete that completes passes; no session cache on: nothing awaited, passes', async () => {
      const ok = harness({ cacheOn: true, delete: 'ok' });
      await expect(runWithRequestContext(requestContext(), () => call(ok.service))).resolves.not.toBeInstanceOf(Error);
      expect(ok.order).toEqual(['db_revoke', 'commit', 'cache_delete']);
      const off = harness({ cacheOn: false, delete: 'none' });
      await expect(runWithRequestContext(requestContext(), () => call(off.service))).resolves.not.toBeInstanceOf(Error);
    });
  });

  it('the counts are still returned when the delete completes', async () => {
    const { service } = harness({ cacheOn: true, delete: 'ok' });
    await expect(runWithRequestContext(requestContext(), () => service.revokeAllSessions(CTX))).resolves.toEqual({ revokedCount: 2 });
  });
});
