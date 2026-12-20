import { workspaceSchemaName } from '../../../engine/core-modules/tenant/schema-resolver.service';
import { assertJestNodeEnv, DISPOSABLE_TEST_DATABASE_SETTING, probeDatabaseIdentity, resolveIntegrationTestDatabase, TestDatabaseConfigError } from '../../../database/typeorm/core/test-database-guard';

/**
 * Part C1 fixture helpers (Part C4: one schema per workspace is the only mode): a business row a suite seeds must land where
 * the application reads it, the workspace's own schema.
 *
 * Prefer seeding through the tenant context with UNQUALIFIED table names (the product's own routing). Use `businessTable`
 * only where a fixture must write through the superuser fixture connection (adminDataSource, search_path core), e.g. to
 * bypass an RLS WITH CHECK that the product satisfies through a flow the suite does not replay.
 */

/** The 21 workspace business tables (the same set as WORKSPACE_TABLE_NAMES + venue_manager_staff). */
const BUSINESS_TABLES = new Set([
  'attendance', 'attendance_correction', 'job_offer', 'job_role', 'manager_venue', 'payroll_record', 'payroll_run',
  'payroll_run_line', 'payslip', 'payslip_document', 'replacement_request', 'shift', 'shift_assignment', 'shift_report',
  'shift_request_staff', 'shift_staff_review', 'staff_profile', 'user_note', 'venue', 'venue_manager_staff', 'venue_role_rate',
]);

/** The schema that holds `workspaceId`'s business rows: `workspace_<32 hex>`. */
export function businessSchema(workspaceId: string): string {
  return workspaceSchemaName(workspaceId);
}

/** `"<schema>"."<table>"` for a fixture statement. Only the 21 business tables; the schema name is derived, never input. */
export function businessTable(workspaceId: string, table: string): string {
  if (!BUSINESS_TABLES.has(table)) throw new Error(`businessTable: "${table}" is not a workspace business table`);
  return `"${businessSchema(workspaceId)}"."${table}"`;
}

