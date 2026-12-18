import Redis from 'ioredis';

import { QUEUE_PRODUCER_REDIS_OPTIONS } from '../worker-shared/queue-producer-connection';
import { resolveScanPrefix } from '../worker-shared/queue-registry';

/**
 * Perf step 7: a GROWING wait before a refused API start exits.
 *
 * A refused start (a database boot gate, the runtime identity probe, an invalid configuration) exits non-zero, and the
 * container's restart policy starts it again. Docker's own restart delay resets after 10 s of run time and several
 * platforms ignore restart delays altogether, so a fixed 15 s wait meant a restart (and a new round of database
 * connections) every ~15-25 s for as long as the refusal lasted: a scale-to-zero database (Neon) never suspended.
 *
 * The wait is in the PROCESS, before it exits, so it works whatever the platform does with restart delays: the n-th
 * refusal in a row waits min(base × 2^(n−1), cap) seconds (base = CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS, default 15;
 * 0 = no wait, as before; cap 30 min): 15, 30, 60, 120, 240, 480, 960, 1800, 1800, ... The count is kept in Redis (one key
 * per deployment under the scan prefix, `<prefix>:boot-refusal:api`, INCR + EXPIRE), because a restart starts a fresh
 * process and often a fresh container; a successful start deletes it (clearBootRefusals). Redis unreachable: a fixed
 * BOOT_REFUSAL_NO_COUNT_SECONDS (5 min, the Worker's BootRestart wait), never the base (which would restart-storm again).
 *
 * The wait opens NO database connection (Redis only, one fail-fast client closed before the sleep) and holds none: the
 * caller closes everything it opened first. SIGTERM/SIGINT during the wait still exit at once (the early boot signal guard
 * is installed until the HTTP-first shutdown replaces it). Nothing here is ever logged but the delay and the count:
 * never a URL, a key or a value from the environment.
 */
export const BOOT_REFUSAL_DEFAULT_BASE_SECONDS = 15;
export const BOOT_REFUSAL_MAX_BASE_SECONDS = 300;
export const BOOT_REFUSAL_CAP_SECONDS = 1_800;
export const BOOT_REFUSAL_NO_COUNT_SECONDS = 300;
/** The count expires after 2 caps without a refusal (a refusal long after the last one starts again from the base). */
export const BOOT_REFUSAL_COUNT_TTL_SECONDS = 2 * BOOT_REFUSAL_CAP_SECONDS + BOOT_REFUSAL_MAX_BASE_SECONDS;
/** Bound on every Redis step (connect + INCR/EXPIRE, or DEL): the wait decision never hangs on Redis. */
export const BOOT_REFUSAL_REDIS_TIMEOUT_MS = 3_000;

export type BootRefusalProcess = 'api';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS, the base of the ladder: unset/blank = 15; a whole number 0-300; anything else is
 * the default (env validation and api-prestart.sh already refuse a bad value; this only never throws on the refusal path).
 */
export function bootRefusalBaseSeconds(env: Env): number {
  const raw = env.CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS?.trim();
  if (raw === undefined || raw === '') return BOOT_REFUSAL_DEFAULT_BASE_SECONDS;
  if (!/^\d+$/.test(raw)) return BOOT_REFUSAL_DEFAULT_BASE_SECONDS;
  const n = Number(raw);
  return n > BOOT_REFUSAL_MAX_BASE_SECONDS ? BOOT_REFUSAL_DEFAULT_BASE_SECONDS : n;
}

/** The wait of the `count`-th refusal in a row: min(base × 2^(count−1), cap); base 0 = 0; a count that is not a positive integer = 1. */
export function bootRefusalDelaySeconds(count: number, baseSeconds: number, capSeconds: number = BOOT_REFUSAL_CAP_SECONDS): number {
  if (!(baseSeconds > 0)) return 0;
  const n = Number.isInteger(count) && count > 0 ? count : 1;
  // The cap applies long before 2^(n−1) matters; past 32 refusals the factor is simply "more than enough".
  const factor = n > 32 ? Number.POSITIVE_INFINITY : 2 ** (n - 1);
  return Math.min(baseSeconds * factor, Math.max(capSeconds, baseSeconds));
}

/** `<scan prefix>:boot-refusal:<process>`: per deployment, like the scan schedulers (two deployments on one Redis never mix). */
export function bootRefusalKey(env: Env, processName: BootRefusalProcess): string {
  const nodeEnv = env.NODE_ENV?.trim() || 'development';
  return `${resolveScanPrefix(nodeEnv, env.BULLMQ_PREFIX)}:boot-refusal:${processName}`;
}

