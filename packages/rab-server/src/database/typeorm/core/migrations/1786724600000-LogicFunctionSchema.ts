import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';

/**
 * Settings → Apps → Custom → Logic functions (owner prompt 2026-12-25, docs/plans/apps/CREWFLOW_APPS_NEW_FUNCTION_PROMPT.md).
 * DRAFT: owner SQL review first (plan-docs/apps-fn-SQL-DRAFT.md). Not production-approved (N1).
 *
 * `core.logic_function` (tenant-scoped, ENABLE + FORCE RLS in THIS migration, owner `crewflow`): a user's PRIVATE logic
 * functions — one row per function, owned by exactly one user in one workspace of one organisation.
 *   - `source` is the limited expression-language program the editor shows as index.ts (≤ 16,384 UTF-8 bytes). The
 *     database never interprets it; the API's parser / allow-list interpreter (modules/logic-function/runner) does, and
 *     nothing ever evaluates it as JavaScript.
 *   - `guided` (guided mode: one permitted lookup), `triggers` (HTTP / Cron / Database event / Workflow action SETTINGS) and
 *     `ai_parameters` are bounded JSON (≤ 8,192 bytes each), validated by the API on every save. Trigger settings are INERT:
 *     no route, schedule, listener or job reads this table. `ai_tool_enabled` exposes the function to its OWNER's AI chat;
 *     the AI tool registry re-checks the AI gates and the lookup's permission at every invocation.
 *   - `version` starts at 1 and the API bumps it on every update (optimistic concurrency: a stale save is a 409).
 *   - delete is SOFT (`deleted_at`, set by the owner's confirmed delete, which also turns the AI tool off — CHECK). A
 *     deleted row is invisible to every API read. No retention period is decided yet (owner question, flagged in the SQL
 *     draft): the row goes only with its user or workspace (ON DELETE CASCADE).
 *   - name: the AI skill slug rule `^[a-z][a-z0-9-]{1,47}$`; unique per (owner, organisation, workspace) among LIVE rows
 *     (partial unique index), so a deleted function's name can be reused.
 *
 * Isolation:
 *   - composite foreign keys bind the owner AND the workspace to the same organisation (no cross-organisation reference can
 *     be stored), as core.navigation_layout does;
 *   - RLS (layers 4–5; with no tenant context every predicate is NULL ⇒ zero rows, writes refused):
 *       SELECT  organisation = core.current_org() AND workspace = core.current_workspace() AND owner = core.current_uid()
 *               — private per owner: another member of the same workspace reads 0 rows, counts included;
 *       INSERT  the same AND core.ai_actor_eligible() (CEO or CURRENT Initial Manager, the predicate on every AI insert);
 *       UPDATE  USING the same owner predicate; WITH CHECK the owner predicate AND core.ai_actor_eligible() (no row can be
 *               moved to another owner, workspace or organisation, and a user who lost AI eligibility cannot change one);
 *       DELETE  no policy and no grant (soft delete is an UPDATE; hard deletes happen only through the cascades, which run
 *               as the table owner).
 *
 * Grants to `crewflow_app` (least privilege): SELECT; INSERT on the twelve writable columns (never id, version,
 * created_at, updated_at, deleted_at); UPDATE on the content columns, version, updated_at and deleted_at (never id,
 * organisation_id, workspace_id, owner_user_id or created_at). No DELETE, TRUNCATE, REFERENCES or TRIGGER.
 * A post-condition refuses to record the migration on drift.
 *
 * SECURITY TRADE-OFF (recorded in the SQL draft): no owner-login grant-parity trigger. Under the owner login the runtime
 * holds crewflow's table privileges, so it could hard-DELETE or rewrite id / created_at of the CALLER'S OWN rows; FORCE
 * RLS still binds it to organisation + workspace + owner on every path, so no other user's row is reachable.
 */
const ORG = 'organisation_id = core.current_org()';
const OWNER = `${ORG} AND workspace_id = core.current_workspace() AND owner_user_id = core.current_uid()`;
const INSERT_COLUMNS = [
  'organisation_id', 'workspace_id', 'owner_user_id', 'name', 'description', 'timeout_seconds', 'mode', 'source', 'guided', 'triggers',
  'ai_tool_enabled', 'ai_parameters',
];
const UPDATE_COLUMNS = [
  'version', 'name', 'description', 'timeout_seconds', 'mode', 'source', 'guided', 'triggers', 'ai_tool_enabled', 'ai_parameters',
  'updated_at', 'deleted_at',
];

