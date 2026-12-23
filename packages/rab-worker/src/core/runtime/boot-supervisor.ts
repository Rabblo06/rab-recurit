import * as fs from 'node:fs';

/**
 * Idle-quiet D: the Worker's start-up no longer exits on a database or Redis outage, and no longer restart-loops on a refusal.
 *
 * Why: a Worker that exits on every boot failure is restarted by its container's restart policy. Docker's restart backoff
 * (100 ms, doubling, capped at 60 s) resets once a container has run for 10 s, so a Worker that fails within seconds settles at
 * one restart a minute, and a Worker that fails after more than 10 s restarts at once, forever. Each restart re-ran the whole
 * start-up against the database: the identity probe, the schema wait, the boot gates with their semantic-posture read, the
 * session-affinity probe. A database that should scale to zero at idle never did.
 *
 * Two outcomes, decided by `classifyBootFailure`:
 *   - TRANSIENT (the database or Redis is not reachable yet: connection refused/reset/timed out, DNS, 57P01/57P02/57P03,
 *     53300, the 08xxx connection class, a Neon proxy "quota exceeded" or "compute node" error, a Redis LOADING/closed
 *     connection; migrations still pending because the API has not finished migrating; for the identity step only, a
 *     crewflow_owner login refused with 28P01 after the owner-password wait, i.e. db-setup has not stored the password yet):
 *     only the step that failed is retried, in this process, with backoff from 1 s doubling to 60 s, forever, with ONE log
 *     line per attempt. The steps that already passed are not re-run.
 *   - REFUSAL (everything else: a deployment-identity mismatch, posture drift, a forbidden variable, a bad configuration, a
 *     schema refusal, an unknown error): never retried. ONE line is logged, every resource the start-up had opened is
 *     closed (so nothing can fetch or run a job), and the process stays up, idle, until an operator restarts it. It does not
 *     exit, so the restart policy never re-runs the start-up and its database checks every minute.
 *
 * In both states the Worker is UNHEALTHY and processes nothing: the per-instance heartbeat file the container health check
 * reads (instance-heartbeat.ts, worker-bundle-health.cjs) is only written once the start-up has completed, and the hold
 * removes it. No log line carries a URL, host, password or driver message: only a step name and an error code or class.
 */

export const BOOT_RETRY_INITIAL_MS = 1_000;
export const BOOT_RETRY_MAX_MS = 60_000;
/** How long the hold waits for the start-up's resources to close before it gives up and exits non-zero (fail closed). */
export const REFUSAL_RELEASE_TIMEOUT_MS = 15_000;

export type BootFailureKind = 'transient' | 'refusal';

/** Node socket / DNS errors: the peer is not reachable (yet). */
const TRANSIENT_NODE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
]);

/**
 * PostgreSQL SQLSTATEs that mean "not reachable now": admin/crash shutdown and cannot_connect_now (57P01/57P02/57P03),
 * too_many_connections (53300), and the connection_exception class. The same list the boot gates' own retry uses
 * (database-boot-gate-rules.ts isDatabaseUnreachable), so the two can never disagree about what a transient failure is.
 */
const TRANSIENT_SQLSTATES = new Set(['57P01', '57P02', '57P03', '53300', '08000', '08001', '08003', '08004', '08006']);

/**
 * Messages of errors that carry no usable code. pg driver: a connection that dropped or never completed. Neon's proxy
 * (SQLSTATE XX000): "Your project has exceeded the data transfer quota", "... the compute time quota", "Couldn't connect to
 * compute node". ioredis: a closed or not-yet-writable connection, a command timeout, and the server replies a Redis sends
 * while it loads its data set or fails over.
 */
const TRANSIENT_MESSAGES = [
  /Connection terminated/i,
  /timeout expired/i,
  /timeout exceeded when trying to connect/i,
  /exceeded the [a-z ]*quota/i,
  /couldn'?t connect to compute node/i,
  /compute (node )?is (starting|suspended|unavailable)/i,
  /Connection is closed/i,
  /Stream isn'?t writeable/i,
  /Command timed out/i,
  /^(LOADING|BUSY|MASTERDOWN|TRYAGAIN|CLUSTERDOWN)\b/,
];

/**
 * Named errors that wrap a CONNECT-phase driver code in `driverCode` (the message is sanitised and says only "driver code
 * X"). Their other instances (no driverCode) are decisions and stay refusals: RuntimeDbError's identity mismatch or
 * forbidden variable, PgSessionProbeError's "not session-stable".
 */
const CONNECT_PHASE_WRAPPERS = new Set(['RuntimeDbError', 'PgSessionProbeError']);

/**
 * Named refusal errors: never transient, whatever their message says. Listed so a future message that happens to contain
 * "Connection terminated" can never turn a security refusal into a retry.
 */
