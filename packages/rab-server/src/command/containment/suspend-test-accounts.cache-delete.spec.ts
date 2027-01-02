import { Logger } from '@nestjs/common';
import { UserStatus } from '@rab/shared';

import type { SecurityAuditEvent } from '../../engine/core-modules/audit-sink/security-audit-sink';

import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { AuthContextCacheService } from '../../engine/core-modules/auth/services/auth-context-cache.service';
import {
  AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE,
  currentAuthContextCacheInvalidatorForTests,
  setAuthContextCacheReportSinkForTests,
} from '../../engine/core-modules/auth/services/auth-context-cache-invalidation';
import type { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { resetCacheDeleteBreakerForTests } from '../../engine/core-modules/session-snapshot-cache/cache-delete-breaker';
import { awaitAllPendingCacheDeletes } from '../../engine/core-modules/session-snapshot-cache/pending-cache-deletes';
import {
  CONTAINMENT_CACHE_DELETE_FAILED,
  ContainmentCacheDeleteIncomplete,
  type ContainmentDeps,
  type ContainmentOutcome,
  suspendContainmentTargets,
} from './suspend-test-accounts';

/**
 * L2, security review of #643 (M): with Redis DOWN, a containment run still suspends EVERY target (a failed AUTH_CONTEXT
 * cache delete must never leave the remaining compromised accounts active), reports each one as suspended with the failed
 * delete, and ends with a non-zero exit (ContainmentCacheDeleteIncomplete). Each failed delete is also reported (a critical
 * auth.context_cache.delete_failed event to the security audit sink, labelled cli:containment; a signal, not an alert). No database: the tenant context runs the
 * transaction body against an in-memory user table; Redis is a real client pointed at a port nothing listens on.
 */
describe('containment: a failed AUTH_CONTEXT delete never stops the run (Redis down)', () => {
  jest.setTimeout(20_000);
  let provider: AuthCacheRedisClientProvider;
  let cache: AuthContextCacheService;
  const reports: SecurityAuditEvent[] = [];

  beforeAll(() => {
    setAuthContextCacheReportSinkForTests({ mode: 'stdout', emit: async (event) => (reports.push(event), true) });
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const values: Record<string, unknown> = { REDIS_URL: 'redis://127.0.0.1:1', NODE_ENV: 'test', APP_SECRET: 'k'.repeat(64), AUTH_CONTEXT_CACHE_ENABLED: true };
    const env = { get: (key: string) => values[key] } as unknown as EnvironmentService;
    provider = new AuthCacheRedisClientProvider(env);
    cache = new AuthContextCacheService(env, provider);
    jest.spyOn((cache as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    cache.onModuleInit();
  });

  afterAll(async () => {
    setAuthContextCacheReportSinkForTests(null);
    jest.restoreAllMocks();
    cache.onModuleDestroy();
    expect(currentAuthContextCacheInvalidatorForTests()).toBeNull();
    await awaitAllPendingCacheDeletes(500);
    resetCacheDeleteBreakerForTests();
    await provider.onModuleDestroy();
  });

  it('suspends all 3 accounts, reports each delete failure, and exits non-zero at the end', async () => {
    const users = new Map<string, { status: string }>(['u-1', 'u-2', 'u-3'].map((id) => [id, { status: UserStatus.ACTIVE }]));
    const manager = {
      findOneByOrFail: async (_entity: unknown, where: { id: string }) => ({ id: where.id, ...users.get(where.id)! }),
      update: async (_entity: unknown, id: string, patch: { status: string }) => void (users.get(id)!.status = patch.status),
    };
    const deps = {
      dataSource: {},
      tenantContext: { runInTenantContext: async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => fn(manager) },
      membership: { suspendForUser: jest.fn(async () => undefined) },
      refreshTokens: { revokeAllForUser: jest.fn(async () => undefined) },
      securityVersion: { bumpUser: jest.fn(async () => undefined) },
      audit: { record: jest.fn(async () => undefined) },
    } as unknown as ContainmentDeps;
    const outcomes: ContainmentOutcome[] = [];
    const verified = [...users.keys()].map((userId) => ({ userId, organisationId: 'org-1', previousStatus: 'active' }));

    const error = await suspendContainmentTargets(deps, 'actor-1', verified, { execute: true, onOutcome: (o) => outcomes.push(o) }).catch((e: unknown) => e);

    expect([...users.values()].map((u) => u.status)).toEqual([UserStatus.SUSPENDED, UserStatus.SUSPENDED, UserStatus.SUSPENDED]);
    expect(outcomes).toEqual(
      ['u-1', 'u-2', 'u-3'].map((userId) => ({ userId, organisationId: 'org-1', result: 'suspended', reason: CONTAINMENT_CACHE_DELETE_FAILED })),
    );
    expect(error).toBeInstanceOf(ContainmentCacheDeleteIncomplete);
    expect((error as ContainmentCacheDeleteIncomplete).userIds).toEqual(['u-1', 'u-2', 'u-3']);
    expect((deps.refreshTokens.revokeAllForUser as jest.Mock).mock.calls).toHaveLength(3);
    expect(reports.map((a) => [a.type, a.severity, a.process])).toEqual(
      Array.from({ length: 3 }, () => [AUTH_CONTEXT_CACHE_DELETE_FAILED_EVENT_TYPE, 'critical', 'cli:containment']),
    );
  });
});
