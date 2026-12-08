import { Controller, Get } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { SkipThrottle } from '@nestjs/throttler';

/**
 * GET /healthz: process-alive only (idle-quiet, perf/idle-health-readyz), like Twenty's `health.check([])`
 * (twentyhq/twenty packages/twenty-server/src/engine/core-modules/health/controllers/health.controller.ts). No Postgres, no
 * Redis, no state: it answers 200 `{"status":"ok","info":{},"error":{},"details":{}}` whenever the HTTP server answers
 * (and 503 `shutting_down` during a graceful stop). The HTTP server only listens after main.ts's boot gates passed (runtime
 * identity, RLS, semantic posture, migrations), so "answers" already means "booted". The container health check uses it.
 *
 * Everything that gates traffic or reports dependencies (database ping, fresh database login, Redis, posture drift,
 * `upgradeFailed`) is GET /readyz (readiness.controller.ts).
 *
 * @SkipThrottle: the global throttler keeps its counters in Redis, so a throttled /healthz would be one Redis round-trip
 * per probe. This handler does no work worth limiting (no I/O, a constant body); /readyz stays throttled.
 */
@Controller('healthz')
export class HealthController {
  constructor(private readonly health: HealthCheckService) {}

  @Get()
  @SkipThrottle()
  @HealthCheck()
  check() {
    return this.health.check([]);
  }
}
