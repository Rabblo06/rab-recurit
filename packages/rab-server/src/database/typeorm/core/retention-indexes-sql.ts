// sql-injection-reviewed-file: SQL definition module (database layer). No interpolation: fixed index definitions and one parameterised catalog probe.
/**
 * FROZEN with migration RetentionIndexes1786724550000 (never edited after merge; a change is a new file + migration).
 * Phase D-1 retention (SQL-REVIEW §93.0, owner H49): the two indexes the notification and login-history purges scan, and
 * the catalog probe that recognises them by definition (owner decision A1, 2026-12-19), not by name only.
 */
export interface RetentionIndex {
  name: string;
  table: string;
  owner: string;
  columns: readonly string[];
  definition: string;
}

export const RETENTION_INDEXES: readonly RetentionIndex[] = Object.freeze([
  {
    name: 'notification_org_created_idx',
    table: 'notification',
    owner: 'crewflow',
    columns: ['organisation_id', 'created_at'],
    definition: 'ON core.notification (organisation_id, created_at)',
  },
  {
    name: 'login_history_created_at_idx',
    table: 'login_history',
    owner: 'rab_secure_owner',
    columns: ['created_at'],
    definition: 'ON core.login_history (created_at)',
  },
]);

/** Read-only catalog probe of one named core index: validity, owners and the facts that define it. */
export const RETENTION_INDEX_PROBE_SQL = `SELECT i.indisvalid AS valid, i.indisready AS ready,
       t.relname::text AS table_name, tn.nspname::text AS table_schema,
       pg_get_userbyid(c.relowner)::text AS index_owner, pg_get_userbyid(t.relowner)::text AS table_owner,
       am.amname::text AS method, i.indisunique AS is_unique, (i.indpred IS NOT NULL) AS partial, (i.indexprs IS NOT NULL) AS expression,
       ARRAY(SELECT pg_get_indexdef(i.indexrelid, k, true) FROM generate_series(1, i.indnatts) AS k ORDER BY k)::text[] AS columns
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_class t ON t.oid = i.indrelid
  JOIN pg_namespace tn ON tn.oid = t.relnamespace
  JOIN pg_am am ON am.oid = c.relam
 WHERE n.nspname = 'core' AND c.relname = $1`;

export interface RetentionIndexProbeRow {
  valid: boolean;
  ready: boolean;
  table_name: string;
  table_schema: string;
  index_owner: string;
  table_owner: string;
  method: string;
  is_unique: boolean;
  partial: boolean;
  expression: boolean;
  columns: string[];
}

/** What differs between a found index and the approved one (empty = the approved definition). */
export function retentionIndexMismatches(index: RetentionIndex, row: RetentionIndexProbeRow): string[] {
  const out: string[] = [];
  if (row.table_schema !== 'core' || row.table_name !== index.table) out.push(`on ${row.table_schema}.${row.table_name}, not core.${index.table}`);
  if (row.method !== 'btree') out.push(`method ${row.method}, not btree`);
  if (row.is_unique) out.push('unique');
  if (row.partial) out.push('partial');
  if (row.expression) out.push('expression');
  if (JSON.stringify(row.columns) !== JSON.stringify(index.columns)) out.push(`columns (${row.columns.join(', ')}), not (${index.columns.join(', ')})`);
  return out;
}
