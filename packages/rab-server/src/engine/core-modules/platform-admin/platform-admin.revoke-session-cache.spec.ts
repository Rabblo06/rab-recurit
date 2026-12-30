import { ConflictException } from '@nestjs/common';

import { registerUserSessionCacheInvalidator, unregisterUserSessionCacheInvalidator } from '../auth/services/user-session-cache-invalidation';
import { UserSessionCacheService } from '../auth/services/user-session-cache.service';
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
const CODE = '123456';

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
  // R.4 (H100 (a), #529): grant and revoke take the actor's own fresh authenticator code (`assertFreshCurrentCode`).
  const stepUp = { assertFreshCurrentCode: jest.fn(async (_ctx: unknown, _code: unknown, _opts?: unknown) => void order.push('fresh-code')) };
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
  return { service, order, recorded, stepUp, cleanup: () => unregisterUserSessionCacheInvalidator(recorder as never) };
}

describe('PlatformAdminService.revoke → user-session cache delete (C1, owner H19 (2))', () => {
  let ctx: ReturnType<typeof make>;
  afterEach(() => ctx.cleanup());

  it('a revoke that ends an active admin row deletes the target user’s cache entries, after the UPDATE in the same transaction', async () => {
    ctx = make();
    await expect(ctx.service.revoke(ACTOR, TARGET, { reason: 'left the company', code: CODE })).resolves.toEqual({ revoked: true });
    expect(ctx.recorded).toEqual([{ target: { kind: 'user', userId: TARGET }, reason: 'platform_admin_revoked' }]);
    expect(ctx.order.indexOf('cache')).toBeGreaterThan(ctx.order.indexOf('sql.revoke'));
    // R.4: the actor's own fresh code was checked once, with the presented code, before anything was written.
    expect(ctx.stepUp.assertFreshCurrentCode).toHaveBeenCalledTimes(1);
    expect(ctx.stepUp.assertFreshCurrentCode.mock.calls[0]![1]).toBe(CODE);
    expect(ctx.order.indexOf('fresh-code')).toBeLessThan(ctx.order.indexOf('sql.revoke'));
  });

  it('nothing to revoke (already inactive, or the UPDATE matched no row): nothing is deleted', async () => {
    ctx = make({ targetActive: false });
    await expect(ctx.service.revoke(ACTOR, TARGET, { reason: 'left the company', code: CODE })).resolves.toEqual({ revoked: false });
    expect(ctx.recorded).toEqual([]);
    ctx.cleanup();
    ctx = make({ updated: 0 });
    await expect(ctx.service.revoke(ACTOR, TARGET, { reason: 'left the company', code: CODE })).resolves.toEqual({ revoked: false });
    expect(ctx.recorded).toEqual([]);
  });

  it('a refused revoke (the last platform admin) deletes nothing', async () => {
    ctx = make({ others: 0 });
    await expect(ctx.service.revoke(ACTOR, TARGET, { reason: 'left the company', code: CODE })).rejects.toBeInstanceOf(ConflictException);
    expect(ctx.recorded).toEqual([]);
  });

  describe('with the real cache service and a transaction: the delete runs only after the commit, never on a rollback', () => {
    type Sub = { afterTransactionCommit: (e: { queryRunner: unknown }) => unknown; afterTransactionRollback: (e: { queryRunner: unknown }) => unknown };

    function realSetup(opts: { endInspectFails?: boolean; auditFails?: boolean } = {}) {
      const strings = new Map<string, string>();
      const sets = new Map<string, Set<string>>();
      const redis = {
        smembers: async (k: string) => [...(sets.get(k) ?? [])],
        multi: () => {
          const ops: Array<() => unknown> = [];
          const chain = {
            del: (...keys: string[]) => (ops.push(() => keys.filter((key) => strings.delete(key)).length), chain),
            srem: (k: string, ...m: string[]) => (ops.push(() => (m.forEach((x) => sets.get(k)?.delete(x)), sets.get(k)?.size === 0 && sets.delete(k), m.length)), chain),
            exec: async () => ops.map((op) => [null, op()] as [null, unknown]),
          };
          return chain;
        },
      };
      const env = { get: (k: string) => ({ NODE_ENV: 'test', APP_SECRET: 'Zk3q8LmW1xT0vB7nR5cY2pH9dF4sJ6gA-unit-only', USER_SESSION_CACHE_ENABLED: false })[k as 'NODE_ENV'] };
      const cache = new UserSessionCacheService(env as never, { client: redis } as never);
      // A cached cookie lookup of the target, listed in the target's user index (as a fill would leave it).
      const entry = cache.tokenEntryKey('target-cookie-hash');
      strings.set(entry, '{}');
      sets.set(cache.indexKey({ kind: 'user', userId: TARGET }), new Set([entry]));

      const subscribers: Sub[] = [];
      const runner = { isReleased: false, isTransactionActive: false };
      const manager = {
        queryRunner: runner,
        connection: { subscribers },
        query: jest.fn(async (sql: string) => {
          if (sql.includes('is_active_platform_admin')) return [{ is_active_platform_admin: true }];
          if (sql.includes('target_active')) return [{ target_active: true, others: 1 }];
          if (sql.includes('UPDATE core.platform_admin')) return [[], 1];
          return [];
        }),
      };
      const tenantContext = {
        runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => unknown) => {
          runner.isTransactionActive = true;
          try {
            const result = await fn(manager);
            runner.isTransactionActive = false;
            subscribers.forEach((s) => s.afterTransactionCommit({ queryRunner: runner }));
            return result;
          } catch (error) {
            runner.isTransactionActive = false;
            subscribers.forEach((s) => s.afterTransactionRollback({ queryRunner: runner }));
            throw error;
          }
        }),
      };
      const audit = { record: jest.fn(async () => (opts.auditFails ? Promise.reject(new Error('audit write failed')) : undefined)) };
      const inspect = { endAllForAdminTx: jest.fn(async () => (opts.endInspectFails ? Promise.reject(new Error('inspect end failed')) : 0)) };
      const service = new PlatformAdminService(tenantContext as never, audit as never, { assertFreshCurrentCode: async () => undefined } as never, inspect as never);
      registerUserSessionCacheInvalidator(cache);
      return { service, cached: () => strings.has(entry), cleanup: () => unregisterUserSessionCacheInvalidator(cache) };
    }
    const settle = () => new Promise((r) => setImmediate(r));

    it('commit: the demoted admin’s entry is deleted', async () => {
      const r = realSetup();
      ctx = { cleanup: r.cleanup } as never;
      await expect(r.service.revoke(ACTOR, TARGET, { reason: 'left the company', code: CODE })).resolves.toEqual({ revoked: true });
      await settle();
      expect(r.cached()).toBe(false);
    });

    it.each([
      ['ending the inspect sessions', { endInspectFails: true }],
      ['the audit write', { auditFails: true }],
    ])('a failure in %s after the hook rolls the revoke back, and nothing is deleted', async (_label, opts) => {
      const r = realSetup(opts);
      ctx = { cleanup: r.cleanup } as never;
      await expect(r.service.revoke(ACTOR, TARGET, { reason: 'left the company', code: CODE })).rejects.toThrow(/failed/);
      await settle();
      expect(r.cached()).toBe(true);
    });
  });
});
