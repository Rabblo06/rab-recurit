import type { WorkspaceConcurrentIndex, WorkspaceUpgradeCommand } from '../workspace-upgrade-command';

/**
 * Backend speed sweep SW-4 / SW-5 / SW-6 (owner-approved with corrections, 2026-12-18; OWNER-ANSWERS item 3 and the final plan,
 * Phase A item 6). Three partial indexes on every workspace copy of `shift` and `job_offer`, through workspace structure level 31
 * (release 0.8.0, the next minor; a patch release can never add a structure level):
 *
 *   - SW-4 `shift_live_ends_idx`: shift (ends_at) WHERE status NOT IN ('cancelled', 'completed'). The Worker scans that only
 *     look at shifts that are still live (replacement staff, provisional no-show, late clock-in, shift monitor). The key is
 *     the END time and the status filter is constant: the rolling window lives in each query (`s.ends_at > now() - …`), never
 *     in the index (owner correction: no now() in an index; past shifts do not always end completed or cancelled).
 *   - SW-5 `job_offer_owner_active_idx`: job_offer (organisation_id, created_by) WHERE status IN ('pending', 'staff_accepted').
 *     The dashboard's active-offer count per creator.
 *   - SW-6 `shift_cancelled_idx`: shift (id) WHERE status = 'cancelled'. The cancellation follow-up scan (owner decision 4c,
 *     2026-12-18: no time window).
 *
 * Read-only for every query: an index changes no row, no policy, no grant and no RLS predicate. Each is owned by the owner of
 * its table (`crewflow`, like every other workspace index; PostgreSQL gives an index its table's owner), never by the runtime
 * login crewflow_owner.
 *
 * How each copy gets them:
 *   - an EXISTING workspace (the workspace command runner): `concurrentIndexes` below, built by the runner OUTSIDE a transaction
 *     with CREATE INDEX CONCURRENTLY, one index at a time, before the level-31 step's own transaction (writes to the table go
 *     on during the build). A leftover INVALID index of a failed build is dropped CONCURRENTLY and built again, so a re-run
 *     finishes the job. Then the step's transactional `sql` (below) finds every index present and changes nothing, and the
 *     runner checks verify + the level-31 fingerprint as for every structural step;
 *   - a NEW workspace (both provisioners: the TypeScript provisioner and core.provision_workspace, folded in by
 *     WorkspaceScanIndexes1786724360000): the same `sql`, which creates each index inside the provisioning transaction. The
 *     tables are empty there, so a plain CREATE INDEX costs nothing and nothing else can be writing to them.
 */

/** The three indexes. `definition` is exactly `pg_get_indexdef` after `CREATE INDEX <name> ` (schema written as {schema}). */
export const WORKSPACE_SCAN_INDEXES: readonly WorkspaceConcurrentIndex[] = Object.freeze([
  Object.freeze({
    name: 'shift_live_ends_idx',
    table: 'shift',
    definition: "ON {schema}.shift USING btree (ends_at) WHERE (status <> ALL (ARRAY['cancelled'::text, 'completed'::text]))",
  }),
  Object.freeze({
    name: 'job_offer_owner_active_idx',
    table: 'job_offer',
    definition: "ON {schema}.job_offer USING btree (organisation_id, created_by) WHERE (status = ANY (ARRAY['pending'::text, 'staff_accepted'::text]))",
  }),
  Object.freeze({
    name: 'shift_cancelled_idx',
    table: 'shift',
    definition: "ON {schema}.shift USING btree (id) WHERE (status = 'cancelled'::text)",
  }),
]);

function checkedWorkspaceSchema(schema: string): string {
  if (!/^workspace_[0-9a-f]{32}$/.test(schema)) throw new Error('Invalid workspace schema');
  return schema;
}

/** `{schema}` replaced by one validated `workspace_<32 hex>` name (the only placeholder; it occurs once per definition). */
export function workspaceIndexDefinition(index: WorkspaceConcurrentIndex, schema: string): string {
  const s = checkedWorkspaceSchema(schema);
  if (index.definition.split('{schema}').length !== 2) throw new Error(`index ${index.name}: {schema} must occur exactly once`);
  return index.definition.replace('{schema}', s);
}

/**
 * The level-31 statement for one workspace schema: each index created only when the schema has no relation of that name. An
 * index of that name that is INVALID (a failed concurrent build) refuses the transaction: the runner rebuilds it first, and a
 * provisioning transaction never meets one. A VALID index with another definition is left as it is and the level-31
 * fingerprint refuses the step (fail closed). Additive only (no DROP), so no `mayDrop`.
 */
export function workspaceScanIndexesSql(schema: string): string {
  const s = checkedWorkspaceSchema(schema);
  const blocks = WORKSPACE_SCAN_INDEXES.map(
    (index) =>
      // sql-injection-reviewed: s is the regex-validated `workspace_<32 hex>` name; the index names and definitions are frozen constants of this file.
      `  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
              WHERE c.relnamespace = '${s}'::pg_catalog.regnamespace AND c.relname = '${index.name}' AND NOT i.indisvalid) THEN
    RAISE EXCEPTION 'index ${index.name} is INVALID (a failed concurrent build): rebuild it before this step';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace = '${s}'::pg_catalog.regnamespace AND c.relname = '${index.name}') THEN
    CREATE INDEX ${index.name} ${workspaceIndexDefinition(index, s)};
  END IF;`,
  );
  // sql-injection-reviewed: only the validated schema name and the frozen blocks above are interpolated.
  return `DO $ws_scan_indexes$
BEGIN
${blocks.join('\n')}
END
$ws_scan_indexes$`;
}

