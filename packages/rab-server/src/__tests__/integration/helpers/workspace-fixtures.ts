import { Client } from 'pg';

import { ProvisionOptions, provisionWorkspaceSchema, WORKSPACE_TEMPLATE_TABLES } from '../../../database/typeorm/workspace-schema/provision-workspace-schema';
import { modulesThrough } from '../../../database/typeorm/workspace-schema/workspace-schema-modules';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../../engine/core-modules/upgrade/upgrade-commands/registry';
import type { WorkspaceUpgradeCommand } from '../../../engine/core-modules/upgrade/upgrade-commands/workspace-upgrade-command';
import { registryKeyRelease } from '../../../engine/core-modules/upgrade/upgrade-registry-key';
import { compareVersions } from '../../../engine/core-modules/upgrade/upgrade-version';
import { trackFixtureOrganisation, trackFixtureWorkspace } from './fixture-workspace-tracker';

/**
 * Wave 2 lane S2: shared fixtures for the workspace-schema migrator, namespace and constraint suites. Every helper takes
 * the disposable database's bootstrap-superuser client (`admin`) or URLs resolved through resolveIntegrationTestDatabase.
 */
export interface SeededWorkspace {
  id: string;
  org: string;
  owner: string;
  schema: string;
  label: string;
}

/** Part D: a workspace upgrade registry with no structural command: the provisioners build the frozen level-20 template. */
export const FROZEN_TEMPLATE_REGISTRY: Readonly<Record<string, readonly never[]>> = Object.freeze({});

/**
 * The workspace registry an image released before `release` knows: this code's registry without that or any later minor
 * release's commands (a 0.7.x image never knows 0.8.0's structural commands, so they never follow a 0.7 test registry).
 */
export function workspaceRegistryBefore(release: string): Record<string, readonly WorkspaceUpgradeCommand[]> {
  return Object.fromEntries(Object.entries(WORKSPACE_UPGRADE_COMMANDS).filter(([key]) => compareVersions(registryKeyRelease(key), release) < 0));
}

/** Organisation + active owner user + a CREATING workspace whose subdomain (and org slug) is `label`. */
export async function seedWorkspace(admin: Client, label: string, opts: { orgSlug?: string } = {}): Promise<SeededWorkspace> {
  const r = await admin.query(
    `WITH o AS (INSERT INTO core.organisation(name, slug) VALUES ($1::text, $2::text) RETURNING id),
          u AS (INSERT INTO core."user"(organisation_id, email, first_name, last_name, status)
                SELECT id, $1::text || '@s2.invalid', 'S2', 'Owner', 'active' FROM o RETURNING id, organisation_id)
     INSERT INTO core.manager_workspace(organisation_id, owner_user_id, name, subdomain, status, schema_status)
     SELECT organisation_id, id, $1::text, $1::text, 'active', 'CREATING' FROM u RETURNING id, organisation_id, owner_user_id`,
    [label, opts.orgSlug ?? label],
  );
  const row = r.rows[0];
  // Removed by the per-file environment when the file is done (fixture-schema-cleanup-environment.ts): its schema dropped AND
  // its registry row deleted. A spec's own afterAll that only drops the schema (dropWorkspaceSchema) leaves the READY
  // registry row, which the upgrade status reads as a not-adopted workspace: every later file on the same in-band database
  // then sees `failed` (ledger-http LH-1, run 48551248899: constraint-regression). The fleet invariant there names such a file.
  trackFixtureWorkspace(String(row.id));
  trackFixtureOrganisation(String(row.organisation_id));
  return { id: row.id, org: row.organisation_id, owner: row.owner_user_id, schema: `workspace_${String(row.id).replace(/-/g, '')}`, label };
}

/** Server path: core.provision_workspace as crewflow_app with the server-bound GUCs. Returns the function's outcome. */
export async function provisionServerPath(appUrl: string, ws: SeededWorkspace): Promise<string> {
  const app = new Client({ connectionString: appUrl });
  await app.connect();
  try {
    await app.query('BEGIN');
    await app.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.user_id', $2, true)`, [ws.org, ws.owner]);
    const { rows } = await app.query('SELECT core.provision_workspace($1) AS o', [ws.id]);
    await app.query('COMMIT');
    return rows[0].o;
  } finally {
    await app.end();
  }
}

/**
 * TypeScript provisioner as crewflow (the Worker reconciler path). Part D: `options.workspaceRegistry` (NODE_ENV=test only)
 * picks the template; `FROZEN_TEMPLATE_REGISTRY` builds the frozen module-20 template (structure level 20), as every
 * workspace was built before the first structural workspace command.
 */
