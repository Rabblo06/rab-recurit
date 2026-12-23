import type Redis from 'ioredis';

/**
 * Test-only Redis access that also works when the suites run as the RESTRICTED `crewflow` ACL user (ci-worker
 * `restricted-redis-acl`, owner answers 2026-12-19 R1/R2/R7). `crewflow` may not run KEYS, FLUSHDB or MONITOR, and the app
 * user is never widened for a test:
 *  - `scanKeys` lists keys with SCAN (allowed), never KEYS;
 *  - `testRedisAdminUrl` is the URL a test uses for its OWN setup or observation commands that the app user may not run
 *    (FLUSHDB, MONITOR, CLIENT KILL). In the restricted job it is TEST_REDIS_ADMIN_URL, a CI-only `citest` user limited to
 *    exactly those commands (packages/rab-docker/scripts/ci-restricted-redis.cjs); everywhere else it is REDIS_URL, as before.
 *    The application under test always uses REDIS_URL (crewflow).
 */
export function testRedisAdminUrl(): string {
  const appUrl = process.env.REDIS_URL;
  if (!appUrl) throw new Error('REDIS_URL is not set');
  const adminUrl = process.env.TEST_REDIS_ADMIN_URL;
  if (!adminUrl) return appUrl;
  // Always the SAME logical database as REDIS_URL (a suite may move REDIS_URL to its own `/N`); an admin URL left on db 0
  // would flush db 0 and leave the application's keys in place. Error messages never contain either URL.
  let target: URL;
  let from: URL;
  try {
    target = new URL(adminUrl);
    from = new URL(appUrl);
  } catch {
    throw new Error('TEST_REDIS_ADMIN_URL or REDIS_URL is not a valid URL');
  }
  target.pathname = from.pathname;
  return target.toString();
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
