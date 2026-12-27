/**
 * Recruit §8 (S8-2): the search_path every RUNTIME session (the API and Worker pools, the read replica, the Worker's direct
 * session-lock pool, and the CLI commands that share the runtime DataSource) starts with, now that no binder sets it per
 * transaction. Every runtime name carries its schema (`core.`, businessTables() for the workspace tables, `public.` for
 * extension objects; tools/check-workspace-table-qualified.cjs), so no runtime query needs a search_path at all.
 *
 * The one switch between the two options the owner chooses from (plan-docs/s8names-INVENTORY.md §4):
 *   'pinned'          option P: `-c search_path=pg_catalog,pg_temp` as a startup option on every runtime pool
 *                     (create-pg-pool.ts `pinnedSearchPath`, review L-3 of #257). It takes precedence over a planted
 *                     `ALTER ROLE / ALTER DATABASE ... SET search_path`, and a name without a schema fails with 42P01 / 42704
 *                     in every environment: fail closed, stricter than Twenty.
 *   'server-default'  option N (Twenty's behaviour): sessions keep the server default (`"$user", public`). Only the
 *                     test-only trap (CREWFLOW_TEST_SEARCH_PATH_TRAP=true with NODE_ENV=test, business-tables.ts) pins the
 *                     pools, so an unqualified name still fails in the trap suites; in production it would resolve in public.
 *
 * Migrations, the boot gates, the posture/drift tools and the owner/ops clients are NOT runtime pools and are not changed:
 * they build their own connections and pin their own search_path where they need one.
 */
export type RuntimeSearchPathMode = 'pinned' | 'server-default';

/** Option P (lead recommendation, pending the owner's decision). Switching to option N is this one line. */
export const RUNTIME_SEARCH_PATH_MODE: RuntimeSearchPathMode = 'pinned';

/**
 * The test-only search_path trap (HWS-AUDIT-C2-SIZING.md §7, layer 2; re-exported by engine/core-modules/tenant/business-tables.ts).
 * Defined here because this module is loaded by the DataSource options, before the tenant engine. Also refused at start-up
 * outside NODE_ENV=test: TEST_SEAM_VARS (database/owner-login/runtime-db-config.ts), api-prestart.sh and worker-start.sh.
 */
export const SEARCH_PATH_TRAP_VAR = 'CREWFLOW_TEST_SEARCH_PATH_TRAP';

export class SearchPathTrapRefused extends Error {
  constructor(reason: 'not-test' | 'bad-value') {
    super(
      reason === 'not-test'
        ? `${SEARCH_PATH_TRAP_VAR} is a test seam: it is allowed only with NODE_ENV=test. Remove it.`
        : `${SEARCH_PATH_TRAP_VAR} must be exactly "true" when set.`,
    );
    this.name = 'SearchPathTrapRefused';
  }
}

/** True when the trap is on (and allowed). Throws SearchPathTrapRefused when it is set but not allowed. */
export function searchPathTrapEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = env[SEARCH_PATH_TRAP_VAR];
  if (value === undefined || value === '') return false;
  if (value !== 'true') throw new SearchPathTrapRefused('bad-value');
  if (env.NODE_ENV !== 'test') throw new SearchPathTrapRefused('not-test');
  return true;
}

/** Whether a runtime pool opens its sessions with search_path pinned to pg_catalog,pg_temp. */
export function runtimeSearchPathPinned(
  env: Record<string, string | undefined> = process.env,
  mode: RuntimeSearchPathMode = RUNTIME_SEARCH_PATH_MODE,
): boolean {
  // Recruit §8 S8-4: validated in both modes, so a mis-set trap refuses (throws) where a runtime pool is built.
  const trap = searchPathTrapEnabled(env);
  return mode === 'pinned' || trap;
}