export class LogicFunctionSchema1786724600000 implements MigrationInterface {
  name = 'LogicFunctionSchema1786724600000';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE core.logic_function (
        id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        organisation_id  uuid        NOT NULL,
        workspace_id     uuid        NOT NULL,
        owner_user_id    uuid        NOT NULL,
        version          integer     NOT NULL DEFAULT 1,
        name             text        NOT NULL,
        description      text        NOT NULL DEFAULT '',
        timeout_seconds  integer     NOT NULL DEFAULT 300,
        mode             text        NOT NULL,
        source           text        NOT NULL DEFAULT '',
        guided           jsonb,
        triggers         jsonb       NOT NULL DEFAULT '{}'::jsonb,
        ai_tool_enabled  boolean     NOT NULL DEFAULT false,
        ai_parameters    jsonb       NOT NULL DEFAULT '[]'::jsonb,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT logic_function_owner_fkey FOREIGN KEY (owner_user_id, organisation_id)
          REFERENCES core."user"(id, organisation_id) ON DELETE CASCADE,
        CONSTRAINT logic_function_workspace_fkey FOREIGN KEY (workspace_id, organisation_id)
          REFERENCES core.manager_workspace(id, organisation_id) ON DELETE CASCADE,
        CONSTRAINT logic_function_version_check CHECK (version >= 1),
        CONSTRAINT logic_function_name_check CHECK (name ~ '^[a-z][a-z0-9-]{1,47}$'),
        CONSTRAINT logic_function_description_check CHECK (length(description) <= 300),
        CONSTRAINT logic_function_timeout_check CHECK (timeout_seconds BETWEEN 1 AND 900),
        CONSTRAINT logic_function_mode_check CHECK (mode IN ('code', 'guided')),
        CONSTRAINT logic_function_source_check CHECK (octet_length(source) <= 16384 AND (mode = 'guided' OR length(source) > 0)),
        CONSTRAINT logic_function_guided_check CHECK (
          (mode = 'guided') = (guided IS NOT NULL)
          AND (guided IS NULL OR (jsonb_typeof(guided) = 'object' AND octet_length(guided::text) <= 8192))
        ),
        CONSTRAINT logic_function_triggers_check CHECK (jsonb_typeof(triggers) = 'object' AND octet_length(triggers::text) <= 8192),
        CONSTRAINT logic_function_ai_parameters_check CHECK (
          jsonb_typeof(ai_parameters) = 'array' AND jsonb_array_length(ai_parameters) <= 10 AND octet_length(ai_parameters::text) <= 8192
        ),
        CONSTRAINT logic_function_deleted_not_tool_check CHECK (deleted_at IS NULL OR NOT ai_tool_enabled)
      );
    `);
    // index-migration-reviewed: core.logic_function is created by the statement above in this up(): a new, empty table
    await runner.query(`CREATE INDEX logic_function_owner_idx ON core.logic_function (owner_user_id, organisation_id, workspace_id);`);
    // index-migration-reviewed: core.logic_function is created by the statement above in this up(): a new, empty table
    await runner.query(`CREATE INDEX logic_function_workspace_idx ON core.logic_function (workspace_id, organisation_id);`);
    // index-migration-reviewed: core.logic_function is created by the statement above in this up(): a new, empty table
    await runner.query(
      `CREATE UNIQUE INDEX logic_function_owner_name_key ON core.logic_function (owner_user_id, organisation_id, workspace_id, name) WHERE deleted_at IS NULL;`,
    );
    // Owner: crewflow, like every ordinary FORCE-RLS tenant table; the scoped CREATE window (core-schema-create-scope.ts) is
    // needed because crewflow holds no CREATE on core outside it.
    await withCrewflowCoreCreate(runner, () => runner.query(`ALTER TABLE core.logic_function OWNER TO crewflow;`));
    await runner.query(`ALTER TABLE core.logic_function ENABLE ROW LEVEL SECURITY;`);
    await runner.query(`ALTER TABLE core.logic_function FORCE ROW LEVEL SECURITY;`);
    await runner.query(`REVOKE ALL ON core.logic_function FROM PUBLIC;`);
    await runner.query(`REVOKE ALL ON core.logic_function FROM crewflow_app;`);

    await runner.query(`CREATE POLICY logic_function_owner_select ON core.logic_function FOR SELECT USING (${OWNER});`);
    await runner.query(`CREATE POLICY logic_function_owner_insert ON core.logic_function FOR INSERT WITH CHECK (${OWNER} AND core.ai_actor_eligible());`);
    await runner.query(
      `CREATE POLICY logic_function_owner_update ON core.logic_function FOR UPDATE USING (${OWNER}) WITH CHECK (${OWNER} AND core.ai_actor_eligible());`,
    );

    await runner.query(`GRANT SELECT ON core.logic_function TO crewflow_app;`);
    await runner.query(`GRANT INSERT (${INSERT_COLUMNS.join(', ')}) ON core.logic_function TO crewflow_app;`);
    await runner.query(`GRANT UPDATE (${UPDATE_COLUMNS.join(', ')}) ON core.logic_function TO crewflow_app;`);

    await this.verify(runner);
  }

  /** Refuse to record the migration on drift: FORCE, owner, policies, CHECKs, grants, no BYPASSRLS on the runtime role. */
  private async verify(runner: QueryRunner): Promise<void> {
    const [check] = (await runner.query(
      `SELECT
         (SELECT c.relrowsecurity AND c.relforcerowsecurity AND pg_get_userbyid(c.relowner) = 'crewflow'
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'core' AND c.relname = 'logic_function') AS forced,
         (SELECT count(*) FROM pg_policies WHERE schemaname = 'core' AND tablename = 'logic_function')::int AS policies,
         (SELECT count(*) FROM pg_policies WHERE schemaname = 'core' AND tablename = 'logic_function' AND cmd = 'DELETE')::int AS delete_policies,
         (SELECT count(*) FROM pg_constraint WHERE conrelid = 'core.logic_function'::regclass AND contype = 'c')::int AS checks,
         has_table_privilege('crewflow_app', 'core.logic_function', 'SELECT') AS app_select,
         has_table_privilege('crewflow_app', 'core.logic_function', 'INSERT') AS app_table_insert,
         has_table_privilege('crewflow_app', 'core.logic_function', 'UPDATE') AS app_table_update,
         has_table_privilege('crewflow_app', 'core.logic_function', 'DELETE') AS app_delete,
         has_table_privilege('crewflow_app', 'core.logic_function', 'TRUNCATE') AS app_truncate,
         has_table_privilege('crewflow_app', 'core.logic_function', 'REFERENCES') AS app_references,
         has_table_privilege('crewflow_app', 'core.logic_function', 'TRIGGER') AS app_trigger,
         has_column_privilege('crewflow_app', 'core.logic_function', 'source', 'INSERT') AS app_insert_source,
         has_column_privilege('crewflow_app', 'core.logic_function', 'id', 'INSERT') AS app_insert_id,
         has_column_privilege('crewflow_app', 'core.logic_function', 'version', 'INSERT') AS app_insert_version,
         has_column_privilege('crewflow_app', 'core.logic_function', 'deleted_at', 'INSERT') AS app_insert_deleted_at,
         has_column_privilege('crewflow_app', 'core.logic_function', 'source', 'UPDATE') AS app_update_source,
         has_column_privilege('crewflow_app', 'core.logic_function', 'id', 'UPDATE') AS app_update_id,
         has_column_privilege('crewflow_app', 'core.logic_function', 'organisation_id', 'UPDATE') AS app_update_org,
         has_column_privilege('crewflow_app', 'core.logic_function', 'workspace_id', 'UPDATE') AS app_update_workspace,
         has_column_privilege('crewflow_app', 'core.logic_function', 'owner_user_id', 'UPDATE') AS app_update_owner,
         has_column_privilege('crewflow_app', 'core.logic_function', 'created_at', 'UPDATE') AS app_update_created_at,
         (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'crewflow_app') AS app_bypass`,
    )) as Array<Record<string, number | boolean>>;
    if (
      check.forced !== true || check.policies !== 3 || check.delete_policies !== 0 || check.checks !== 10 || check.app_select !== true ||
      check.app_table_insert || check.app_table_update || check.app_delete || check.app_truncate || check.app_references || check.app_trigger ||
      check.app_insert_source !== true || check.app_insert_id || check.app_insert_version || check.app_insert_deleted_at ||
      check.app_update_source !== true || check.app_update_id || check.app_update_org || check.app_update_workspace || check.app_update_owner ||
      check.app_update_created_at || check.app_bypass
    ) {
      throw new Error(`${this.name}: post-condition failed ${JSON.stringify(check)}`);
    }
  }

  async down(runner: QueryRunner): Promise<void> {
    // Drops the table with its indexes, policies and grants. (No row-count guard: under FORCE RLS a migration identity sees
    // zero rows, so such a guard would pass vacuously — check-migration-tenant-context "unscoped-count".)
    await runner.query(`DROP TABLE IF EXISTS core.logic_function;`);
  }
}