const REFUSAL_NAMES = new Set([
  'HwsStartupError',
  'PgConfigError',
  'DeploymentIdentityError',
  'SemanticPostureError',
  'SchemaCompatibilityError',
  'SchemaWaitConfigError',
  // BUG-020: the bounded empty-database wait ended (schema-wait.ts); its message already carries its own prefix.
  'EmptyDatabaseWaitExpiredError',
  'RuntimeIsolationError',
  'WatchdogConfigError',
  'DispatchConfigError',
  'TimerTriggerConfigError',
  'InviteAutoDeleteConfigError',
  'ProvisionerConfigError',
  'ProvisioningIdentityError',
  'PdfNativeMemoryBudgetError',
  'WorkerShutdownTimeoutError',
  'ProcessorRegistrationError',
  'RedisPreflightError',
  'BootRefusal',
  'BootRestart',
]);

/** Redis replies that are decisions, not outages: authentication and permission. */
const REDIS_REFUSAL_MESSAGES = [/^NOAUTH\b/, /^WRONGPASS\b/, /^NOPERM\b/];

function isTransientCode(code: unknown): boolean {
  return typeof code === 'string' && (TRANSIENT_NODE_CODES.has(code) || TRANSIENT_SQLSTATES.has(code));
}

/**
 * Transient or refusal. Fail closed: anything not positively recognised as "the database or Redis is not reachable (yet)" is
 * a refusal.
 */
export function classifyBootFailure(error: unknown, depth = 0): BootFailureKind {
  if (!error || typeof error !== 'object' || depth > 4) return 'refusal';
  const e = error as { name?: unknown; code?: unknown; driverCode?: unknown; message?: unknown; driverError?: unknown; errors?: unknown };
  const name = typeof e.name === 'string' ? e.name : '';
  if (REFUSAL_NAMES.has(name)) return 'refusal';
  // The migration that the API's start / the release step runs has not finished: pending only (schema-wait.ts).
  if (name === 'SchemaPendingTimeoutError') return 'transient';
  if (name === 'DatabaseBootGateError') {
    // Only DatabaseUnreachableBootGateError (the gates' own retry found the database unreachable) carries a driver code;
    // every gate decision (identity, FORCE RLS, posture, schema, TLS, role, configuration) has none and is final.
    return (error as { gate?: unknown }).gate === 'connect' && typeof e.driverCode === 'string' ? 'transient' : 'refusal';
  }
  if (CONNECT_PHASE_WRAPPERS.has(name)) {
    // Connect phase only. XX000 is what Neon's proxy sends for a refused connection (quota exceeded, compute not available);
    // at this point nothing has been read from the database, so no decision can hide behind it.
    return isTransientCode(e.driverCode) || e.driverCode === 'XX000' ? 'transient' : 'refusal';
  }
  const message = typeof e.message === 'string' ? e.message : '';
  if (REDIS_REFUSAL_MESSAGES.some((re) => re.test(message))) return 'refusal';
  if (isTransientCode(e.code)) return 'transient';
  if (name === 'MaxRetriesPerRequestError') return 'transient';
  if (TRANSIENT_MESSAGES.some((re) => re.test(message))) return 'transient';
  // TypeORM's QueryFailedError keeps the pg error in driverError; Node's happy-eyeballs connect throws an AggregateError.
  if (e.driverError && classifyBootFailure(e.driverError, depth + 1) === 'transient') return 'transient';
  if (Array.isArray(e.errors) && e.errors.length > 0 && e.errors.every((inner) => classifyBootFailure(inner, depth + 1) === 'transient')) {
    return 'transient';
  }
  return 'refusal';
}

/** A code or class for the log line: never the message (a pg/ioredis message can name a host and port). */
export function describeBootFailure(error: unknown): string {
  const e = (error ?? {}) as { name?: unknown; code?: unknown; driverCode?: unknown };
  const code = typeof e.driverCode === 'string' ? e.driverCode : typeof e.code === 'string' ? e.code : undefined;
  const name = typeof e.name === 'string' && e.name !== 'Error' ? e.name : undefined;
  return [name, code ? `code ${code}` : undefined].filter(Boolean).join(' ') || 'unknown error';
}

/** A long, fixed wait for failures that need a person or another service rather than the network (a 28P01 login). */
export interface SlowBootWait {
  when: (error: unknown) => boolean;
  /** What the log line calls it, e.g. "crewflow_owner login refused". */
  reason: string;
  delayMs: number;
}

export interface BootRetryDeps {
  /**
   * Step-specific failures that are also waited for, at their own fixed delay (security review F6 of #383: the identity step's
   * 28P01, 5 min, so a password db-setup has not stored yet neither refuses nor keeps the database awake every minute).
   */
  slow?: SlowBootWait;
  /** True once the Worker is held (a refusal elsewhere, posture drift during start-up): the step stops at once. */
  stopped?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  initialMs?: number;
  maxMs?: number;
}

