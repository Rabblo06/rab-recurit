import type Redis from 'ioredis';

/**
 * Phase F-5 (owner 2026-01-02 06:20, PR #647 prerequisite): a READ-ONLY report of old-style BullMQ "repeatable job" entries,
 * which bullmq 6 no longer supports. bullmq 6 refuses them: `Queue.getJobSchedulers()` throws "Legacy repeatable job
 * metadata is not supported in BullMQ v6" on an old-shape entry, and a v6 Worker stops re-scheduling one. Crewflow never
 * created any (the code and the git history use only `upsertJobScheduler`), so on a healthy Redis the answer is PASS; this
 * check exists so the owner can prove that on production BEFORE deploying bullmq 6, instead of finding out from a refusal.
 *
 * Where BullMQ keeps them, under `<prefix>:<queue>:` (read from bullmq 5.81.3 `addRepeatableJob-2.lua`,
 * `includes/storeJobScheduler.lua`, `classes/repeat.js`, and bullmq 6.9.13 `classes/job-scheduler.js`, `redis-queue-backend.js`):
 *  - `repeat` (ZSET): ONE set per queue shared by both kinds. Member = the entry's key, score = its next run.
 *  - `repeat:<member>` (HASH): the entry's metadata. A job scheduler (`upsertJobScheduler`, bullmq 5.16+ and 6) ALWAYS
 *    writes the iteration count field `ic`. The legacy `Queue.add(..., { repeat })` flow never does. bullmq 6 tells the two
 *    apart exactly this way (`isJobScheduler` = HEXISTS `repeat:<id>` `ic`), so this check uses the same test.
 * Legacy entries come in two shapes, both reported:
 *  - OLD KEY SHAPE (bullmq <= 3, still accepted by 5): member `name:id:endDate:tz:<cron pattern | every ms>`, often with no
 *    metadata hash at all. This is the shape bullmq 6 throws on.
 *  - NO SCHEDULER METADATA (bullmq 4-5 `Queue.add({ repeat })`): member = an md5 of the options, hash without `ic`.
 *
 * READ-ONLY BY CONSTRUCTION: the Redis handle is typed as exactly SCAN, TYPE, ZSCAN and HEXISTS (all in Redis's `@read`
 * category), so a write cannot even be expressed here; the integration test runs it as an ACL user allowed those four
 * commands and nothing else. It never prints a member, a hash value, a job, or any connection detail: counts, the prefix
 * and the queue name (the part of the key between the prefix and `:repeat`) only.
 */
export type LegacyCheckRedis = Pick<Redis, 'scan' | 'type' | 'zscan' | 'hexists'>;

export interface QueueRepeatReport {
  prefix: string;
  /** The queue segment of the key, or `(unprintable name)` when it has characters outside [A-Za-z0-9._-]. */
  queue: string;
  /** Entries bullmq 6 accepts: job schedulers (metadata hash with `ic`). */
  schedulers: number;
  /** Legacy entries with the old `name:id:endDate:tz:pattern` key shape and no scheduler metadata. */
  legacyKeyShape: number;
  /** Legacy entries without scheduler metadata (`Queue.add({ repeat })`, bullmq 4-5). */
  legacyNoSchedulerMetadata: number;
}

export interface LegacyRepeatableReport {
  prefixes: readonly string[];
  queues: QueueRepeatReport[];
  schedulers: number;
  legacy: number;
}

export const LEGACY_CHECK_SCAN_COUNT = 1000;
export const LEGACY_CHECK_NAME = 'bullmq legacy schedule check';

/**
 * True for the pre-scheduler key shape `name:id:endDate:tz:<suffix>`: at least four colons, an empty or all-digit endDate,
 * and a suffix (everything after the fourth colon) that is a cron pattern (contains a space) or an `every` (all digits).
 * Written from bullmq's documented key format (bullmq is MIT); the unit spec pins it against the shapes bullmq 5 produces.
 */
