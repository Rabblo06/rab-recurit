import { Command, CommandRunner } from 'nest-commander';

import { runCacheFlush } from '../database/typeorm/scripts/cache-flush';
import { FLUSHABLE_CACHE_NAMESPACES } from '../database/typeorm/scripts/migrate/entity-cache-flush';

/**
 * `cache:flush <namespace>` (Step 6): clears ONE allow-listed cache namespace in REDIS_URL, the same function as the
 * standalone cache-flush script and deploy-prepare (database/typeorm/scripts/cache-flush.ts):
 *   entitycache (engine:core-entity)  epoch bump, deletes nothing
 *   usersession (engine:auth-session) SCAN + UNLINK of crewflow:<env>:usersession:*
 *   authctx     (engine:auth-context) SCAN + UNLINK of crewflow:<env>:authctx:*
 *   metadata    (engine:metadata)     SCAN + UNLINK of crewflow:<env>:metadata:v1:*
 * Anything else ("*", "bull", a pattern, a rate limiter) is refused before Redis is contacted. Never FLUSHALL / FLUSHDB;
 * BullMQ keys, rate limits, MFA / step-up state, AI state and worker state are never touched. Prints counts only, never a key
 * or the URL. A refusal or failure exits non-zero (command/main.ts serviceErrorHandler).
 *
 *   docker compose run --rm --no-deps rab-api node packages/rab-server/dist/command/main.js cache:flush usersession
 */
@Command({
  name: 'cache:flush',
  arguments: '<namespace>',
  description: `Clear one cache namespace in Redis (${FLUSHABLE_CACHE_NAMESPACES.join(', ')}); never queues, rate limits or other keys`,
})
export class CacheFlushCommand extends CommandRunner {
  async run(params: string[]): Promise<void> {
    const [namespace] = params;
    if (!namespace || params.length !== 1) throw new Error(`cache:flush takes exactly one namespace: ${FLUSHABLE_CACHE_NAMESPACES.join(', ')}.`);
    await runCacheFlush(namespace, process.env);
  }
}
