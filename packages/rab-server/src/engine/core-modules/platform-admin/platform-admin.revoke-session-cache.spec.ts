import { ConflictException } from '@nestjs/common';

import { registerUserSessionCacheInvalidator, unregisterUserSessionCacheInvalidator } from '../auth/services/user-session-cache-invalidation';
import { PlatformAdminService } from './platform-admin.service';

/**
 * C1, owner H19 answer (2): revoking a platform admin (`PlatformAdminService.revoke`, its own raw
 * `UPDATE core.platform_admin`, not a SecurityVersionService bump) deletes the demoted admin's user-session cache entries
 * after commit too — defence in depth: the entry holds no admin flag and `isPlatformAdmin` is re-read in PostgreSQL on
 * every request. Unit level: a recording invalidator stands in for UserSessionCacheService (whose after-commit timing —
 * never before the commit, nothing on rollback — is user-session-cache.service.spec.ts). No SQL is added or changed.
 */
const ACTOR = { userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', organisationId: '11111111-1111-4111-8111-111111111111' };
const TARGET = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function make(opts: { targetActive?: boolean; others?: number; updated?: number } = {}) {
  const order: string[] = [];
  const recorded: Array<{ target: unknown; reason: string }> = [];
  const manager = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('is_active_platform_admin')) return [{ is_active_platform_admin: true }];
      if (sql.includes('target_active')) return [{ target_active: opts.targetActive ?? true, others: opts.others ?? 1 }];
      if (sql.includes('UPDATE core.platform_admin')) {
        order.push('sql.revoke');
        return [[], opts.updated ?? 1];
      }
      return [];
    }),
  };
  const tenantContext = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => unknown) => fn(manager)) };
  const audit = { record: jest.fn(async () => void order.push('audit')) };
  const stepUp = { assertRecentStepUp: jest.fn(async () => undefined) };
  const inspect = { endAllForAdminTx: jest.fn(async () => 0) };
  const service = new PlatformAdminService(tenantContext as never, audit as never, stepUp as never, inspect as never);
  const recorder = {
    afterCommit: (m: unknown, target: unknown, reason: string) => {
      expect(m).toBe(manager); // deferred on the revoke's own transaction, so it runs only after that commit
      order.push('cache');
      recorded.push({ target, reason });
    },
  };
  registerUserSessionCacheInvalidator(recorder as never);
  return { service, order, recorded, cleanup: () => unregisterUserSessionCacheInvalidator(recorder as never) };
}

describe('PlatformAdminService.revoke → user-session cache delete (C1, owner H19 (2))', () => {
  let ctx: ReturnType<typeof make>;
  afterEach(() => ctx.cleanup());

  it('a revoke that ends an active admin row deletes the target user’s cache entries, after the UPDATE in the same transaction', async () => {
    ctx = make();
    await expect(ctx.service.revoke(ACTOR, TARGET, { reason: 'left the company' })).resolves.toEqual({ revoked: true });
    expect(ctx.recorded).toEqual([{ target: { kind: 'user', userId: TARGET }, reason: 'platform_admin_revoked' }]);
    expect(ctx.order.indexOf('cache')).toBeGreaterThan(ctx.order.indexOf('sql.revoke'));
  });

  it('nothing to revoke (already inactive, or the UPDATE matched no row): nothing is deleted', async () => {
    ctx = make({ targetActive: false });
    await expect(ctx.service.revoke(ACTOR, TARGET, { reason: 'left the company' })).resolves.toEqual({ revoked: false });
    expect(ctx.recorded).toEqual([]);
    ctx.cleanup();
    ctx = make({ updated: 0 });
    await expect(ctx.service.revoke(ACTOR, TARGET, { reason: 'left the company' })).resolves.toEqual({ revoked: false });
    expect(ctx.recorded).toEqual([]);
  });

  it('a refused revoke (the last platform admin) deletes nothing', async () => {
    ctx = make({ others: 0 });
    await expect(ctx.service.revoke(ACTOR, TARGET, { reason: 'left the company' })).rejects.toBeInstanceOf(ConflictException);
    expect(ctx.recorded).toEqual([]);
  });
});