export function hasLegacyRepeatableKeyShape(member: string): boolean {
  const parts = member.split(':');
  if (parts.length < 5) return false;
  const endDate = parts[2]!;
  if (endDate !== '' && !/^\d+$/.test(endDate)) return false;
  const suffix = parts.slice(4).join(':');
  if (suffix === '') return false;
  return suffix.includes(' ') || /^\d+$/.test(suffix);
}

/** Redis glob-escapes a prefix so `MATCH <prefix>:*:repeat` can only ever match keys that really start with it. */
export function escapeGlob(text: string): string {
  return text.replace(/[\\*?[\]]/g, (c) => `\\${c}`);
}

const PRINTABLE_QUEUE = /^[A-Za-z0-9._-]{1,128}$/;

/** The queue label for a `<prefix>:<queue>:repeat` key; `null` when the key is not one. */
export function queueOfRepeatKey(key: string, prefix: string): string | null {
  const head = `${prefix}:`;
  const tail = ':repeat';
  if (!key.startsWith(head) || !key.endsWith(tail) || key.length <= head.length + tail.length) return null;
  const queue = key.slice(head.length, key.length - tail.length);
  return PRINTABLE_QUEUE.test(queue) ? queue : '(unprintable name)';
}

export class LegacyCheckTimeoutError extends Error {
  constructor(ms: number) {
    super(`${LEGACY_CHECK_NAME}: did not finish within ${Math.round(ms / 1000)} s`);
    this.name = 'LegacyCheckTimeoutError';
  }
}

/**
 * Walks every `<prefix>:*:repeat` sorted set of every given prefix (SCAN + TYPE), then each set's members (ZSCAN), and
 * classifies each member by HEXISTS `<prefix>:<queue>:repeat:<member>` `ic`. Nothing else is read, nothing is written.
 */
export async function findLegacyRepeatables(redis: LegacyCheckRedis, prefixes: readonly string[], deadline?: { at: number; ms: number }): Promise<LegacyRepeatableReport> {
  // Checked before EVERY command: after a timeout the walk stops sending reads (Promise.race alone would not stop it).
  const due = () => {
    if (deadline && Date.now() >= deadline.at) throw new LegacyCheckTimeoutError(deadline.ms);
  };
  const unique = [...new Set(prefixes.filter((p) => p.length > 0))];
  const queues: QueueRepeatReport[] = [];
  for (const prefix of unique) {
    const pattern = `${escapeGlob(prefix)}:*:repeat`;
    const setKeys = new Set<string>();
    let cursor = '0';
    do {
      due();
      const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', LEGACY_CHECK_SCAN_COUNT);
      cursor = next;
      for (const key of batch) setKeys.add(key);
    } while (cursor !== '0');
    for (const key of [...setKeys].sort()) {
      const queue = queueOfRepeatKey(key, prefix);
      if (queue === null) continue;
      due();
      if ((await redis.type(key)) !== 'zset') continue;
      const report: QueueRepeatReport = { prefix, queue, schedulers: 0, legacyKeyShape: 0, legacyNoSchedulerMetadata: 0 };
      const seen = new Set<string>();
      let memberCursor = '0';
      do {
        due();
        const [next, flat] = await redis.zscan(key, memberCursor, 'COUNT', LEGACY_CHECK_SCAN_COUNT);
        memberCursor = next;
        for (let i = 0; i < flat.length; i += 2) {
          const member = flat[i]!;
          if (seen.has(member)) continue; // ZSCAN may return an element more than once
          seen.add(member);
          due();
          if ((await redis.hexists(`${key}:${member}`, 'ic')) === 1) report.schedulers += 1;
          else if (hasLegacyRepeatableKeyShape(member)) report.legacyKeyShape += 1;
          else report.legacyNoSchedulerMetadata += 1;
        }
      } while (memberCursor !== '0');
      queues.push(report);
    }
  }
  const schedulers = queues.reduce((n, q) => n + q.schedulers, 0);
  const legacy = queues.reduce((n, q) => n + q.legacyKeyShape + q.legacyNoSchedulerMetadata, 0);
  return { prefixes: unique, queues, schedulers, legacy };
}

