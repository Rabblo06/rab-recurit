/**
 * JIT off for every runtime connection (M9 load test §4.1, owner decisions 49 and 2026-12-09 "JIT off everywhere").
 *
 * ONE definition for the API and the Worker (owner, 2026-12-17): it lives in engine/worker-shared/, the Worker's reviewed
 * import surface into rab-server, so both backends read these constants directly (no copy, no runtime re-export).
 *
 * Why: the FORCE RLS sub-plans push ordinary list queries (attendance page, offers manager list, payroll run view, the
 * Worker's workspace -> core orphan count) past `jit_above_cost`, so PostgreSQL JIT-compiled them on EVERY execution. The
 * compile cost dominated those statements (7.3 s of an 11 s attendance page) and, under load, its per-backend memory got
 * the local PostgreSQL OOM-killed. Our statements are short OLTP queries; JIT never pays for itself here.
 *
 * Two layers, one value. Neither is a security control: JIT changes how an expression is evaluated, never which rows a plan
 * returns, so RLS, the GUC binding and every predicate are untouched.
 *   1. `JIT_OFF_SET_CONFIG`, folded into the binding SELECT that opens a runtime transaction (tenant-context.service.ts
 *      bindGucsSql, and the few transactions that bind their own GUCs, the Worker's account-invite cleanup included). Transaction-local (`is_local = true`): it ends with
 *      COMMIT / ROLLBACK, so it is correct behind a transaction pooler (PgBouncer, Neon `-pooler`, DigitalOcean 25061),
 *      where nothing session-level survives the transaction and startup options may be dropped.
 *   2. `JIT_OFF_STARTUP_OPTION`, in every connection's libpq startup options (create-pg-pool.ts pgStartupOptions), next to
 *      the statement_timeout that already travels there. On a direct connection it covers what has no binding statement:
 *      autocommit pre-auth lookups, the boot gates, the posture monitor's catalog reads, the provisioner's sessions.
 *
 * Not chosen: `ALTER ROLE <runtime role> SET jit = off`. A stored role setting lives in pg_db_role_setting, which the
 * semantic posture, the migration privilege drift and the owner-login lifecycle checks all read (it would be reported as
 * drift until every golden recorded it); it needs CREATEROLE / ADMIN on the runtime role, which the migrator does not have
 * in owner-login installs; and the role name differs per install (crewflow_app, crewflow_owner).
 */

/** Transaction-local `jit = off`, as a target-list item of a binding SELECT. A constant: no request value reaches it. */
export const JIT_OFF_SET_CONFIG = `set_config('jit', 'off', true)`;

/** The same setting as a libpq startup option (session default for a direct connection). */
export const JIT_OFF_STARTUP_OPTION = '-c jit=off';
