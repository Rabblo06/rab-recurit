/**
 * RefreshTokenLiveFamilyIndex1786724340000 (backend speed Step 1): the expected catalog shape of
 * core.refresh_token_live_family_idx and the read-only probe the migration uses to find and verify it.
 *
 * Owner decision A1 (audit 2026-12-19, finding M-1): the migration must not accept an index by NAME only. `CREATE INDEX
 * CONCURRENTLY IF NOT EXISTS` skips the build when any relation of that name exists in core, so a same-named index on another
 * table, column or predicate (for example one created by hand during a load test) would otherwise be recorded as done.
 * Every probe therefore reads the index's definition from the catalog (pg_index, pg_get_indexdef, pg_get_expr) and the
 * migration refuses, before it drops or builds anything, when it differs in any way from the owner-approved one.
 *
 * Kept outside the migration file because TypeORM loads every function a migration file exports as a migration class
 * (migration-exports.spec.ts). The probe is one static, read-only catalog statement with the index name bound as $1;
 * nothing is interpolated into SQL here.
 */

/** The owner-approved definition (docs/SQL-REVIEW-DB-PRS.md §85.1), as the catalog reports it on PostgreSQL 16, 17 and 18. */
export const REFRESH_TOKEN_LIVE_FAMILY_INDEX = Object.freeze({
  name: 'refresh_token_live_family_idx',
  /** The DDL clause after the index name: `CREATE INDEX CONCURRENTLY IF NOT EXISTS <name> <definition>`. */
  definition: 'ON core.refresh_token (family_id) WHERE revoked_at IS NULL',
  table: 'core.refresh_token',
  columns: 1,
  column: 'family_id',
  predicate: '(revoked_at IS NULL)',
  unique: false,
  /** pg_get_indexdef always schema-qualifies the table (non-pretty form), so this text does not depend on search_path. */
  indexdef: 'CREATE INDEX refresh_token_live_family_idx ON core.refresh_token USING btree (family_id) WHERE (revoked_at IS NULL)',
});

export type ExpectedIndex = typeof REFRESH_TOKEN_LIVE_FAMILY_INDEX;

/**
 * Read-only. One row per index named $1 in schema core (at most one: index names are unique per schema), none when absent.
 * on_table is NULL (never true) if core.refresh_token itself is missing.
 */
export const LIVE_FAMILY_INDEX_STATE_SQL = `SELECT i.indisvalid AS valid, i.indisready AS ready,
       i.indrelid = to_regclass('core.refresh_token') AS on_table,
       i.indisunique AS is_unique,
       i.indnatts AS column_count,
       pg_get_indexdef(i.indexrelid, 1, false) AS first_column,
       pg_get_expr(i.indpred, i.indrelid) AS predicate,
       pg_get_indexdef(i.indexrelid) AS indexdef
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'core' AND c.relname = $1`;

export interface LiveFamilyIndexRow {
  valid: boolean;
  ready: boolean;
  on_table: boolean | null;
  is_unique: boolean;
  column_count: number;
  first_column: string | null;
  predicate: string | null;
  indexdef: string | null;
}

export interface LiveFamilyIndexState {
  state: 'ABSENT' | 'VALID' | 'INVALID';
  /** Every way the existing index differs from the approved one; empty when it matches (or is absent). */
  mismatches: string[];
}

/** Pure: compares one catalog row with the expected shape. Any difference is a mismatch (fail closed). */
export function liveFamilyIndexMismatches(row: LiveFamilyIndexRow, expected: ExpectedIndex = REFRESH_TOKEN_LIVE_FAMILY_INDEX): string[] {
  const out: string[] = [];
  if (row.on_table !== true) out.push(`table: not on ${expected.table}`);
  if (row.is_unique !== expected.unique) out.push(`uniqueness: expected ${expected.unique ? 'unique' : 'not unique'}, found ${row.is_unique ? 'unique' : 'not unique'}`);
  if (Number(row.column_count) !== expected.columns) out.push(`column count: expected ${expected.columns}, found ${row.column_count}`);
  if (row.first_column !== expected.column) out.push(`column: expected ${expected.column}, found ${row.first_column ?? '(none)'}`);
  if (row.predicate !== expected.predicate) out.push(`partial predicate: expected ${expected.predicate}, found ${row.predicate ?? '(none: not a partial index)'}`);
  if (row.indexdef !== expected.indexdef) out.push(`definition: expected "${expected.indexdef}", found "${row.indexdef ?? ''}"`);
  return out;
}

type Query = (sql: string, params: unknown[]) => Promise<LiveFamilyIndexRow[]>;

/** Runs the probe and classifies the result. Validity is indisvalid AND indisready, as before A1. */
export async function inspectLiveFamilyIndex(query: Query, expected: ExpectedIndex = REFRESH_TOKEN_LIVE_FAMILY_INDEX): Promise<LiveFamilyIndexState> {
  const rows = await query(LIVE_FAMILY_INDEX_STATE_SQL, [expected.name]);
  if (rows.length === 0) return { state: 'ABSENT', mismatches: [] };
  const row = rows[0]!;
  return { state: row.valid && row.ready ? 'VALID' : 'INVALID', mismatches: liveFamilyIndexMismatches(row, expected) };
}
