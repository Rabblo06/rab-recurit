import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';

import { EnvironmentService } from '../../environment/environment.service';
import { REQUEST_PATH_CACHE_REDIS_OPTIONS } from '../../../worker-shared/redis-connection-profiles';
import { awaitAllPendingCacheDeletes } from '../../session-snapshot-cache/pending-cache-deletes';

/**
 * P1E — a SEPARATE `ioredis` client from `ThrottlerRedisClientProvider`/`EmailQueueService`'s own
 * (same Redis deployment, same `REDIS_URL` — no second Redis is introduced), because this one's
 * job is fundamentally different: BullMQ and the distributed throttler need `maxRetriesPerRequest:
 * null` (retry forever — a queue op or a rate-limit check that silently stops retrying is a
 * correctness bug for THEM). An AuthContext cache read sits on the hot path of every authenticated
 * request; it must never make a request wait on Redis. `connectTimeout`/`commandTimeout` bound how
 * long any single operation can take, and `maxRetriesPerRequest: 1` + `enableOfflineQueue: false`
 * mean a disconnected/slow Redis fails FAST, not eventually — `AuthContextCacheService` treats any
 * failure here as a plain cache miss and falls through to PostgreSQL (see its own doc comment for
 * why that is "fail closed on authorization, fail open on speed," never the other way round).
 */
@Injectable()
export class AuthCacheRedisClientProvider implements OnModuleDestroy {
  readonly client: Redis;

  constructor(env: EnvironmentService) {
    // Step 6: profile (a), the request-path cache profile (redis-connection-profiles.ts), unchanged values.
    this.client = new Redis(env.get('REDIS_URL'), { ...REQUEST_PATH_CACHE_REDIS_OPTIONS });
    // Never let an ioredis connection-error event become an unhandled 'error' crash — every call
    // site already treats a failed operation as a cache miss; this just stops Node logging it as
    // an uncaught exception on top of that.
    this.client.on('error', () => undefined);
  }

  /**
   * `quit()` is refused while Redis is unreachable (no offline queue → "Stream isn't writeable"), and a client that is
   * never closed keeps its reconnect timer running, so the process cannot exit. Graceful first, then a hard disconnect.
   */
  async onModuleDestroy(): Promise<void> {
    // §7 (H47 Y3): a CLI revoke (containment, grant-platform-admin) or a shutting-down API must not close this client while a
    // session-cache delete is still in flight. Bounded (2 s); a delete still pending then trips the breaker. Never throws.
    await awaitAllPendingCacheDeletes().catch(() => undefined);
    await this.client.quit().catch(() => this.client.disconnect());
  }
}