/** down() only (owner-run, per workspace): the three indexes dropped (the state before level 31). Inside a transaction. */
export function workspaceScanIndexesDownSql(schema: string): string {
  const s = checkedWorkspaceSchema(schema);
  // sql-injection-reviewed: the schema is validated; the index names are constants of this file.
  return WORKSPACE_SCAN_INDEXES.map((index) => `DROP INDEX IF EXISTS ${s}.${index.name}`).join(';\n');
}

/**
 * Drift check (workspace-schema-drift.ts): the name, validity and definition of each of the three indexes in one workspace
 * schema ($1 = the schema name). One row per index; `oid` NULL = missing. Static text with one bound parameter. Run with
 * search_path = pg_catalog, pg_temp so `pg_get_indexdef` qualifies the table with its schema, as `definition` does.
 */
export const WORKSPACE_SCAN_INDEXES_STATE_SQL = `SELECT x.name, c.oid IS NOT NULL AS present, i.indisvalid AS valid, i.indisready AS ready,
       pg_catalog.pg_get_indexdef(c.oid) AS def, pg_catalog.pg_get_userbyid(c.relowner) AS owner
  FROM pg_catalog.unnest(ARRAY['shift_live_ends_idx', 'job_offer_owner_active_idx', 'shift_cancelled_idx']::text[]) WITH ORDINALITY AS x(name, ord)
  LEFT JOIN pg_catalog.pg_class c ON c.relname = x.name AND c.relkind = 'i' AND c.relnamespace = (SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = $1)
  LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
 ORDER BY x.ord`;

export interface WorkspaceScanIndexStateRow {
  name: string;
  present: boolean;
  valid: boolean | null;
  ready: boolean | null;
  def: string | null;
  owner: string | null;
}

/** Pure: what is wrong with the three indexes of one schema (empty = all present, valid, ready, exact and owned by crewflow). */
export function workspaceScanIndexProblems(schema: string, rows: readonly WorkspaceScanIndexStateRow[]): string[] {
  const problems: string[] = [];
  for (const index of WORKSPACE_SCAN_INDEXES) {
    const r = rows.find((x) => x.name === index.name);
    if (!r?.present) {
      problems.push(`index ${index.name} missing`);
      continue;
    }
    if (r.valid !== true || r.ready !== true) problems.push(`index ${index.name} INVALID (a failed concurrent build)`);
    // sql-injection-reviewed: not executed: the expected pg_get_indexdef text, compared as a string; frozen index names and the validated schema
    if (r.def !== `CREATE INDEX ${index.name} ${workspaceIndexDefinition(index, schema)}`) problems.push(`index ${index.name} has another definition`);
    if (r.owner !== 'crewflow') problems.push(`index ${index.name} is owned by ${r.owner}, not crewflow`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Release 0.8.0 (the next minor: CREWFLOW_PREVIOUS_VERSIONS ends at 0.7.0 and published-steps.ts lists 0.8.0 as "being
// prepared; may gain steps until it is published"), workspace structure level 31, after level 30. Three indexes more, so
// core.verify_workspace_schema_v1's index count becomes 117 at level 31 (structure-level-31.ts). No column change, so 0.8.0's
// SyncStandardObjects catalog check is the same at levels 28 to 31.

export const WORKSPACE_SCAN_INDEXES_TIMESTAMP = 1786724360000;

/**
 * Expected `core.workspace_schema_fingerprint_v2` of a level-31 workspace per PostgreSQL major. Measured, never derived
 * (16: `[l31-fp]` of ws-scan-indexes.integration.spec.ts on a local disposable build of the CI-pinned image; 17 and 18: the
 * "v20 -> structure level 31" measurement of ci-migration-security owner-login (fingerprints) on the CI-pinned images, PR #435).
 */
export const WORKSPACE_SCAN_INDEXES_FINGERPRINTS_V2: Readonly<Partial<Record<16 | 17 | 18, string>>> = Object.freeze({
  16: 'd3c2d6dc30ba076a1469885abe8e379f94768e4a26141b0cbc55ba9560cc9a2a',
  17: '21adb559d361abe8d8bb1cf26d496d2bd4e96afdcfe52689f5ae7d6d6e38719c',
  18: '53a27602ed7ee6ba46d1cc5c06d9f2ff145396d8aea6682aa035e8f1ab47d3f3',
});

export const WORKSPACE_SCAN_INDEXES_PROVISION_LITERAL = 'db:provision_workspace@WorkspaceScanIndexes1786724360000';

export const WORKSPACE_SCAN_INDEXES_COMMAND: WorkspaceUpgradeCommand = Object.freeze({
  kind: 'workspace',
  name: 'WorkspaceScanIndexes',
  timestamp: WORKSPACE_SCAN_INDEXES_TIMESTAMP,
  sql: workspaceScanIndexesSql,
  concurrentIndexes: WORKSPACE_SCAN_INDEXES,
  structure: Object.freeze({
    level: 31,
    fingerprints: WORKSPACE_SCAN_INDEXES_FINGERPRINTS_V2,
    provisionFunctionLiteral: WORKSPACE_SCAN_INDEXES_PROVISION_LITERAL,
  }),
});
