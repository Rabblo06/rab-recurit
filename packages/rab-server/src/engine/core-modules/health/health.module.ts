import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';

import { createDatabaseLoginProbeClient, DATABASE_LOGIN_PROBE_CLIENT, DatabaseLoginHealthIndicator } from './database-login.health';
import { HealthController } from './health.controller';
import { ReadinessController } from './readiness.controller';
import { READINESS_OPTIONS, READINESS_REDIS_PING, ReadinessService, readyzCacheMsFromEnv } from './readiness.service';
import { ThrottlerRedisClientModule } from '../throttler/throttler-redis-client.module';
import { ThrottlerRedisClientProvider } from '../throttler/throttler-redis-client.provider';
import { UpgradeModule } from '../upgrade/upgrade.module';

/** /healthz (process-alive) and /readyz (dependencies + in-memory posture/upgrade state). */
@Module({
  imports: [TerminusModule, UpgradeModule, ThrottlerRedisClientModule],
  controllers: [HealthController, ReadinessController],
  providers: [
    DatabaseLoginHealthIndicator,
    { provide: DATABASE_LOGIN_PROBE_CLIENT, useValue: createDatabaseLoginProbeClient },
    // An out-of-range HEALTH_READYZ_CACHE_SECONDS throws here: the API refuses to start (fail closed).
    { provide: READINESS_OPTIONS, useFactory: () => ({ probeCacheMs: readyzCacheMsFromEnv(process.env) }) },
    { provide: READINESS_REDIS_PING, inject: [ThrottlerRedisClientProvider], useFactory: (redis: ThrottlerRedisClientProvider) => () => redis.client.ping() },
    ReadinessService,
  ],
})
export class HealthModule {}
