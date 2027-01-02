import Redis from 'ioredis';

import { LEGACY_BULL_PREFIX, resolveScanPrefix } from '../core/scheduler/queue-registry';
import { findLegacyRepeatablesWithin, formatQueueLines, formatVerdict, LEGACY_CHECK_NAME } from '../core/scheduler/legacy-repeatable-check';
import { maskRedisSecrets, queueRedisUrl } from '@rab/server/engine/worker-shared/redis-connection-profiles';

/**
 * Operator command (Phase F-5, READ-ONLY): before deploying bullmq 6 (PR #647), prove the queue Redis holds no old-style
 * repeatable-job entry that bullmq 6 refuses. Run it with the NEW image before `up -d` (DIGITALOCEAN.md section 8.1):
 *
 *   $C run --rm --no-deps rab-api node packages/rab-worker/dist/tools/check-bullmq-legacy-schedules.js
 *
 * (rab-api, as every owner one-off: rab-worker's worker-start.sh refuses any argument.)
 *
 * It reads REDIS_QUEUE_URL (else REDIS_URL), NODE_ENV and BULLMQ_PREFIX from the container's environment and checks both
 * BullMQ prefixes Crewflow uses: `bull` (rab-email, rab-push, rab-shift-statements, rab-ai, the timer-trigger and audit
 * queues) and the scan prefix (`crewflow:<NODE_ENV>:bull` unless BULLMQ_PREFIX is set). Commands sent: SCAN, TYPE, ZSCAN,
 * HEXISTS, nothing else (no ready-check INFO, no CLIENT SETINFO / SETNAME). It deletes nothing, changes nothing, and prints
 * counts, prefixes and queue names only: never a key's value, a job, the Redis URL or a password.
 *
 * Exit codes: 0 PASS, 2 FOUND (legacy entries present: do not deploy bullmq 6), 1 the check could not run (Redis error or
 * timeout), 64 configuration (no Redis URL, or an invalid BULLMQ_PREFIX).
 */
export const CHECK_EXIT = Object.freeze({ pass: 0, failed: 1, found: 2, config: 64 } as const);
export const CHECK_TIMEOUT_MS = 120_000;

export interface CheckDeps {
  env: Record<string, string | undefined>;
  connect: (redisUrl: string) => Redis;
  out: (line: string) => void;
  err: (line: string) => void;
  timeoutMs?: number;
  /** Test seam only (the integration spec's random prefixes): replaces `bull` + the scan prefix. Never set by the command. */
  prefixes?: readonly string[];
}

/** The connection options: fail fast, no ready check (it would send INFO), no client info (CLIENT SETINFO), no retries. */
export const CHECK_REDIS_OPTIONS = Object.freeze({
  lazyConnect: true,
  enableReadyCheck: false,
  disableClientInfo: true,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 10_000,
  retryStrategy: () => null,
});

export async function runLegacyScheduleCheck(deps: CheckDeps): Promise<number> {
  const redisUrl = queueRedisUrl(deps.env);
  if (!redisUrl) {
    deps.err(`${LEGACY_CHECK_NAME}: REDIS_URL (or REDIS_QUEUE_URL) is required`);
    return CHECK_EXIT.config;
  }
  let scanPrefix: string;
  try {
    scanPrefix = resolveScanPrefix(deps.env.NODE_ENV ?? 'development', deps.env.BULLMQ_PREFIX);
  } catch (error) {
    deps.err(`${LEGACY_CHECK_NAME}: ${error instanceof Error ? error.message : 'invalid BULLMQ_PREFIX'}`);
    return CHECK_EXIT.config;
  }
  const redis = deps.connect(redisUrl);
  redis.on('error', () => undefined); // the failure is reported once, below, masked
  try {
    await redis.connect();
    const report = await findLegacyRepeatablesWithin(redis, deps.prefixes ?? [LEGACY_BULL_PREFIX, scanPrefix], deps.timeoutMs ?? CHECK_TIMEOUT_MS);
    for (const line of formatQueueLines(report)) deps.out(line);
    deps.out(formatVerdict(report));
    return report.legacy === 0 ? CHECK_EXIT.pass : CHECK_EXIT.found;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    deps.err(`${LEGACY_CHECK_NAME}: could not complete: ${maskRedisSecrets(reason, [deps.env.REDIS_URL, deps.env.REDIS_QUEUE_URL])}`);
    return CHECK_EXIT.failed;
  } finally {
    redis.disconnect();
  }
}

if (require.main === module) {
  runLegacyScheduleCheck({
    env: process.env,
    connect: (url) => new Redis(url, { ...CHECK_REDIS_OPTIONS, disableClientInfo: true }), // R7: no CLIENT SETINFO (spelled out for redis-client-info.spec)
    // eslint-disable-next-line no-console
    out: (line) => console.log(line),
    // eslint-disable-next-line no-console
    err: (line) => console.error(line),
  }).then(
    (code) => process.exit(code),
    () => {
      // eslint-disable-next-line no-console
      console.error(`${LEGACY_CHECK_NAME}: failed`);
      process.exit(CHECK_EXIT.failed);
    },
  );
}
