/**
 * Read-only database size report (idle-quiet E): where the space goes, before and after the daily retention job.
 *
 *   SIZE_REPORT_DATABASE_URL=postgres://... yarn db:size-report            # 20 largest tables / indexes / dead-tuple tables
 *   SIZE_REPORT_DATABASE_URL=postgres://... yarn db:size-report --top 50   # any N from 1 to 500
 *
 * Prints: the total database size; the largest tables (total = heap + TOAST + indexes, with the heap and index parts and
 * the planner's row estimate, pg_class.reltuples: -1 means "never analysed", never a count); the largest indexes; the
 * tables with the most dead tuples (pg_stat_user_tables, with the last vacuum / analyse); when the statistics were reset.
 *
 * READ ONLY, twice over: the session is opened with `default_transaction_read_only=on` (the connection factory's
 * `readOnly`), the script refuses to continue unless `SHOW default_transaction_read_only` says `on`, and every query runs
 * inside one `BEGIN READ ONLY` transaction. Every statement is a catalogue SELECT; no row of any table is read. It prints
 * no secret: no URL, host, user or password (the URL is read only from SIZE_REPORT_DATABASE_URL, never echoed, and errors
 * print only the SQLSTATE or the factory's own fixed message), no row values, no setting values. Schema, table and index
 * names are printed (workspace schemas are named `workspace_<id>`).
 *
 * Never point it at production without the owner's go-ahead: it is safe to run, but production access is the owner's call.
 *
 * LEAST PRIVILEGE (recommended): run it as a dedicated read-only login, not the owner or the runtime login: a role
 * granted only `pg_monitor` (or `pg_read_all_stats`) and CONNECT on the database. The size functions and the statistics
 * views need no table privilege, so such a role can neither read a row nor write one. The read-only session is a second
 * line, not a substitute for the role.
 *
 * SIDE CHANNEL (operator only): the report names `workspace_<id>` schemas with their sizes and row estimates, i.e. how
 * much data each tenant workspace holds. Only whoever runs it sees that (an operator who already has database access);
 * do not paste the output anywhere tenants or third parties can read it.
 */
import { Client } from 'pg';

import { createPgClientForUrl } from '../../postgres';

export const SIZE_REPORT_SQL = Object.freeze({
  readOnlyCheck: `SHOW default_transaction_read_only`,
  databaseSize: `SELECT pg_catalog.pg_database_size(pg_catalog.current_database())::text AS bytes`,
  statsReset: `SELECT coalesce(stats_reset::text, 'never (since cluster creation)') AS reset FROM pg_catalog.pg_stat_database WHERE datname = pg_catalog.current_database()`,
  largestTables: `
    SELECT n.nspname::text AS schema, c.relname::text AS name,
           pg_catalog.pg_total_relation_size(c.oid)::text AS total_bytes,
           pg_catalog.pg_relation_size(c.oid)::text AS table_bytes,
           pg_catalog.pg_indexes_size(c.oid)::text AS index_bytes,
           c.reltuples::bigint::text AS row_estimate
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'm')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
     ORDER BY pg_catalog.pg_total_relation_size(c.oid) DESC, n.nspname, c.relname
     LIMIT $1`,
  largestIndexes: `
    SELECT n.nspname::text AS schema, t.relname::text AS "table", c.relname::text AS name,
           pg_catalog.pg_relation_size(c.oid)::text AS bytes
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
      JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
     WHERE c.relkind IN ('i', 'I')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
     ORDER BY pg_catalog.pg_relation_size(c.oid) DESC, n.nspname, c.relname
     LIMIT $1`,
  deadTuples: `
    SELECT schemaname::text AS schema, relname::text AS name, n_live_tup::text AS live, n_dead_tup::text AS dead,
           coalesce(greatest(last_vacuum, last_autovacuum)::text, 'never') AS last_vacuum,
           coalesce(greatest(last_analyze, last_autoanalyze)::text, 'never') AS last_analyze
      FROM pg_catalog.pg_stat_user_tables
     WHERE n_dead_tup > 0
     ORDER BY n_dead_tup DESC, schemaname, relname
     LIMIT $1`,
});

export interface SizeReport {
  databaseBytes: number;
  statsReset: string;
  tables: Array<{ schema: string; name: string; totalBytes: number; tableBytes: number; indexBytes: number; rowEstimate: number }>;
  indexes: Array<{ schema: string; table: string; name: string; bytes: number }>;
  deadTuples: Array<{ schema: string; name: string; live: number; dead: number; lastVacuum: string; lastAnalyze: string }>;
}

export const SIZE_REPORT_DEFAULT_TOP = 20;
export const SIZE_REPORT_MAX_TOP = 500;

/** The report's connection: the factory's read-only session (default_transaction_read_only=on), 60 s statement timeout. */
export function createSizeReportClient(url: string): Client {
  return createPgClientForUrl(url, 'the size report database URL', { purpose: 'size-report', readOnly: true, statementTimeoutMs: 60_000 });
}

