import { Controller, Get } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { SkipThrottle } from '@nestjs/throttler';

import { securityIndicator } from './readiness.service';

/**
 * GET /healthz: process-alive plus the in-memory security flag (idle-quiet, perf/idle-health-readyz). No Postgres, no Redis:
 * it answers 200 `{"status":"ok","info":{"security":{"status":"up"}},...}` whenever the HTTP server answers and the posture
 * monitor has seen no drift; 503 with `security: {status:'down', reason:'security-posture-drift'}` after drift (memory only:
 * securityReady(), set by the monitor's own timer, never a query here), and 503 `shutting_down` during a graceful stop. The
 * HTTP server only listens after main.ts's boot gates passed (runtime identity, RLS, semantic posture, migrations), so
 * "answers 200" already means "booted". One exception, never a 200: after more than 3 refused starts in a row, the refusing
 * process answers every request with 503 + Retry-After (GET /healthz and /readyz with `startup: start-refused-repeatedly`
 * and the count) while it waits out its back-off (engine/utils/boot-refusal-backoff.ts, owner item 8b). Probes must check
 * for a 2xx, never only an open port. The container
 * health check uses it, so drift still turns the container unhealthy
 * (security review F1 on #384: change when checks run, never what they protect).
 *
 * The dependency checks (database ping, fresh database login, Redis) and `upgradeFailed` are GET /readyz
 * (readiness.controller.ts), which also repeats the security entry.
 *
 * @SkipThrottle: the global throttler keeps its counters in Redis, so a throttled /healthz would be one Redis round-trip
 * per probe. This handler does no work worth limiting (no I/O, memory only); /readyz stays throttled.
 */
@Controller('healthz')
export class HealthController {
  constructor(private readonly health: HealthCheckService) {}

  @Get()
  @SkipThrottle()
  @HealthCheck()
  check() {
    return this.health.check([() => securityIndicator()]);
  }
}
