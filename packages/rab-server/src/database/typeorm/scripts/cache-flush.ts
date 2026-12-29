/**
 * Phase B (P7) / Step 6 `cache:flush <namespace>`: clears ONE allow-listed cache namespace (migrate/entity-cache-flush.ts):
 * `entitycache` by epoch bump (nothing deleted), `usersession`, `authctx`, `metadata` by SCAN + UNLINK of that exact prefix.
 * Aliases: engine:core-entity, engine:auth-session, engine:auth-context, engine:metadata. Rate limiters, MFA / step-up state,
 * AI budgets and cancel flags, realtime, worker state and BullMQ are never touched. Never FLUSHALL / FLUSHDB.
 *
 *   NODE_ENV=production REDIS_URL=... node packages/rab-server/dist/database/typeorm/scripts/cache-flush.js [--namespace=entitycache]
 *   node packages/rab-server/dist/command/main.js cache:flush <namespace>          (the nest-commander CLI, same function)
 *
 * The caches live in REDIS_URL (never REDIS_QUEUE_URL). Also run by deploy-prepare.ts (CREWFLOW_DEPLOY_CACHE_FLUSH) after the
 * migrations, while the migration lock is held. Deliberately does NOT import dotenv. Exit 0 = flushed, 1 = refused or failed.
 * Never prints the Redis URL or a key.
 */
import Redis from 'ioredis';

import {
  assertCacheEnvName,
  assertFlushableNamespace,
  bullmqKeyPrefixes,
  cacheNamespacePrefix,
  CacheFlushError,
  deleteCacheNamespace,
  FLUSHABLE_CACHE_NAMESPACES,
  FlushableCacheNamespace,
  flushEntityCache,
} from './migrate/entity-cache-flush';
import { redactConnectionStrings } from './migrate/locked-migration-runner';

/** The outcome of one flush: names and counts only (written to the audit row by the cache:flush CLI). */
export interface CacheFlushResult {
  namespace: FlushableCacheNamespace;
  env: string;
  scannedKeys: number;
  /** usersession / authctx / metadata: keys deleted. entitycache: 0 (nothing is deleted). */
  deletedKeys: number;
  /** Keys under the prefix that were left alone (protected family, BullMQ prefix, unrecognised entity key). */
  skippedKeys: number;
  /** entitycache only: entity epochs bumped. */
  bumpedEntities: number;
}

/**
 * Validates the namespace and the environment BEFORE anything connects (the CLI calls it before it opens the database).
 * `allowed` narrows the allow-list (the standalone script and deploy-prepare: entitycache only).
 */
export function assertCacheFlushRequest(
  namespace: string,
  env: Record<string, string | undefined>,
  allowed: readonly FlushableCacheNamespace[] = FLUSHABLE_CACHE_NAMESPACES,
): { namespace: FlushableCacheNamespace; env: string } {
  const resolved = assertFlushableNamespace(namespace);
  if (!allowed.includes(resolved)) {
    throw new CacheFlushError(`cache namespace "${resolved}" is not flushable here (allowed: ${allowed.join(', ')}); use the audited CLI: cache:flush ${resolved} --environment <NODE_ENV> --actor-email <platform admin> --organisation <their organisation id>.`);
  }
  return { namespace: resolved, env: assertCacheEnvName(env.NODE_ENV) };
}

/** One line describing the outcome (counts and names only). */
// eslint-disable-next-line no-console
export async function runCacheFlush(
  namespace: string,
  env: Record<string, string | undefined> = process.env,
  // eslint-disable-next-line no-console
  log: (line: string) => void = console.log,
  allowed: readonly FlushableCacheNamespace[] = FLUSHABLE_CACHE_NAMESPACES,
): Promise<CacheFlushResult> {
  const { namespace: resolved } = assertCacheFlushRequest(namespace, env, allowed);
  const envName = assertCacheEnvName(env.NODE_ENV);
  const url = env.REDIS_URL?.trim();
  if (!url) throw new Error('REDIS_URL is required for cache:flush. Refusing.');
  // Defence in depth for the epoch bump too: a BULLMQ_PREFIX that overlaps the namespace refuses before connecting.
  const prefix = cacheNamespacePrefix(resolved, envName);
  if (bullmqKeyPrefixes(envName, env.BULLMQ_PREFIX).some((q) => q.startsWith(prefix) || prefix.startsWith(q))) {
    throw new CacheFlushError(`BULLMQ_PREFIX overlaps the ${resolved} cache namespace; refusing to flush (queue keys could match).`);
  }
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 5_000, enableOfflineQueue: false, disableClientInfo: true });
  // Connection errors are reported by the awaited calls below (never the URL); no unhandled 'error' event.
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    if (resolved === 'entitycache') {
      const result = await flushEntityCache(redis, envName);
      log(
        `[cache-flush] namespace=${resolved} env=${envName}: ${result.bumpedEntities} entity epoch(s) bumped from ${result.scannedKeys} key(s) scanned (${result.ignoredKeys} unrecognised key(s) left alone)`,
      );
      return { namespace: resolved, env: envName, scannedKeys: result.scannedKeys, deletedKeys: 0, skippedKeys: result.ignoredKeys, bumpedEntities: result.bumpedEntities };
    }
    const result = await deleteCacheNamespace(redis, resolved, envName, { bullmqPrefix: env.BULLMQ_PREFIX });
    log(`[cache-flush] namespace=${resolved} env=${envName}: ${result.deletedKeys} key(s) deleted from ${result.scannedKeys} scanned (${result.skippedKeys} left alone)`);
    return { namespace: resolved, env: envName, scannedKeys: result.scannedKeys, deletedKeys: result.deletedKeys, skippedKeys: result.skippedKeys, bumpedEntities: 0 };
  } catch (error) {
    // Security review L3: a refusal of ours is safe to print; a Redis / network error can carry the host (ECONNREFUSED
    // 10.0.0.5:6379, ENOTFOUND <name>), so only its error code is kept.
    if (error instanceof CacheFlushError) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    throw new CacheFlushError(`cache:flush could not complete against Redis${typeof code === 'string' && /^[A-Z_]{2,32}$/.test(code) ? ` (${code})` : ''}; details not shown.`);
  } finally {
    redis.disconnect();
  }
}

if (require.main === module) {
  const arg = process.argv.find((a) => a.startsWith('--namespace='));
  // Owner decision 6: this unaudited standalone entry keeps its Phase B scope, entitycache only (an epoch bump that deletes
  // nothing). Every other namespace goes through the audited CLI, `cache:flush <namespace> --environment ... --actor-email ... --organisation ...`.
  // eslint-disable-next-line no-console
  runCacheFlush(arg ? arg.slice('--namespace='.length) : 'entitycache', process.env, console.log, ['entitycache']).then(
    () => process.exit(0),
    (error: unknown) => {
      // eslint-disable-next-line no-console
      console.error(`[cache-flush] FAILED: ${redactConnectionStrings(error instanceof Error ? error.message : 'unknown error')}`);
      process.exit(1);
    },
  );
}