export async function provisionTypeScript(adminUrl: string, ws: SeededWorkspace, options: ProvisionOptions = {}): Promise<string> {
  const c = new Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query('SET ROLE crewflow');
    return (await provisionWorkspaceSchema(c, ws.id, options)).outcome;
  } finally {
    await c.end();
  }
}

/**
 * Reproduces a workspace built BEFORE the ledger existed (the pre-wave-2 provisioners): modules 1..14, the binding
 * CHECKs, READY at schema_version 1 — and no ledger row, module_version 0. Runs as crewflow like the real provisioner.
 */
export async function provisionLegacyV14(adminUrl: string, ws: SeededWorkspace): Promise<void> {
  const c = new Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query('SET ROLE crewflow');
    await c.query('BEGIN');
    await c.query(`SELECT set_config('rab.organisation_id', $1, true)`, [ws.org]);
    await c.query('SELECT core.begin_workspace_schema_attempt($1)', [ws.id]);
    await c.query('SELECT core.register_workspace_schema($1)', [ws.id]);
    await c.query('SELECT core.provision_workspace_schema($1)', [ws.id]);
    await c.query('COMMIT');
    await c.query('BEGIN');
    await c.query(`SELECT set_config('rab.organisation_id', $1, true)`, [ws.org]);
    for (const m of modulesThrough(14)) await c.query(m.sql(ws.schema));
    for (const t of WORKSPACE_TEMPLATE_TABLES) {
      await c.query(
        `ALTER TABLE ${ws.schema}.${t} ADD CONSTRAINT ${t}_workspace_bound CHECK (workspace_id IS NOT NULL AND workspace_id = '${ws.id}'::uuid)`,
      );
    }
    await c.query('SELECT core.mark_workspace_schema_ready($1, 1)', [ws.id]);
    await c.query('COMMIT');
  } catch (error) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await c.end();
  }
}

export async function sqlstateOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ACCEPTED';
  } catch (e) {
    return (e as { code?: string }).code ?? 'NO-CODE';
  }
}

/** Full error facts (SQLSTATE + constraint name) of a refused statement. */
export async function refusalOf(p: Promise<unknown>): Promise<{ code: string; constraint?: string }> {
  try {
    await p;
    return { code: 'ACCEPTED' };
  } catch (e) {
    const err = e as { code?: string; constraint?: string };
    return { code: err.code ?? 'NO-CODE', constraint: err.constraint };
  }
}

/** Registry facts read as superuser (no RLS). */
export async function registryOf(admin: Client, workspaceId: string) {
  const { rows } = await admin.query(
    `SELECT status, schema_version, module_version, expected_fingerprint, observed_fingerprint, drift_status, drift_detail, migration_error
       FROM core.workspace_schema_registry WHERE workspace_id = $1`,
    [workspaceId],
  );
  return rows[0];
}

export async function ledgerOf(admin: Client, workspaceId: string) {
  const { rows } = await admin.query(
    `SELECT module_id, version, status, attempt, error_class, previous_version, target_version
       FROM core.workspace_schema_migration WHERE workspace_id = $1 ORDER BY version, attempt`,
    [workspaceId],
  );
  return rows as Array<{ module_id: string; version: number; status: string; attempt: number; error_class: string | null; previous_version: number; target_version: number }>;
}

/** Drops a schema left by a test (superuser), plus the registry/ledger-free workspace rows are left (harmless). */
export async function dropWorkspaceSchema(admin: Client, schema: string): Promise<void> {
  if (!/^workspace_[0-9a-f]{32}$/.test(schema)) throw new Error('refusing to drop a non-workspace schema');
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
}

/**
 * The instance (workspace_id IS NULL) logbook rows whose name matches one of `patterns` (LIKE), captured whole before a spec
 * that must delete them (to model an older database) does so. The returned function puts exactly those rows back, ids and
 * timestamps included; run it after the spec's own rows are gone. Without it a later spec file on the shared in-band
 * database sees, for example, the real `0.7.0_HwsCutover` instance row of the CI database build missing and re-runs it.
 */
export async function captureInstanceRows(admin: Client, patterns: readonly string[]): Promise<() => Promise<void>> {
  const { rows } = await admin.query(
    `SELECT pg_catalog.to_jsonb(u) AS r FROM core.upgrade_migration u WHERE u.workspace_id IS NULL AND u.name LIKE ANY ($1::text[]) ORDER BY u.created_at, u.attempt`,
    [patterns],
  );
  const saved = rows.map((x: { r: unknown }) => x.r);
  return async () => {
    if (!saved.length) return;
    await admin.query(
      `INSERT INTO core.upgrade_migration SELECT * FROM pg_catalog.jsonb_populate_recordset(NULL::core.upgrade_migration, $1::jsonb) ON CONFLICT DO NOTHING`,
      [JSON.stringify(saved)],
    );
  };
}

