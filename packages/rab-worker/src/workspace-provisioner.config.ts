/**
 * The SAFETY SWEEP interval of the Worker's IN-PROCESS workspace provisioning (owner-login architecture, T4; idle-quiet G).
 * Pure: reads only the environment object it is given, opens nothing. Errors name variables, never values.
 *
 *   WORKSPACE_PROVISIONER_INTERVAL_SECONDS  whole seconds, PROVISIONER_INTERVAL_MIN_SECONDS..PROVISIONER_INTERVAL_MAX_SECONDS,
 *   default PROVISIONER_INTERVAL_DEFAULT_SECONDS. Out of range or not a whole number refuses to start (fail closed).
 *
 * Idle-quiet G: provisioning is ON DEMAND. The API wakes the Worker after the commit that creates (or re-requests) a workspace
 * (BullMQ `crewflow-workspace-provisioning`, engine/worker-shared/workspace-provisioning-wake.contract.ts), and this interval
 * is only the safety sweep for a wake that was lost. While a sweep finds nothing pending, the next one is postponed
 * (doubling, up to PROVISIONER_SWEEP_BACKOFF_FACTOR × the interval, never above PROVISIONER_INTERVAL_MAX_SECONDS); any
 * work, wake, failure or refusal returns to the interval. Before G this was a 5..120 s poll (default 60, production 5).
 * The provisioner role of the bundle health check is not evaluated by any committed deployment (worker-bundle-health.cjs),
 * so the longer interval changes no health window; the provisioner's heartbeat key is still written every 15 s.
 *
 * X5.1: the superseded standalone provisioner process (workspace-provisioner.main.ts, nx target `rab-worker:provision`) and
 * its start-up switch (resolveProvisionerConfig: CREWFLOW_PROVISIONER_ENABLED / the legacy HWS_RUNTIME_ENABLED gate) were
 * removed. The Worker always provisions in-process; CREWFLOW_PROVISIONER_* stays refused on the Worker
 * (never-in-runtime-env.ts).
 */

export const PROVISIONER_INTERVAL_DEFAULT_SECONDS = 300;
export const PROVISIONER_INTERVAL_MIN_SECONDS = 5;
export const PROVISIONER_INTERVAL_MAX_SECONDS = 3600;
/** While sweeps find nothing, the delay doubles up to this many intervals (300 s → at most 1 200 s). */
export const PROVISIONER_SWEEP_BACKOFF_FACTOR = 4;

export class ProvisionerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProvisionerConfigError';
  }
}

function parseInterval(env: NodeJS.ProcessEnv, defaultSeconds: number): number {
  const raw = env.WORKSPACE_PROVISIONER_INTERVAL_SECONDS;
  if (raw === undefined || raw.trim() === '') return defaultSeconds;
  const text = raw.trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < PROVISIONER_INTERVAL_MIN_SECONDS || n > PROVISIONER_INTERVAL_MAX_SECONDS) {
    throw new ProvisionerConfigError(
      `WORKSPACE_PROVISIONER_INTERVAL_SECONDS must be a whole number of seconds from ${PROVISIONER_INTERVAL_MIN_SECONDS} to ${PROVISIONER_INTERVAL_MAX_SECONDS}. Refusing to start.`,
    );
  }
  return n;
}

/**
 * Owner-login architecture (T4): the Worker runs workspace provisioning IN-PROCESS, always — it is the only path that builds
 * `createFor` workspaces everywhere and any workspace in production. There is no on/off switch (CREWFLOW_PROVISIONER_* is
 * refused on the Worker); only the safety sweep: WORKSPACE_PROVISIONER_INTERVAL_SECONDS (5..3600, default 300) and its idle
 * backoff ceiling (`maxIntervalMs`). Throws ProvisionerConfigError (names only).
 */
export function resolveInProcessProvisioningInterval(env: NodeJS.ProcessEnv): { intervalSeconds: number; intervalMs: number; maxIntervalMs: number } {
  const intervalSeconds = parseInterval(env, PROVISIONER_INTERVAL_DEFAULT_SECONDS);
  const maxSeconds = Math.max(intervalSeconds, Math.min(intervalSeconds * PROVISIONER_SWEEP_BACKOFF_FACTOR, PROVISIONER_INTERVAL_MAX_SECONDS));
  return { intervalSeconds, intervalMs: intervalSeconds * 1000, maxIntervalMs: maxSeconds * 1000 };
}
