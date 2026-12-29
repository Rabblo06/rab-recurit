/**
 * MUST be the first import of the Redis-OOM outbox suite: `AppModule`'s ConfigModule freezes the environment at import
 * time. The suite drives a REAL Redis into its memory limit (CONFIG SET maxmemory + noeviction), so it never uses the
 * shared Redis of the other suites: it uses the disposable instance TEST_REDIS_OOM_URL (ci-worker.yaml service `redis-oom`,
 * port 6390), DB index 2 (the audit-ship suite uses DB 0 of the same instance; the suites run in band). Unset outside CI:
 * the suite skips locally and FAILS in CI.
 */
const base = process.env.TEST_REDIS_OOM_URL?.trim() || null;
export const OOM_REDIS_URL = base ? `${base.replace(/\/\d+$/, '')}/2` : null;
if (OOM_REDIS_URL) process.env.REDIS_URL = OOM_REDIS_URL;