/**
 * Release 0.8.0 (lead ruling on #353, test restatement): the shared CI database is built by THIS code's start, so its
 * logbook holds instance rows executed by 0.8.0 (its own migrations step, and the 0.7.0 steps its fresh install replayed).
 * An UpgradeRun a spec pins to an older release reads them as newer versions: decision `rollback`, nothing run. Fixture only
 * (the disposable cluster's superuser, a disposable database): removes exactly the instance rows executed by a version newer
 * than `pinned`, and returns a function that puts back exactly those rows (any instance row the spec left under the same
 * (name, attempt) is removed first, so the logbook ends as it was found for those keys).
 */
export async function hideInstanceRowsNewerThan(admin: Client, pinned: string): Promise<() => Promise<void>> {
  const { rows } = await admin.query(
    `SELECT u.id::text AS id, u.executed_by_version AS v, pg_catalog.to_jsonb(u) AS r FROM core.upgrade_migration u WHERE u.workspace_id IS NULL ORDER BY u.created_at, u.attempt`,
  );
  const newer = (rows as Array<{ id: string; v: string; r: { name: string; attempt: number } }>).filter((x) => compareVersions(x.v, pinned) > 0);
  if (newer.length) await admin.query('DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL AND id::text = ANY ($1::text[])', [newer.map((x) => x.id)]);
  return async () => {
    if (!newer.length) return;
    await admin.query(
      `DELETE FROM core.upgrade_migration u USING pg_catalog.jsonb_to_recordset($1::jsonb) AS k(name text, attempt integer) WHERE u.workspace_id IS NULL AND u.name = k.name AND u.attempt = k.attempt`,
      [JSON.stringify(newer.map((x) => ({ name: x.r.name, attempt: x.r.attempt })))],
    );
    await admin.query(`INSERT INTO core.upgrade_migration SELECT * FROM pg_catalog.jsonb_populate_recordset(NULL::core.upgrade_migration, $1::jsonb)`, [JSON.stringify(newer.map((x) => x.r))]);
  };
}

/** A superuser query: a pg Client's (`{ rows }`) or a TypeORM DataSource's (rows array). */
type FixtureQuery = { query: (sql: string, params?: unknown[]) => Promise<unknown> };
const rowsOf = (r: unknown): Array<Record<string, unknown>> => (Array.isArray(r) ? r : ((r as { rows?: Array<Record<string, unknown>> }).rows ?? []));

/**
 * Fixture only (the disposable cluster's superuser: RLS and the core fence do not apply to it): sets one workspace's
 * core.hws_cutover_state to `state` ('started', 'verified', or null = no row: a workspace not cut over yet), and returns a
 * function that puts back exactly the row it found. On an HWS-on CI database the cutover is active, so every workspace
 * created there is already 'verified' (core.hws_cutover_new_workspace_trg); a spec modelling another state must override it
 * and restore it rather than INSERT (duplicate key) or DELETE (the workspace would no longer be served: fail closed).
 */
export async function overrideCutoverState(
  admin: FixtureQuery,
  workspaceId: string,
  organisationId: string,
  state: 'started' | 'verified' | null,
): Promise<() => Promise<void>> {
  const saved = rowsOf(
    await admin.query(`SELECT pg_catalog.to_jsonb(s) AS r FROM core.hws_cutover_state s WHERE s.workspace_id = $1`, [workspaceId]),
  ).map((x) => x.r);
  if (state === null) await admin.query(`DELETE FROM core.hws_cutover_state WHERE workspace_id = $1`, [workspaceId]);
  else
    await admin.query(
      `INSERT INTO core.hws_cutover_state (workspace_id, organisation_id, state, verified_at)
       VALUES ($1, $2, $3, CASE WHEN $3 = 'verified' THEN pg_catalog.now() END)
       ON CONFLICT (workspace_id) DO UPDATE SET state = EXCLUDED.state, verified_at = EXCLUDED.verified_at`,
      [workspaceId, organisationId, state],
    );
  return async () => {
    await admin.query(`DELETE FROM core.hws_cutover_state WHERE workspace_id = $1`, [workspaceId]);
    if (saved.length) {
      await admin.query(`INSERT INTO core.hws_cutover_state SELECT * FROM pg_catalog.jsonb_populate_record(NULL::core.hws_cutover_state, $1::jsonb)`, [
        JSON.stringify(saved[0]),
      ]);
    }
  };
}
