// sql-injection-reviewed-file: SQL definition module (database layer). Every interpolation is a code constant of this repository (the level-30 template, the level-30 verify body, the sentinel schema name, the index names and structure counts); no request or row data reaches these templates.
import { LEVEL_28_COUNTS } from './structure-level-28';
import { composeServerPathTemplateLevel30, LEVEL_30_COUNTS, VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL } from './structure-level-30';
import { SERVER_PATH_SENTINEL_SCHEMA } from './v1/server-path-template';
import { WORKSPACE_SCAN_INDEXES, workspaceScanIndexesSql } from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/workspace-scan-indexes';

/**
 * Backend speed sweep SW-4 / SW-5 / SW-6 (owner-approved with corrections, 2026-12-18). FROZEN with migration
 * WorkspaceScanIndexes1786724360000 once merged. Structure level 31:
 *  - `core.provision_workspace(uuid)`: the guarded v3 body over template(20) + levels 21-30 (structure-level-30.ts) with the
 *    level-31 statement appended (the three partial indexes on shift and job_offer, each created when missing), recording
 *    module_version 31 and checking the declared level-31 v2 fingerprint;
 *  - `core.verify_workspace_schema_v1(uuid)`: the level-30 body with ONE line changed: the index count of a level-28+ schema is
 *    117 at a recorded module_version >= 31, 114 at 28..30, and either with no visible registry version (the provisioning
 *    transaction before READY; the per-level v2 fingerprint every caller also checks then proves which). Every other count
 *    (tables 23, policies 47 / 48, foreign keys 62, bound CHECKs 23) and every rule below level 28 is unchanged.
 */
export function composeServerPathTemplateLevel31(): string {
  return [composeServerPathTemplateLevel30(), workspaceScanIndexesSql(SERVER_PATH_SENTINEL_SCHEMA)].join(';\n');
}

/** The level-31 structure counts: level 30's plus three indexes. Exported for the TypeScript checks and the specs. */
export const LEVEL_31_COUNTS = Object.freeze({ ...LEVEL_30_COUNTS, indexes: LEVEL_30_COUNTS.indexes + WORKSPACE_SCAN_INDEXES.length });

const INDEX_LINE_OLD = `        IF v_idx <> ${LEVEL_28_COUNTS.indexes} THEN RETURN 'index count'; END IF;`;
const INDEX_LINE_NEW = `        IF v_idx <> ALL (CASE WHEN coalesce(v_mv, 0) = 0 THEN ARRAY[${LEVEL_28_COUNTS.indexes}, ${LEVEL_31_COUNTS.indexes}] WHEN v_mv >= 31 THEN ARRAY[${LEVEL_31_COUNTS.indexes}] ELSE ARRAY[${LEVEL_28_COUNTS.indexes}] END) THEN RETURN 'index count'; END IF;`;

/** `core.verify_workspace_schema_v1(uuid)` from level 31 on (CREATE OR REPLACE keeps owner, ACL and attributes). */
export const VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_31_SQL = (() => {
  if (LEVEL_30_COUNTS.indexes !== LEVEL_28_COUNTS.indexes) throw new Error('level 30 changed the index count; re-derive the level-31 line');
  if (VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL.split(INDEX_LINE_OLD).length !== 2) throw new Error('verify level-30 index-count anchor not found exactly once');
  return VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL.replace(INDEX_LINE_OLD, INDEX_LINE_NEW);
})();

/** down(): the level-30 verify body back. */
export const VERIFY_WORKSPACE_SCHEMA_V1_BEFORE_LEVEL_31_SQL = VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL;

/** down() guard (same rule as levels 21-30): workspace schemas carrying any of the level-31 indexes. Catalog only. */
export const LEVEL_31_WORKSPACES_SQL = `SELECT pg_catalog.count(DISTINCT n.oid)::int AS n
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname ~ '^workspace_[0-9a-f]{32}$' AND c.relkind = 'i'
   AND c.relname IN (${WORKSPACE_SCAN_INDEXES.map((i) => `'${i.name}'`).join(', ')})`;