/** Runs `step` with a hard upper bound; rejects on timeout. */
async function bounded<T>(step: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      step,
      new Promise<never>((_resolve, reject) => {
        // Not unref-ed: the process must stay alive until the step settles or times out, then exit 1 (never exit 0 early).
        timer = setTimeout(() => reject(new Error('timed out')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface BootRefusalRedisClient {
  connect(): Promise<unknown>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  del(key: string): Promise<number>;
  disconnect(): void;
}

/** Test seam: the Redis client factory (default: one fail-fast producer-style client on REDIS_URL, never a blocking one). */
export type BootRefusalRedisFactory = (url: string) => BootRefusalRedisClient;

/**
 * The producer's fail-fast settings (no offline queue, bounded commands, 2 s connect), connected explicitly (lazyConnect:
 * with no offline queue a command sent while still connecting would fail at once) and never reconnecting (one attempt).
 */
const defaultRedisFactory: BootRefusalRedisFactory = (url) => {
  const client = new Redis(url, { ...QUEUE_PRODUCER_REDIS_OPTIONS, lazyConnect: true, retryStrategy: () => null });
  client.on('error', () => undefined); // reported as "could not count", never as an unhandled 'error' event
  return client;
};

export interface BootRefusalOptions {
  env?: Env;
  processName?: BootRefusalProcess;
  redisFactory?: BootRefusalRedisFactory;
  timeoutMs?: number;
}

/**
 * Counts this refusal and returns how long to wait before exiting (seconds) and the count it used (null: Redis could not
 * count it). Never throws.
 */
export async function recordBootRefusal(options: BootRefusalOptions = {}): Promise<{ delaySeconds: number; count: number | null }> {
  const env = options.env ?? process.env;
  const base = bootRefusalBaseSeconds(env);
  if (base === 0) return { delaySeconds: 0, count: null };
  const url = env.REDIS_URL?.trim();
  let client: BootRefusalRedisClient | undefined;
  try {
    if (!url) throw new Error('no REDIS_URL');
    const key = bootRefusalKey(env, options.processName ?? 'api');
    client = (options.redisFactory ?? defaultRedisFactory)(url);
    const timeoutMs = options.timeoutMs ?? BOOT_REFUSAL_REDIS_TIMEOUT_MS;
    await bounded(client.connect(), timeoutMs);
    const count = await bounded(client.incr(key), timeoutMs);
    await bounded(client.expire(key, BOOT_REFUSAL_COUNT_TTL_SECONDS), timeoutMs);
    if (!Number.isInteger(count) || count < 1) throw new Error('unexpected count');
    return { delaySeconds: bootRefusalDelaySeconds(count, base), count };
  } catch {
    return { delaySeconds: Math.max(BOOT_REFUSAL_NO_COUNT_SECONDS, base), count: null };
  } finally {
    try {
      client?.disconnect();
    } catch {
      // closing a client that never connected
    }
  }
}

/** After a successful start: the next refusal starts again from the base. Best effort, bounded, never throws. */
export async function clearBootRefusals(options: BootRefusalOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const url = env.REDIS_URL?.trim();
  if (!url) return;
  let client: BootRefusalRedisClient | undefined;
  try {
    const key = bootRefusalKey(env, options.processName ?? 'api');
    client = (options.redisFactory ?? defaultRedisFactory)(url);
    const timeoutMs = options.timeoutMs ?? BOOT_REFUSAL_REDIS_TIMEOUT_MS;
    await bounded(client.connect(), timeoutMs);
    await bounded(client.del(key), timeoutMs);
  } catch {
    // A stale count only makes the next refusal wait longer; it expires on its own (BOOT_REFUSAL_COUNT_TTL_SECONDS).
  } finally {
    try {
      client?.disconnect();
    } catch {
      // ignore
    }
  }
}

export interface WaitAfterBootRefusalOptions extends BootRefusalOptions {
  log?: (line: string) => void;
  /** Test seam: the sleep (default: a real timer, NOT unref-ed, so the process stays alive for the whole wait). */
  sleep?: (ms: number) => Promise<void>;
  /** Log prefix (e.g. `rab-server` or `api-prestart`). */
  label?: string;
}

/** Counts the refusal, logs the wait (delay and count only) and sleeps it. Resolves when the caller may exit. Never throws. */
export async function waitAfterBootRefusal(options: WaitAfterBootRefusalOptions = {}): Promise<number> {
  const { delaySeconds, count } = await recordBootRefusal(options);
  if (delaySeconds <= 0) return 0;
  const log = options.log ?? ((line: string) => console.error(line)); // eslint-disable-line no-console
  const label = options.label ?? 'rab-server';
  log(
    count === null
      ? `${label}: start refused; waiting ${delaySeconds}s before exiting (growing back-off; the refusal count could not be read from Redis, so the fixed ${BOOT_REFUSAL_NO_COUNT_SECONDS}s applies)`
      : `${label}: start refused (${count} in a row); waiting ${delaySeconds}s before exiting (growing back-off from CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS, at most ${BOOT_REFUSAL_CAP_SECONDS}s; a successful start resets it)`,
  );
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  try {
    await sleep(delaySeconds * 1000);
  } catch {
    // never throws
  }
  return delaySeconds;
}