/** The minimal query surface of the superuser fixture connection (a TypeORM DataSource or EntityManager: rows as an array). */
export interface FixtureQueryable {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

/**
 * For a superuser fixture statement that knows only a row id (not its workspace): the qualified table that holds the row: the
 * READY workspace schema that contains the id, newest workspace first (the fixture usually just created it). When no schema
 * has it (or there is no id) it is the newest READY workspace's table, so a lookup finds nothing and an update changes
 * nothing, as the empty core copy used to (§84 C5 dropped the core copies). The schema name comes from the registry and must
 * match the derived `workspace_<32 hex>` form; with no READY workspace at all it throws.
 */
export async function businessTableOf(admin: FixtureQueryable, table: string, id: string | null | undefined): Promise<string> {
  if (!BUSINESS_TABLES.has(table)) throw new Error(`businessTableOf: "${table}" is not a workspace business table`);
  const schemas = (
    (await admin.query(`SELECT schema_name FROM core.workspace_schema_registry WHERE status = 'READY' ORDER BY created_at DESC`)) as Array<{
      schema_name: string;
    }>
  )
    .map((r) => r.schema_name)
    .filter((schema) => /^workspace_[0-9a-f]{32}$/.test(schema));
  if (!schemas.length) throw new Error(`businessTableOf: no READY workspace schema holds ${table} (there is no core copy since §84 C5)`);
  if (id) {
    for (const schema of schemas) {
      const hit = (await admin.query(`SELECT 1 FROM "${schema}"."${table}" WHERE id = $1`, [id])) as unknown[];
      if (hit.length) return `"${schema}"."${table}"`;
    }
  }
  return `"${schemas[0]}"."${table}"`;
}

/**
 * §84 C5: every READY workspace's copy of `table` (`"<schema>"."<table>"`), for a "no tenant context reads zero rows" check that
 * used to read the core copy. Names come from the registry and must match the derived `workspace_<32 hex>` form.
 */
export async function readyBusinessTables(admin: FixtureQueryable, table: string): Promise<string[]> {
  if (!BUSINESS_TABLES.has(table)) throw new Error(`readyBusinessTables: "${table}" is not a workspace business table`);
  const rows = (await admin.query(`SELECT schema_name FROM core.workspace_schema_registry WHERE status = 'READY' ORDER BY created_at DESC`)) as Array<{
    schema_name: string;
  }>;
  const schemas = rows.map((r) => r.schema_name).filter((schema) => /^workspace_[0-9a-f]{32}$/.test(schema));
  if (!schemas.length) throw new Error(`readyBusinessTables: no READY workspace schema holds ${table}`);
  return schemas.map((schema) => `"${schema}"."${table}"`);
}

/**
 * §84 C5: rows of `table` matching `where` (a fixed SQL predicate of the calling spec, values as $n `params`) summed over every
 * READY workspace's copy: what a count over the old core copy used to answer.
 */
export async function countInEveryWorkspace(admin: FixtureQueryable, table: string, where: string, params: unknown[] = []): Promise<number> {
  let n = 0;
  for (const qualified of await readyBusinessTables(admin, table)) {
    const rows = (await admin.query(`SELECT count(*)::int AS n FROM ${qualified} WHERE ${where}`, params)) as Array<{ n: number }>;
    n += Number(rows[0]?.n ?? 0);
  }
  return n;
}

/** The schema part of a `"<schema>"."<table>"` returned above, re-quoted (for a sibling table in the same workspace). */
export function siblingTable(qualified: string, table: string): string {
  if (!BUSINESS_TABLES.has(table)) throw new Error(`siblingTable: "${table}" is not a workspace business table`);
  const m = /^"(workspace_[0-9a-f]{32})"\."[a-z_]+"$/.exec(qualified);
  if (!m) throw new Error('siblingTable: not a qualified business table');
  return `"${m[1]}"."${table}"`;
}

/**
 * Part C1 (C1b): tears down a fixture workspace's schema so the suite can delete the workspace (or its owner) afterwards, or
 * free the catalogue at the end of a suite. The superuser fixture connection only (DROP SCHEMA ... CASCADE, then the
 * registry row, whose RESTRICT foreign key otherwise refuses deleting `core.manager_workspace`). The append-only migration
 * ledger keeps its rows (it has no foreign key to the workspace). The schema name is derived and validated, never input.
 * Never product code: the product has no deprovisioning path yet (C4/C5).
 */
export async function dropFixtureWorkspaceSchema(admin: FixtureQueryable, workspaceId: string): Promise<void> {
  const schema = workspaceSchemaName(workspaceId);
  if (!/^workspace_[0-9a-f]{32}$/.test(schema)) throw new Error('dropFixtureWorkspaceSchema: not a workspace schema name');
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.query(`DELETE FROM core.workspace_schema_registry WHERE workspace_id = $1`, [workspaceId]);
}

/**
 * Release 0.7.0: a spec that needs the PRE-cutover world (core copies writable, workspaces not marked verified at creation).
 * The in-band CI database was built by a 0.7.0 start with HWS on, which wrote the one-way activation sentinel; this removes
 * it as the cluster superuser (test-only: production never removes it) for the calling spec, and the returned function puts
 * back exactly what was there. Call it in beforeAll BEFORE creating the spec's workspaces, and the restore in afterAll.
 */
/**
 * The guard every test-only touch of the activation sentinel goes through (withCutoverInactive, the C3 spec's deactivate):
 * NODE_ENV=test, the validated TEST pair (the existing test-database guard), and the connection must be on that TEST database
 * — the same database NAME and the same CLUSTER (system_identifier, probed through the TEST app URL: the endpoint, not only
 * the name) — carrying the database-level disposable marker (read from the catalog, as the Jest globalSetup reads it).
 * Anything else throws before the sentinel is touched, so a real deployment's sentinel can never be removed.
 */
export async function assertCutoverFixtureDatabase(admin: FixtureQueryable): Promise<void> {
  assertJestNodeEnv(process.env);
  const resolved = resolveIntegrationTestDatabase(process.env);
  const [id] = (await admin.query(
    `SELECT current_database() AS db, (SELECT system_identifier::text FROM pg_control_system()) AS sid,
            (SELECT split_part(cfg, '=', 2) FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) cfg
              WHERE d.datname = current_database() AND s.setrole = 0 AND split_part(cfg, '=', 1) = $1 LIMIT 1) AS marker`,
    [DISPOSABLE_TEST_DATABASE_SETTING],
  )) as Array<{ db: string; sid: string | null; marker: string | null }>;
  const app = await probeDatabaseIdentity(resolved.appUrl, 'TEST_DATABASE_URL');
  if (!id || id.db !== resolved.app.database || id.db !== app.database || !id.sid || id.sid !== app.systemIdentifier || id.marker !== 'true') {
    throw new TestDatabaseConfigError('the activation sentinel may be touched only on the marked disposable TEST database (name, cluster and marker checked); nothing was changed. Refusing.');
  }
}

export async function withCutoverInactive(admin: FixtureQueryable): Promise<() => Promise<void>> {
  await assertCutoverFixtureDatabase(admin);
  const rows = (await admin.query('SELECT count(*)::int AS n FROM core.hws_cutover_activation')) as Array<{ n: number }>;
  const wasActive = Number(rows[0]?.n ?? 0) > 0;
  await admin.query('DELETE FROM core.hws_cutover_activation');
  return async () => {
    if (wasActive) await admin.query('INSERT INTO core.hws_cutover_activation DEFAULT VALUES ON CONFLICT DO NOTHING');
  };
}