/** The identity step's 28P01 wait after the owner-password wait's own bound (security review F6 of #383). */
export const OWNER_LOGIN_RETRY_MS = 300_000;

/**
 * Runs one start-up step; on a TRANSIENT failure waits (1 s, 2 s, 4 s ... 60 s, then 60 s forever) and runs THAT step again,
 * logging one line per attempt. A `slow` failure waits its own fixed delay. A refusal is rethrown at once, unchanged. Steps
 * that already passed are never re-run. Once `stopped()` is true it throws BootRefusal (already handled by the hold).
 */
export async function retryTransientBootStep<T>(step: string, run: () => Promise<T>, deps: BootRetryDeps = {}): Promise<T> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // eslint-disable-next-line no-console
  const log = deps.log ?? ((line: string) => console.warn(line));
  const maxMs = deps.maxMs ?? BOOT_RETRY_MAX_MS;
  const stopped = deps.stopped ?? (() => false);
  let delay = deps.initialMs ?? BOOT_RETRY_INITIAL_MS;
  for (let attempt = 1; ; attempt += 1) {
    if (stopped()) throw new BootRefusal(null);
    try {
      return await run();
    } catch (error) {
      if (stopped()) throw new BootRefusal(error);
      const slow = deps.slow?.when(error) ? deps.slow : null;
      if (!slow && classifyBootFailure(error) !== 'transient') throw error;
      const wait = slow ? slow.delayMs : delay;
      log(
        `[worker-boot] ${step}: ${slow ? slow.reason : 'not reachable'} (${describeBootFailure(error)}), attempt ${attempt}; retrying in ${Math.round(wait / 1000)} s. ` +
          'The Worker stays up and unhealthy and runs no job until this step succeeds.',
      );
      await sleep(wait);
      if (!slow) delay = Math.min(delay * 2, maxMs);
    }
  }
}

/** The part of an ioredis client the Redis probe uses. */
export interface RedisProbeClient {
  on(event: 'error', listener: (error: Error) => void): unknown;
  connect(): Promise<unknown>;
  ping(): Promise<unknown>;
  disconnect(): void;
}

/**
 * One Redis reachability check on a short-lived, fail-fast client (main.ts: lazyConnect, no offline queue, no reconnect of
 * its own, 2 s connect / 3 s command timeouts): connect, PING, disconnect. Rejects at once when Redis is down, so
 * `retryTransientBootStep` owns the backoff. A NOAUTH / WRONGPASS reply rejects too and is a refusal.
 */
export async function probeRedisOnce(createClient: () => RedisProbeClient): Promise<void> {
  const client = createClient();
  client.on('error', () => undefined); // reported through the rejected connect / ping, never as an unhandled 'error' event
  try {
    await client.connect();
    await client.ping();
  } finally {
    client.disconnect();
  }
}

/** Thrown by main.ts refuseStartup so every boot path, sync or async, unwinds to the hold. The refusal is already logged. */
export class BootRefusal extends Error {
  constructor(readonly original: unknown) {
    super('the Worker refused to start');
    this.name = 'BootRefusal';
  }
}

/**
 * Thrown when a transient failure hit a step whose partial state cannot be cleaned up in-process (Nest's application context:
 * providers of a failed attempt are unreachable). The Worker holds (unhealthy, idle, everything closed) and EXITS after
 * BOOT_RESTART_DELAY_MS, so the restart policy starts a fresh process, whose earlier steps wait in-process for the database.
 * At most one restart per delay (security review F3 of #383).
 */
export class BootRestart extends Error {
  constructor(readonly original: unknown) {
    super('the Worker restarts after a delay');
    this.name = 'BootRestart';
  }
}

export const BOOT_RESTART_DELAY_MS = 300_000;

/** The part of a BullMQ Worker the gated start uses. */
export interface GatedWorker {
  run(): Promise<unknown>;
}

/**
 * Security review F1 of #383: every consumer and scan Worker is created STOPPED (BullMQ `autorun: false`) and started here,
 * after the LAST start-up gate passed. Never while held: a refusal or posture drift during the start-up means no Worker ever
 * runs. Returns the number started.
 */
export function startGatedWorkers(workers: readonly GatedWorker[], options: { held: () => boolean; onError: (error: unknown) => void }): number {
  if (options.held()) return 0;
  for (const worker of workers) {
    worker.run().catch((error: unknown) => options.onError(error));
  }
  return workers.length;
}

