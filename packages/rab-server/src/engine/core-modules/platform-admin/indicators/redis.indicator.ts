import type { AdminHealthCard, AdminHealthFact, AdminHealthStatus } from '../admin-health.service';
import type { HealthRedisReader } from './health-redis-reader';
import { formatBytes, parseRedisMemoryInfo, readRedisInfoInteger, readRedisInfoToken } from './parse-redis-info.util';

/**
 * Phase X Part 2, X2.4 — the Redis indicator. Twenty: `admin-panel/indicators/redis.health.ts:26-99` (`INFO` and
 * `INFO memory`: version, used/peak memory; up whenever Redis answers) with the memory read the way
 * `message-queue/utils/parse-redis-memory-info.util.ts` reads it (used_memory against maxmemory).
 *
 * Step 6 (owner's Redis brief §2: "watch used_memory, used_memory_rss, evicted_keys, rejected_connections, command errors
 * ... confirm aof_enabled, aof_last_write_status, maxmemory and maxmemory_policy"): four read-only commands, `INFO server`,
 * `INFO memory`, `INFO stats` and `INFO persistence`, nothing else. Numbers and allowlisted tokens only. The card warns
 * (never more) when Redis has evicted keys, refused connections, runs an evicting policy, or reports a failed AOF write:
 * each means jobs, locks or rate-limit state may already have been lost or refused. Owner decision 5e: memory at 70 % of maxmemory warns and
 * at 90 % makes the card degraded (redisMemoryAlert): with noeviction Redis refuses writes at the limit. The admin report is cached for 10 s in
 * process (admin-health.service.ts), so this adds no per-request load.
 *
 * When REDIS_QUEUE_URL splits the queue Redis off, the same figures for the queue Redis are appended as "Queue Redis ..."
 * facts and the card takes the worse of the two statuses.
 *
 * The existing Crewflow "no password set" warning is kept unchanged (it comes from the URL, which is never printed).
 */
export interface RedisHealthFigures {
  version: string;
  latencyMs: number;
  usedMemoryBytes: number | undefined;
  maxMemoryBytes: number | undefined;
  peakBytes: number | undefined;
  rssBytes: number | undefined;
  policy: string | undefined;
  evictedKeys: number | undefined;
  rejectedConnections: number | undefined;
  errorReplies: number | undefined;
  aofEnabled: boolean | undefined;
  aofLastWriteStatus: string | undefined;
}

export async function readRedisHealthFigures(client: HealthRedisReader): Promise<RedisHealthFigures> {
  const started = Date.now();
  const [server, memory, stats, persistence] = await Promise.all([client.info('server'), client.info('memory'), client.info('stats'), client.info('persistence')]);
  const latencyMs = Date.now() - started;
  const mem = parseRedisMemoryInfo(memory);
  const aof = readRedisInfoInteger(persistence, 'aof_enabled');
  return {
    version: readRedisInfoToken(server, 'redis_version') ?? 'unknown',
    latencyMs,
    usedMemoryBytes: mem?.usedMemoryBytes,
    maxMemoryBytes: mem?.maxMemoryBytes,
    peakBytes: readRedisInfoInteger(memory, 'used_memory_peak'),
    rssBytes: readRedisInfoInteger(memory, 'used_memory_rss'),
    policy: readRedisInfoToken(memory, 'maxmemory_policy'),
    evictedKeys: readRedisInfoInteger(stats, 'evicted_keys'),
    rejectedConnections: readRedisInfoInteger(stats, 'rejected_connections'),
    errorReplies: readRedisInfoInteger(stats, 'total_error_replies'),
    aofEnabled: aof === undefined ? undefined : aof === 1,
    aofLastWriteStatus: readRedisInfoToken(persistence, 'aof_last_write_status'),
  };
}

/** The operator-facing problems among the figures (fixed words and numbers only). Each one makes the card a warning. */
export function redisHealthProblems(f: RedisHealthFigures): string[] {
  const problems: string[] = [];
  if (f.evictedKeys !== undefined && f.evictedKeys > 0) problems.push(`${f.evictedKeys} evicted keys`);
  if (f.rejectedConnections !== undefined && f.rejectedConnections > 0) problems.push(`${f.rejectedConnections} rejected connections`);
  if (f.policy !== undefined && f.policy !== 'noeviction') problems.push(`eviction policy ${f.policy}`);
  if (f.aofEnabled === true && f.aofLastWriteStatus !== undefined && f.aofLastWriteStatus !== 'ok') problems.push('AOF write failing');
  return problems;
}

/** Owner decision 5e (2026-12-18): the memory alert levels, as a share of maxmemory. */
export const REDIS_MEMORY_WARNING_RATIO = 0.7;
export const REDIS_MEMORY_CRITICAL_RATIO = 0.9;

/**
 * The memory alert (owner decision 5e): at 70 % of maxmemory the card warns, at 90 % it is degraded. With noeviction Redis
 * REFUSES WRITES at 100 % (OOM error replies: no job can be added, no lock or rate-limit counter written), so 90 % is the
 * last moment to act. Null below 70 % or when maxmemory is not set (shown as "no maxmemory limit" instead). Numbers only.
 */
