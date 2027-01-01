import { Controller, Get } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';

import { ThrottlePerAddress } from '../throttler/throttle-tracker';
import { ReadinessService } from './readiness.service';

/**
 * GET /readyz: what gates traffic and what an uptime monitor watches (readiness.service.ts). 200 when every entry is up,
 * 503 otherwise (terminus). Dependency probes are cached per process (HEALTH_READYZ_CACHE_SECONDS); posture drift and the
 * upgrade boolean come from memory. Public, unauthenticated, throttled like any route; no tenant data, version or detail.
 */
@Controller('readyz')
export class ReadinessController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly readiness: ReadinessService,
  ) {}

  @Get()
  @HealthCheck()
  // Public probe: per address whatever token is sent (#572 review L1), so held accounts never widen its budget.
  @ThrottlePerAddress()
  async check() {
    const entries = await this.readiness.indicators();
    return this.health.check(entries.map((entry) => () => entry));
  }
}