/** Runs every query in one READ ONLY transaction on a client already connected; refuses a session that is not read-only. */
export async function collectSizeReport(client: Pick<Client, 'query'>, top = SIZE_REPORT_DEFAULT_TOP): Promise<SizeReport> {
  const limit = Math.min(Math.max(Math.trunc(top) || SIZE_REPORT_DEFAULT_TOP, 1), SIZE_REPORT_MAX_TOP);
  const ro = (await client.query<{ default_transaction_read_only: string }>(SIZE_REPORT_SQL.readOnlyCheck)).rows[0]?.default_transaction_read_only;
  if (ro !== 'on') throw new Error('size report: the session is not read-only (default_transaction_read_only is not on); refusing to run');
  await client.query('BEGIN READ ONLY');
  try {
    const databaseBytes = Number((await client.query<{ bytes: string }>(SIZE_REPORT_SQL.databaseSize)).rows[0]?.bytes ?? 0);
    const statsReset = (await client.query<{ reset: string }>(SIZE_REPORT_SQL.statsReset)).rows[0]?.reset ?? 'unknown';
    const tables = (
      await client.query<{ schema: string; name: string; total_bytes: string; table_bytes: string; index_bytes: string; row_estimate: string }>(SIZE_REPORT_SQL.largestTables, [limit])
    ).rows.map((r) => ({
      schema: r.schema,
      name: r.name,
      totalBytes: Number(r.total_bytes),
      tableBytes: Number(r.table_bytes),
      indexBytes: Number(r.index_bytes),
      rowEstimate: Number(r.row_estimate),
    }));
    const indexes = (await client.query<{ schema: string; table: string; name: string; bytes: string }>(SIZE_REPORT_SQL.largestIndexes, [limit])).rows.map((r) => ({
      schema: r.schema,
      table: r.table,
      name: r.name,
      bytes: Number(r.bytes),
    }));
    const deadTuples = (
      await client.query<{ schema: string; name: string; live: string; dead: string; last_vacuum: string; last_analyze: string }>(SIZE_REPORT_SQL.deadTuples, [limit])
    ).rows.map((r) => ({ schema: r.schema, name: r.name, live: Number(r.live), dead: Number(r.dead), lastVacuum: r.last_vacuum, lastAnalyze: r.last_analyze }));
    await client.query('COMMIT');
    return { databaseBytes, statsReset, tables, indexes, deadTuples };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} kB`;
}

export function formatSizeReport(r: SizeReport): string[] {
  const rows = (n: number) => (n < 0 ? 'unknown (never analysed)' : `~${n}`);
  return [
    `database size: ${formatBytes(r.databaseBytes)}`,
    `statistics since: ${r.statsReset}`,
    `largest ${r.tables.length} tables (total = heap + TOAST + indexes; rows are planner estimates):`,
    ...r.tables.map((t) => `  ${t.schema}.${t.name}  total=${formatBytes(t.totalBytes)}  heap=${formatBytes(t.tableBytes)}  indexes=${formatBytes(t.indexBytes)}  rows=${rows(t.rowEstimate)}`),
    `largest ${r.indexes.length} indexes:`,
    ...r.indexes.map((i) => `  ${i.schema}.${i.table}.${i.name}  size=${formatBytes(i.bytes)}`),
    `tables with the most dead tuples (${r.deadTuples.length}):`,
    ...r.deadTuples.map((d) => `  ${d.schema}.${d.name}  dead=${d.dead}  live=${d.live}  last vacuum=${d.lastVacuum}  last analyse=${d.lastAnalyze}`),
  ];
}

/** `--top N` from argv (default 20, bounded 1..500). */
export function topFromArgv(argv: readonly string[]): number {
  const i = argv.indexOf('--top');
  if (i < 0) return SIZE_REPORT_DEFAULT_TOP;
  const n = Number(argv[i + 1]);
  if (!Number.isInteger(n) || n < 1 || n > SIZE_REPORT_MAX_TOP) throw new Error(`--top must be an integer from 1 to ${SIZE_REPORT_MAX_TOP}`);
  return n;
}

/** Error text without connection details: a SQLSTATE, or a message only when it is one of this file's own fixed texts. */
export function safeErrorText(error: unknown): string {
  const e = error as { code?: unknown; message?: unknown } | null | undefined;
  if (typeof e?.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) return `SQLSTATE ${e.code}`;
  const message = typeof e?.message === 'string' ? e.message : '';
  if (/^(size report: |--top must be |SIZE_REPORT_DATABASE_URL is required)/.test(message)) return message;
  return error instanceof Error ? error.name : 'Error';
}

async function main(): Promise<void> {
  const url = process.env.SIZE_REPORT_DATABASE_URL?.trim();
  if (!url) throw new Error('SIZE_REPORT_DATABASE_URL is required. There is no fallback.');
  const top = topFromArgv(process.argv.slice(2));
  const client = createSizeReportClient(url);
  await client.connect();
  try {
    for (const line of formatSizeReport(await collectSizeReport(client, top))) console.log(line);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(`size report failed: ${safeErrorText(error)}`);
    process.exitCode = 1;
  });
}
