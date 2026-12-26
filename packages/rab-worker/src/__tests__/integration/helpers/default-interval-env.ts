import { WORKER_SCAN_INTERVAL_SETTINGS } from '@rab/server/engine/core-modules/environment/worker-scan-intervals';

/**
 * Phase A pa-intervals: an `EnvironmentService`-shaped stub holding every scan-interval setting at its real default
 * (the `WORKER_<JOB>_INTERVAL_SECONDS` keys from worker-scan-intervals.ts + LOGIN_HANDOFF_CLEANUP_INTERVAL_MINUTES at its
 * environment-variables.ts default 15, + D-Q2's AI_STALE_TURN_SWEEP_INTERVAL_MINUTES = 5; idle-quiet E removed the outbox and
 * AI retention minutes keys — those are steps of the daily retention scan now). `overrides` replaces individual keys. Unknown keys read as
 * undefined, so resolveIntervalMs fails closed on anything not provided here.
 */
export function defaultIntervalEnv(overrides: Record<string, number | boolean | string | undefined> = {}): { get: (key: string) => never } {
  const values: Record<string, unknown> = {
    ...Object.fromEntries(Object.entries(WORKER_SCAN_INTERVAL_SETTINGS).map(([key, s]) => [key, s.defaultSeconds])),
    LOGIN_HANDOFF_CLEANUP_INTERVAL_MINUTES: 15,
    // Phase D-Q2: the AI stale-turn sweep's minutes key at its default.
    AI_STALE_TURN_SWEEP_INTERVAL_MINUTES: 5,
    ...overrides,
  };
  return { get: (key: string) => values[key] as never };
}
