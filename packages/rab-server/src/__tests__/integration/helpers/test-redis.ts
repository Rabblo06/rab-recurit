import type Redis from 'ioredis';

/**
 * Test-only Redis access that also works when the suites run as the RESTRICTED `crewflow` ACL user (ci-worker
 * `restricted-redis-acl`, owner answers 2026-12-19 R1/R2/R7). `crewflow` may not run KEYS, FLUSHDB or MONITOR, and the app
 * user is never widened for a test:
 *  - `scanKeys` lists keys with SCAN (allowed), never KEYS;
 *  - `testRedisAdminUrl` is the URL a test uses for its OWN setup or observation commands that the app user may not run
 *    (FLUSHDB, MONITOR). In the restricted job it is TEST_REDIS_ADMIN_URL, a CI-only `citest` user limited to exactly
 *    those commands (packages/rab-docker/scripts/ci-restricted-redis.cjs); everywhere else it is REDIS_URL, as before.
 *    The application under test always uses REDIS_URL (crewflow).
 */
export function testRedisAdminUrl(): string {
  const url = process.env.TEST_REDIS_ADMIN_URL || process.env.REDIS_URL;
  if (!url) throw new Error('REDIS_URL is not set');
  return url;
}

/** Every key matching `pattern`, by SCAN (cursor loop), never KEYS. */
export async function scanKeys(client: Redis, pattern: string): Promise<string[]> {
  const found = new Set<string>();
  let cursor = '0';
  do {
    const [next, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    for (const key of batch) found.add(key);
  } while (cursor !== '0');
  return [...found];
}