export function redisMemoryAlert(f: Pick<RedisHealthFigures, 'usedMemoryBytes' | 'maxMemoryBytes'>): { status: 'warning' | 'degraded'; text: string } | null {
  const max = f.maxMemoryBytes ?? 0;
  if (f.usedMemoryBytes === undefined || max <= 0) return null;
  const ratio = f.usedMemoryBytes / max;
  const percent = Math.round(ratio * 100); // the same rounding as the card's "(N%)" memory figure
  if (ratio >= REDIS_MEMORY_CRITICAL_RATIO) return { status: 'degraded', text: `memory at ${percent}% of maxmemory (critical at 90%: Redis refuses writes at 100%)` };
  if (ratio >= REDIS_MEMORY_WARNING_RATIO) return { status: 'warning', text: `memory at ${percent}% of maxmemory (alert at 70%)` };
  return null;
}

function figureFacts(f: RedisHealthFigures, label: (name: string) => string): AdminHealthFact[] {
  const max = f.maxMemoryBytes ?? 0;
  const facts: AdminHealthFact[] = [];
  if (f.usedMemoryBytes !== undefined) {
    facts.push({
      label: label('Memory used'),
      value: max > 0 ? `${formatBytes(f.usedMemoryBytes)} of ${formatBytes(max)} (${Math.round((f.usedMemoryBytes / max) * 100)}%)` : formatBytes(f.usedMemoryBytes),
    });
    facts.push({ label: label('maxmemory'), value: max > 0 ? formatBytes(max) : 'Not set (no limit)' });
  } else {
    facts.push({ label: label('Memory used'), value: 'Not reported' });
  }
  if (f.peakBytes !== undefined) facts.push({ label: label('Peak memory'), value: formatBytes(f.peakBytes) });
  if (f.rssBytes !== undefined) facts.push({ label: label('Memory RSS'), value: formatBytes(f.rssBytes) });
  if (f.policy) facts.push({ label: label('Eviction policy'), value: f.policy });
  if (f.evictedKeys !== undefined) facts.push({ label: label('Evicted keys'), value: String(f.evictedKeys) });
  if (f.rejectedConnections !== undefined) facts.push({ label: label('Rejected connections'), value: String(f.rejectedConnections) });
  if (f.errorReplies !== undefined) facts.push({ label: label('Command errors'), value: String(f.errorReplies) });
  if (f.aofEnabled !== undefined) facts.push({ label: label('AOF'), value: f.aofEnabled ? `on · last write ${f.aofLastWriteStatus ?? 'unknown'}` : 'off' });
  return facts;
}

const RANK: Record<AdminHealthStatus, number> = { healthy: 0, warning: 1, degraded: 2, unavailable: 3 };
const worse = (a: AdminHealthStatus, b: AdminHealthStatus): AdminHealthStatus => (RANK[a] >= RANK[b] ? a : b);

export async function redisIndicator(
  client: HealthRedisReader,
  passwordSet: boolean,
  queue?: { client: HealthRedisReader; passwordSet: boolean },
): Promise<AdminHealthCard> {
  const f = await readRedisHealthFigures(client);
  const problems = redisHealthProblems(f);
  const noPassword = passwordSet ? '' : ' · no password set';
  let status: AdminHealthStatus;
  let detail: string;
  if (f.usedMemoryBytes === undefined) {
    // Review: Redis answered, so it is reachable; only its memory figures are missing from INFO memory.
    status = 'warning';
    detail = `Redis ${f.version} · memory not reported · ${f.latencyMs} ms${noPassword}`;
  } else {
    const max = f.maxMemoryBytes ?? 0;
    const memoryText = max > 0 ? `${formatBytes(f.usedMemoryBytes)} of ${formatBytes(max)} (${Math.round((f.usedMemoryBytes / max) * 100)}%)` : `${formatBytes(f.usedMemoryBytes)} · no maxmemory limit`;
    status = passwordSet && problems.length === 0 ? (f.latencyMs > 500 ? 'warning' : 'healthy') : 'warning';
    detail = `Redis ${f.version} · ${memoryText} · ${f.latencyMs} ms${noPassword}`;
  }
  if (problems.length > 0) detail += ` · ${problems.join(' · ')}`;
  const memoryAlert = redisMemoryAlert(f);
  if (memoryAlert) {
    status = worse(status, memoryAlert.status);
    detail += ` · ${memoryAlert.text}`;
  }
  const facts: AdminHealthFact[] = [{ label: 'Version', value: f.version }, ...figureFacts(f, (name) => name)];

  if (queue) {
    // A separate queue Redis that does not answer must not hide the cache Redis figures: its facts say so instead.
    const q = await readRedisHealthFigures(queue.client).catch(() => null);
    if (!q) {
      status = worse(status, 'degraded');
      detail += ' · queue Redis not reachable';
      facts.push({ label: 'Queue Redis', value: 'Not reachable' });
    } else {
      const qProblems = redisHealthProblems(q);
      if (qProblems.length > 0 || !queue.passwordSet || q.usedMemoryBytes === undefined) status = worse(status, 'warning');
      detail += ` · queue Redis ${q.latencyMs} ms${queue.passwordSet ? '' : ' (no password set)'}${qProblems.length ? ` · queue Redis: ${qProblems.join(' · ')}` : ''}`;
      const qAlert = redisMemoryAlert(q);
      if (qAlert) {
        status = worse(status, qAlert.status);
        detail += ` · queue Redis ${qAlert.text}`;
      }
      facts.push({ label: 'Queue Redis version', value: q.version }, ...figureFacts(q, (name) => `Queue Redis ${name.charAt(0).toLowerCase()}${name.slice(1)}`));
    }
  }
  return { key: 'redis', status, detail, latencyMs: f.latencyMs, facts };
}
