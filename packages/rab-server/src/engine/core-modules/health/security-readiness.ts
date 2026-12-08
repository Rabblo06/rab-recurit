import type { DataSource } from 'typeorm';

import { isPgProductionEnvironment } from '../../../database/postgres/pg-config';
import { SEMANTIC_MONITOR_MIN_INTERVAL_MS, SemanticPostureMonitor } from '../../../database/posture-drift/semantic-posture-monitor';
import type { SemanticPosture } from '../../../database/posture-drift/semantic-posture';
import { createSecurityAuditSink, securityAuditSinkConfig, SecurityAuditSink } from '../audit-sink/security-audit-sink';

/**
 * Owner-login architecture (M0 §6.4 controls 4 and 5; Agent 3's pieces, wired by the API and the Worker): the security
 * readiness flag. Process-wide, no I/O. `securityReady()` is true until a registered provider says otherwise; the API's
 * /readyz reports it (ReadinessController; /healthz is process-alive only), the Worker exits on it (its restart then meets
 * the boot refusal).
 */
const providers: Array<() => boolean> = [];

export function registerSecurityReadiness(provider: () => boolean): void {
  providers.push(provider);
}

export function securityReady(): boolean {
  return providers.every((ready) => {
    try {
      return ready();
    } catch {
      return false; // a provider that throws is not ready (fail closed)
    }
  });
}

/** Test seam only. */
export function resetSecurityReadinessForTests(): void {
  providers.length = 0;
}

export const POSTURE_MONITOR_INTERVAL_ENV = 'SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES';

/**
 * The running posture check's interval from SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES (whole minutes; unset = the monitor's
 * 30-minute default). Not a whole number of minutes (1-1440) refuses to start (fail closed). Below 15 it is raised to 15 by
 * the monitor (semanticMonitorIntervalMs), said once here.
 */
export function postureMonitorIntervalMsFromEnv(env: Record<string, string | undefined>, log?: (line: string) => void): number | undefined {
  const raw = env[POSTURE_MONITOR_INTERVAL_ENV]?.trim();
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d{1,4}$/.test(raw) || Number(raw) < 1 || Number(raw) > 1440) {
    throw new Error(`${POSTURE_MONITOR_INTERVAL_ENV} must be a whole number of minutes between 1 and 1440`);
  }
  const ms = Number(raw) * 60_000;
  if (ms < SEMANTIC_MONITOR_MIN_INTERVAL_MS) {
    log?.(`[posture-monitor] ${POSTURE_MONITOR_INTERVAL_ENV}=${raw} is below the 15-minute floor; the running check uses 15 minutes`);
  }
  return ms;
}

export interface SecurityPostureMonitoring {
  sink: SecurityAuditSink;
  monitor: SemanticPostureMonitor | null;
  stop(): void;
}

/**
 * Starts, after the boot gates passed: the external security audit sink (securityAuditSinkConfig: fail closed — an invalid
 * configuration throws, and production refuses `none`), and the semantic posture monitor seeded with the boot gate's
 * baseline (database-boot-gates.ts `semanticBaseline`), on sessions of the process's own login from `dataSource`, with its
 * `ready()` registered as security readiness. No baseline (a gate that did not read one) → no monitor, said once.
 */
export function startSecurityPostureMonitoring(input: {
  dataSource: DataSource;
  baseline: SemanticPosture | undefined;
  processLabel: string;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  intervalMs?: number;
}): SecurityPostureMonitoring {
  const log = input.log ?? ((line: string) => console.error(line)); // eslint-disable-line no-console
  const sink = createSecurityAuditSink(securityAuditSinkConfig(input.env ?? process.env), { log });
  // Read before the baseline check so a bad value refuses to start even when no monitor runs (fail closed).
  const intervalMs = input.intervalMs ?? postureMonitorIntervalMsFromEnv(input.env ?? process.env, log);
  if (!input.baseline) {
    log(`[posture-monitor] WARNING ${input.processLabel}: no boot posture baseline was read, so the semantic posture monitor is not running`);
    return { sink, monitor: null, stop: () => undefined };
  }
  const monitor = new SemanticPostureMonitor({
    baseline: input.baseline,
    processLabel: input.processLabel,
    sink,
    log,
    intervalMs, // clamped to >= 15 min by the monitor (semanticMonitorIntervalMs)
    // Production (the connection factory's own rule): a later ALTER DATABASE ... OWNER TO the login is a role problem too.
    production: isPgProductionEnvironment(input.env ?? process.env),
    session: async () => {
      const runner = input.dataSource.createQueryRunner();
      await runner.connect();
      return {
        query: (sql: string, params?: unknown[]) => runner.query(sql, params) as Promise<Array<Record<string, unknown>>>,
        release: () => runner.release(),
      };
    },
  });
  registerSecurityReadiness(() => monitor.ready());
  monitor.start();
  return { sink, monitor, stop: () => monitor.stop() };
}
