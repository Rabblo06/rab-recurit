/**
 * MUST be the first import of the durable audit-ship suite: `AppModule`'s ConfigModule freezes the environment at import
 * time. The suite drives a REAL Redis into its memory limit (CONFIG SET maxmemory + noeviction), so it never uses the
 * shared Redis of the other suites: it uses its own disposable instance, TEST_REDIS_OOM_URL (ci-worker.yaml service
 * `redis-oom`, port 6390). Unset outside CI: the suite skips locally and FAILS in CI (see the suite's first test).
 */
export const AUDIT_SHIP_OOM_REDIS_URL = process.env.TEST_REDIS_OOM_URL?.trim() || null;
if (AUDIT_SHIP_OOM_REDIS_URL) process.env.REDIS_URL = AUDIT_SHIP_OOM_REDIS_URL;
process.env.CREWFLOW_AUDIT_SINK = 'stdout';
delete process.env.CREWFLOW_AUDIT_SINK_FILE;
delete process.env.CREWFLOW_AUDIT_SINK_FAILURE;
