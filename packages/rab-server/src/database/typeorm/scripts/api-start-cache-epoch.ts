/**
 * H250 (lead, 2 Jan): the entity-cache epoch bump at rab-api's start. Since H250 the migrations and the upgrade commands run
 * in the one-shot db-setup job, which deliberately receives no Redis secret (no REDIS_URL for the admin job), so the
 * allow-listed `entitycache` epoch bump that migrate-on-start.ts used to do after an applying run can no longer happen
 * there. api-prestart.sh runs this script on EVERY API start (never on a one-off), after the strict read-only
 * pending-migration check passed and before the scheduler registration and main.js:
 *
 *   - REDIS_URL set: the same bump as before (cache-flush.ts runCacheFlush('entitycache'): one INCR per cached entity,
 *     deletes nothing, touches no other key family). A failure or a timeout is FATAL: exit 68 and the API does not serve
 *     (fail closed; this matches the old fatal rule for a changed workspace upgrade block, now applied to every start,
 *     because this process cannot tell which start follows a db-setup run that changed something).
 *   - REDIS_URL unset: there is no shared cache to be stale; exit 0 with one line (production requires REDIS_URL anyway).
 *
 * Bumping on every start instead of only "when the ledger moved" needs no marker that could drift from the ledger: a start
 * is a deploy or a restart, and a bump only costs a cache refill. Never prints the Redis URL or a key. Deliberately does
 * NOT import dotenv.
 */
import { runCacheFlush } from './cache-flush';

export const API_START_CACHE_BUMP_TIMEOUT_MS = 15_000;
/**
 * THE one switch (lead, 2 Jan: the Redis-unreachable refusal is an open owner question). true = a failed bump refuses to
 * serve (exit 68, as built). To revert to "warn and serve", set this to false: nothing else changes (the spec covers both).
 */
export const API_START_CACHE_BUMP_FAIL_CLOSED = true;
export const API_START_CACHE_BUMP_FAILED_EXIT = 68;

export type CacheFlushFn = (namespace: string, env: Record<string, string | undefined>, log: (line: string) => void) => Promise<unknown>;

export async function bumpEntityCacheAtApiStart(input: {
  env: Record<string, string | undefined>;
  log: (line: string) => void;
  flush?: CacheFlushFn;
  timeoutMs?: number;
  failClosed?: boolean;
}): Promise<{ exitCode: 0 | 68; outcome: 'bumped' | 'no-redis' | 'failed' | 'warned' }> {
  if (!input.env.REDIS_URL?.trim()) {
    input.log('[cache-epoch] REDIS_URL is not set: no shared cache, nothing to bump');
    return { exitCode: 0, outcome: 'no-redis' };
  }
  const flush: CacheFlushFn = input.flush ?? ((ns, env, log) => runCacheFlush(ns, env, log, ['entitycache']));
  const timeoutMs = input.timeoutMs ?? API_START_CACHE_BUMP_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      flush('entitycache', input.env, input.log),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`timed out after ${timeoutMs} ms`), { name: 'Timeout' })), timeoutMs);
      }),
    ]);
    input.log('[cache-epoch] entity-cache epoch bumped before serving (allow-listed namespace entitycache only)');
    return { exitCode: 0, outcome: 'bumped' };
  } catch (error) {
    const what = (error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error')
      .replace(/postgres(ql)?:\/\/\S+/gi, '<url>')
      .replace(/rediss?:\/\/\S+/gi, '<url>')
      .slice(0, 200);
    if (!(input.failClosed ?? API_START_CACHE_BUMP_FAIL_CLOSED)) {
      input.log(`[cache-epoch] WARNING - the entity-cache epoch could not be bumped before serving (${what}); serving anyway (cached entries expire within 300 s)`);
      return { exitCode: 0, outcome: 'warned' };
    }
    input.log(
      `[cache-epoch] REFUSED - the entity-cache epoch could not be bumped before serving (${what}); the API does not serve possibly stale cached workspace metadata (retry when Redis is reachable)`,
    );
    return { exitCode: API_START_CACHE_BUMP_FAILED_EXIT, outcome: 'failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

if (require.main === module) {
  // eslint-disable-next-line no-console
  const log = (line: string) => console.log(line);
  bumpEntityCacheAtApiStart({ env: process.env, log }).then(
    (r) => process.exit(r.exitCode),
    () => {
      log('[cache-epoch] REFUSED - the entity-cache epoch bump failed unexpectedly; the API does not serve');
      process.exit(API_START_CACHE_BUMP_FAILED_EXIT);
    },
  );
}
