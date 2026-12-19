/**
 * The URL a Worker test uses for its OWN setup commands that the restricted `crewflow` ACL user may not run (FLUSHDB).
 * In ci-worker `restricted-redis-acl` (owner answers 2026-12-19 R1/R2/R7) it is TEST_REDIS_ADMIN_URL, a CI-only `citest`
 * user limited to those commands (packages/rab-docker/scripts/ci-restricted-redis.cjs); everywhere else it is REDIS_URL.
 * The application under test always uses REDIS_URL (crewflow); the app user is never widened for a test.
 */
export function testRedisAdminUrl(): string {
  const url = process.env.TEST_REDIS_ADMIN_URL || process.env.REDIS_URL;
  if (!url) throw new Error('REDIS_URL is not set');
  return url;
}