/**
 * The same walk, bounded: rejects with LegacyCheckTimeoutError after `timeoutMs`. The walk itself also stops at the deadline
 * (no further command is sent); only a single read already in flight is abandoned.
 */
export async function findLegacyRepeatablesWithin(redis: LegacyCheckRedis, prefixes: readonly string[], timeoutMs: number): Promise<LegacyRepeatableReport> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LegacyCheckTimeoutError(timeoutMs)), timeoutMs);
    timer.unref?.();
  });
  try {
    const walk = findLegacyRepeatables(redis, prefixes, { at: Date.now() + timeoutMs, ms: timeoutMs });
    walk.catch(() => undefined); // after the race is lost, the walk's own late rejection is not unhandled
    return await Promise.race([walk, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One line per queue holding any repeat entry (counts only). */
export function formatQueueLines(report: LegacyRepeatableReport): string[] {
  return report.queues.map(
    (q) =>
      `${LEGACY_CHECK_NAME}: ${q.prefix} ${q.queue}: ${q.schedulers} job scheduler(s), ${q.legacyKeyShape + q.legacyNoSchedulerMetadata} legacy` +
      (q.legacyKeyShape + q.legacyNoSchedulerMetadata > 0 ? ` (${q.legacyKeyShape} old key shape, ${q.legacyNoSchedulerMetadata} without scheduler metadata)` : ''),
  );
}

/** The one-line verdict: `PASS ...` or `FOUND ...`. Counts, prefixes and queue names only. */
export function formatVerdict(report: LegacyRepeatableReport): string {
  const where = `prefixes ${report.prefixes.join(', ') || '(none)'}; ${report.queues.length} repeat set(s) scanned`;
  if (report.legacy === 0) {
    return `${LEGACY_CHECK_NAME}: PASS - no legacy repeatable-job entries; ${report.schedulers} job scheduler(s), all bullmq 6 compatible (${where})`;
  }
  const affected = report.queues
    .filter((q) => q.legacyKeyShape + q.legacyNoSchedulerMetadata > 0)
    .map((q) => `${q.prefix} ${q.queue} ${q.legacyKeyShape + q.legacyNoSchedulerMetadata}`)
    .join(', ');
  return (
    `${LEGACY_CHECK_NAME}: FOUND ${report.legacy} legacy repeatable-job entr${report.legacy === 1 ? 'y' : 'ies'} that bullmq 6 refuses (${affected}); ` +
    `${report.schedulers} job scheduler(s) OK (${where}). Do not deploy bullmq 6 until the owner decides what to do with them (DIGITALOCEAN.md section 8.1)`
  );
}

/** The Worker's start-up report is bounded tighter than the operator command: it must never hold the boot. */
export const LEGACY_CHECK_BOOT_TIMEOUT_MS = 10_000;

/**
 * The Worker's one-line start-up report (bullmq scheduler modes), logged BEFORE the scheduler starts, so that if bullmq 6
 * then refuses a legacy entry the log already says why. REPORT ONLY: it never throws, never refuses, never changes what
 * happens next (the fail-closed behaviour stays bullmq's and the preflight's). PASS → log; FOUND / incomplete → warn.
 */
export async function logLegacyRepeatableReport(
  redis: LegacyCheckRedis,
  prefixes: readonly string[],
  logger: { log(message: string): void; warn(message: string): void },
  mask: (text: string) => string,
  timeoutMs: number = LEGACY_CHECK_BOOT_TIMEOUT_MS,
): Promise<LegacyRepeatableReport | null> {
  try {
    const report = await findLegacyRepeatablesWithin(redis, prefixes, timeoutMs);
    if (report.legacy === 0) logger.log(formatVerdict(report));
    else logger.warn(formatVerdict(report));
    return report;
  } catch (error) {
    logger.warn(`${LEGACY_CHECK_NAME}: could not complete (${mask(error instanceof Error ? error.message : 'unknown error')}); run packages/rab-worker/dist/tools/check-bullmq-legacy-schedules.js`);
    return null;
  }
}
