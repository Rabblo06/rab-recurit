import { Inject, Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { HealthIndicatorResult, TypeOrmHealthIndicator } from '@nestjs/terminus';

import { DatabaseLoginHealthIndicator } from './database-login.health';
import { securityReady } from './security-readiness';
import { upgradeStatusIndicator } from './upgrade-status';
import { UpgradeStatusService } from '../upgrade/upgrade-status.service';

/**
 * GET /readyz (idle-quiet, perf/idle-health-readyz). /healthz became process-alive plus the in-memory posture flag (no
 * Postgres, no Redis); every other check it used to make moved here, unchanged in WHAT it protects, changed only in WHEN:
 *
 *  - dependencies, probed together and the result reused for HEALTH_READYZ_CACHE_SECONDS (15-30 s, default 20), single
 *    flight, so at most one probe set per window whatever the request rate, and none at all while nobody asks:
 *      `database`      the pooled ping (TypeORM `SELECT 1`, 5 s timeout), as /healthz had it;
 *      `databaseLogin` a NEW dedicated login + `SELECT 1` (owner decision 2026-11-13, database-login.health.ts);
 *      `redis`         a PING on the API's Redis client (the throttler's), fixed text only;
 *  - state held in memory, never queried per call:
 *      `security`      the posture monitor's readiness (security-readiness.ts): drift turns it down until a restart;
 *      `upgrade`       the informational `upgradeFailed` boolean (owner decision 2026-11-14: always `up`, so a start that
 *                      served after a failed upgrade COMMAND stays 200), from UpgradeStatusService's held status (read at
 *                      boot, re-read at most every 5 min, in the background);
 *  - fail closed at boot: `ready` is down (503) until the boot read of the upgrade status has finished. The HTTP server only
 *    listens after the boot gates (main.ts), so this window is normally empty; it exists so a slow boot read can never be
 *    reported as ready on an unknown state.
 * No version, step, login, SQLSTATE or driver text in any answer.
 */
export const READYZ_CACHE_ENV = 'HEALTH_READYZ_CACHE_SECONDS';
export const READYZ_CACHE_DEFAULT_SECONDS = 20;
export const READYZ_CACHE_MIN_SECONDS = 15;
export const READYZ_CACHE_MAX_SECONDS = 30;
/** How long boot waits for the first upgrade-status read before listening anyway (/readyz stays 503 until it lands). */
export const READYZ_BOOT_READ_DEADLINE_MS = 10_000;
export const REDIS_DOWN_MESSAGE = 'redis unavailable';

/** HEALTH_READYZ_CACHE_SECONDS in ms. Unset = 20 s; anything but a whole number of seconds in 15-30 refuses to start. */
export function readyzCacheMsFromEnv(env: Record<string, string | undefined>): number {
  const raw = env[READYZ_CACHE_ENV]?.trim();
  if (raw === undefined || raw === '') return READYZ_CACHE_DEFAULT_SECONDS * 1000;
  const n = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= READYZ_CACHE_MIN_SECONDS && n <= READYZ_CACHE_MAX_SECONDS)) {
    throw new Error(`${READYZ_CACHE_ENV} must be a whole number of seconds between ${READYZ_CACHE_MIN_SECONDS} and ${READYZ_CACHE_MAX_SECONDS}`);
  }
  return n * 1000;
}

export const READINESS_OPTIONS = Symbol('READINESS_OPTIONS');
export interface ReadinessOptions {
  /** How long one dependency probe set is reused (production: readyzCacheMsFromEnv). */
  probeCacheMs: number;
}

/** The API's Redis PING (production: the throttler's client). Rejects when Redis does not answer. */
export const READINESS_REDIS_PING = Symbol('READINESS_REDIS_PING');
export type ReadinessRedisPing = () => Promise<unknown>;

/**
 * The posture monitor's verdict as a health entry: memory only (security-readiness.ts), no database, no Redis. Shared by
 * /readyz and /healthz, so posture drift still turns the container health check unhealthy (security review F1 on #384).
 */
export function securityIndicator(): HealthIndicatorResult {
  return securityReady() ? { security: { status: 'up' } } : { security: { status: 'down', reason: 'security-posture-drift' } };
}

@Injectable()
export class ReadinessService implements OnApplicationBootstrap {
  private readonly logger = new Logger('Readiness');
  private bootComplete = false;
  private last: { at: number; results: HealthIndicatorResult[] } | null = null;
  private inFlight: Promise<HealthIndicatorResult[]> | null = null;

  constructor(
    private readonly db: TypeOrmHealthIndicator,
    private readonly databaseLogin: DatabaseLoginHealthIndicator,
    @Inject(READINESS_REDIS_PING) private readonly redisPing: ReadinessRedisPing,
    @Inject(READINESS_OPTIONS) private readonly options: ReadinessOptions,
    @Optional() private readonly upgrades?: UpgradeStatusService,
  ) {}

  /** Boot: the one upgrade-status read (bounded wait; /readyz stays 503 until it has finished, whatever its result). */
  async onApplicationBootstrap(): Promise<void> {
    if (!this.upgrades) {
      this.bootComplete = true;
      return;
    }
    const first = this.upgrades.refresh().then(
      () => {
        this.bootComplete = true;
      },
      () => {
        this.bootComplete = true; // refresh() never rejects (a failed read is `unknown`); kept for safety
      },
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      first,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          this.logger.warn('the boot upgrade-status read is still running; /readyz reports not ready until it finishes');
          resolve();
        }, READYZ_BOOT_READ_DEADLINE_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /** Every /readyz entry: cached dependency probes plus the in-memory state. Never rejects. */
  async indicators(): Promise<HealthIndicatorResult[]> {
    const dependencies = await this.dependencies();
    const state: HealthIndicatorResult[] = [this.security(), upgradeStatusIndicator(this.upgrades?.cachedStatus()?.state)];
    if (!this.bootComplete) state.push({ ready: { status: 'down', reason: 'starting' } });
    return [...dependencies, ...state];
  }

  private security(): HealthIndicatorResult {
    return securityIndicator();
  }

  /** Cached (probeCacheMs, monotonic clock) and single-flight. */
  private dependencies(): Promise<HealthIndicatorResult[]> {
    if (this.last && performance.now() - this.last.at < this.options.probeCacheMs) return Promise.resolve(this.last.results);
    if (!this.inFlight) {
      this.inFlight = this.probe()
        .then((results) => {
          this.last = { at: performance.now(), results };
          return results;
        })
        .finally(() => {
          this.inFlight = null;
        });
    }
    return this.inFlight;
  }

  private probe(): Promise<HealthIndicatorResult[]> {
    return Promise.all([
      // Terminus' 1 s default is too tight for a managed Postgres (Neon) under normal latency variance: 5 s, as /healthz had.
      settle('database', () => this.db.pingCheck('database', { timeout: 5_000 })),
      settle('databaseLogin', () => this.databaseLogin.isHealthy()),
      settle('redis', async () => {
        await this.redisPing();
        return { redis: { status: 'up' } };
      }, REDIS_DOWN_MESSAGE),
    ]);
  }
}

/** Runs one probe; a throw becomes a fixed-text `down` entry (fail closed, never the error's own text). */
async function settle(key: string, run: () => Promise<HealthIndicatorResult>, message?: string): Promise<HealthIndicatorResult> {
  try {
    return await run();
  } catch {
    return { [key]: message ? { status: 'down', message } : { status: 'down' } };
  }
}