export interface RefusalHoldDeps {
  log?: (line: string) => void;
  exit?: (code: number) => never;
  /** Keeps the process alive while held (default: a long, ref'd interval that does nothing). */
  keepAlive?: () => void;
  /** Schedules the delayed exit of a BootRestart hold (default: setTimeout). */
  schedule?: (fn: () => void, ms: number) => void;
  releaseTimeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export interface RefusalCloseOptions {
  /**
   * Security review F2 of #383: a closer that stops job processing (BullMQ consumers, scan Workers, job runtimes). All of
   * them start FIRST, in parallel, before any other resource is closed.
   */
  stopsJobs?: boolean;
}

export interface RefusalHold {
  /**
   * Registers a resource to close if the start-up is refused after it was opened. Job stoppers first, the rest in reverse.
   * Once the hold has begun, the resource is closed at once instead.
   */
  onRefusal(close: () => unknown, options?: RefusalCloseOptions): void;
  /**
   * Logs `line` (once), closes every registered resource, removes the heartbeat file and stays up. Never resolves. With
   * `exitAfterMs` (BootRestart) it exits 1 after that delay instead of idling forever.
   */
  hold(line: string | null, options?: { exitAfterMs?: number }): Promise<never>;
  readonly held: boolean;
}

/**
 * The refusal state. Logs exactly one line, then stops every job processor first (consumers, scan Workers, runtimes, in
 * parallel) and only then closes the other resources (database pools, Redis connections) in reverse order, so nothing can
 * fetch or run a job. If they cannot all be closed within the bound, it exits non-zero instead (fail closed: an unhealthy
 * Worker must never process a job). Then it removes the per-instance heartbeat file (the health check reports unhealthy at
 * once) and keeps the process alive, idle: no timer touches the database or Redis. SIGTERM/SIGINT still stop it (the early
 * boot signal guard is never released in this state). `held` is true from the first call, before anything is closed.
 */
export function createRefusalHold(deps: RefusalHoldDeps = {}): RefusalHold {
  // eslint-disable-next-line no-console
  const log = deps.log ?? ((line: string) => console.error(line));
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const keepAlive = deps.keepAlive ?? (() => void setInterval(() => undefined, 1 << 30));
  const schedule = deps.schedule ?? ((fn: () => void, ms: number) => void setTimeout(fn, ms));
  const releaseTimeoutMs = deps.releaseTimeoutMs ?? REFUSAL_RELEASE_TIMEOUT_MS;
  const env = deps.env ?? process.env;
  const jobStoppers: Array<() => unknown> = [];
  const closers: Array<() => unknown> = [];
  let holding: Promise<never> | null = null;

  const attempt = async (close: () => unknown): Promise<boolean> => {
    try {
      await close();
      return true;
    } catch {
      return false;
    }
  };
  const releaseAll = async (): Promise<boolean> => {
    // Every job stopper starts now, synchronously, in parallel: no consumer waits behind a slow pool or Redis close.
    const stopped = await Promise.all(jobStoppers.map(attempt));
    let ok = stopped.every(Boolean);
    for (const close of [...closers].reverse()) ok = (await attempt(close)) && ok;
    return ok;
  };

  // A resource registered after the hold began (a step that was still finishing when another refused) is closed at once,
  // under the same bound, never parked in a list that already ran. If it cannot be closed: exit, as for the others.
  const closeLate = async (close: () => unknown): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const closed = await Promise.race([
      attempt(close),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), releaseTimeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!closed) {
      log('[worker-boot] refused, and a resource opened during the refusal could not be closed: exiting so no job can run');
      exit(1);
    }
  };

  return {
    onRefusal(close, options = {}) {
      if (holding) {
        void closeLate(close).catch(() => undefined);
        return;
      }
      (options.stopsJobs ? jobStoppers : closers).push(close);
    },
    get held() {
      return holding !== null;
    },
    hold(line, options = {}) {
      if (holding) return holding;
      holding = (async (): Promise<never> => {
        if (line) log(line);
        let timer: NodeJS.Timeout | undefined;
        const released = await Promise.race([
          releaseAll(),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), releaseTimeoutMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (!released) {
          log('[worker-boot] refused, and the resources the start-up had opened could not all be closed: exiting so no job can run');
          return exit(1);
        }
        // After the closers: nothing can write the heartbeat any more (security review F5 of #383).
        const healthFile = env.CREWFLOW_INSTANCE_HEALTH_FILE?.trim();
        if (healthFile) {
          try {
            fs.rmSync(healthFile, { force: true });
          } catch {
            // A heartbeat that is left behind goes stale within 45 s, which the health check also reports as unhealthy.
          }
        }
        keepAlive();
        if (options.exitAfterMs !== undefined) schedule(() => exit(1), options.exitAfterMs);
        return new Promise<never>(() => undefined);
      })();
      return holding;
    },
  };
}
