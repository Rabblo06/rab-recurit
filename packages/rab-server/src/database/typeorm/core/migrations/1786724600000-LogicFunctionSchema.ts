import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';

/**
 * Settings → Apps → Custom → Logic functions (owner prompt 2026-12-25, docs/plans/apps/CREWFLOW_APPS_NEW_FUNCTION_PROMPT.md;
 * owner decisions 2026-12-25 12:50, docs/OWNER-QUEUE.md). DRAFT: owner SQL review first (plan-docs/apps-fn-SQL-DRAFT.md).
 *
 * `core.logic_function` (tenant-scoped, ENABLE + FORCE RLS in THIS migration, owner `crewflow`): a user's PRIVATE logic
 * functions — one row per function, owned by exactly one user in one workspace of one organisation. Field names follow
 * Twenty's logic-function entity where one exists (name, description, timeout_seconds, is_tool, tool_input_schema).
 *   - `source` is the limited expression-language program the editor shows as index.ts (≤ 16,000 UTF-8 bytes, the runner's
 *     hard limit). The database never interprets it; the API parses it on save and the runner's allow-list interpreter
 *     reads it on every run; nothing ever evaluates it as JavaScript.
 *   - `guided` (guided mode: one permitted lookup) is bounded JSON (≤ 8,192 bytes), validated by the API on every save.
 *   - `is_tool` is the AI tool trigger, the ONLY trigger: it exposes the function to its OWNER's AI chat; the AI tool
 *     registry re-checks the AI gates and the lookup's permission at every invocation. HTTP, Cron, Database event and
 *     Workflow action are "Coming soon": there is no column for them and the API refuses their settings (400).
 *   - `tool_input_schema` is the AI tool's input as JSON Schema, DERIVED by the API from the parsed program on every save
 *     (never client-supplied), ≤ 8,192 bytes.
 *   - `version` starts at 1 and the API bumps it on every update (optimistic concurrency: a stale save is a 409).
 *   - delete is SOFT (`deleted_at`, set by the owner's confirmed delete, which also turns the AI tool off — CHECK). A
 *     deleted row is invisible to every API read.
 *   - RETENTION (owner decision 2026-12-25): soft-deleted rows and the rows of a removed owner are KEPT for audit and never
 *     deleted automatically — no purge job, and the foreign keys are ON DELETE RESTRICT (a hard delete of the owner or of
 *     the workspace is refused while a function row exists; UserDeletionService already falls back to a soft delete on
 *     23503). A removed owner's functions stop running at once because every read path requires the owner's CURRENT AI
 *     eligibility (API gates + `core.ai_actor_eligible()` in the read port's SQL and in the write policies).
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
 *       UPDATE  USING the same owner predicate AND deleted_at IS NULL (a soft-deleted row is never updated again, so it cannot
 *               be restored); WITH CHECK the owner predicate AND core.ai_actor_eligible() (no row can be moved to another
 *               owner, workspace or organisation, and a user who lost AI eligibility cannot change one; the soft delete of a
 *               LIVE row passes, since WITH CHECK does not look at deleted_at);
 *       DELETE  no policy and no grant (soft delete is an UPDATE).
 *
 * Grants to `crewflow_app` (least privilege): SELECT; INSERT on the eleven writable columns (never id, version,
 * created_at, updated_at, deleted_at); UPDATE on the content columns, version, updated_at and deleted_at (never id,
 * organisation_id, workspace_id, owner_user_id or created_at). No DELETE, TRUNCATE, REFERENCES or TRIGGER.
 *
 * Owner-login grant parity (the stricter control, lead 2026-12-25; trigger names of ReportExport1786723410000, trigger
 * levels of the canonical generator grant-parity-guard-sql.ts): `_logic_function_grant_parity_update` (FOR EACH ROW,
 * allow-list = the UPDATE columns above), `_logic_function_grant_parity_delete` and `_logic_function_grant_parity_truncate`
 * (FOR EACH STATEMENT: refused even when RLS leaves no row, and TRUNCATE, which RLS never filters), all
 * core.owner_login_grant_parity_guard(), so the owner login can do exactly what crewflow_app can on this table. No INSERT guard: crewflow_app holds column-level INSERT (the guard covers INSERT only
 * where the runtime had none; column-level INSERT parity is the recorded residual of OwnerLoginGrantParityGuards1786721420000).
 * A post-condition refuses to record the migration on drift.
 */
const ORG = 'organisation_id = core.current_org()';
const OWNER = `${ORG} AND workspace_id = core.current_workspace() AND owner_user_id = core.current_uid()`;
const INSERT_COLUMNS = [
  'organisation_id', 'workspace_id', 'owner_user_id', 'name', 'description', 'timeout_seconds', 'mode', 'source', 'guided', 'is_tool',
  'tool_input_schema',
];
const UPDATE_COLUMNS = [
  'version', 'name', 'description', 'timeout_seconds', 'mode', 'source', 'guided', 'is_tool', 'tool_input_schema', 'updated_at', 'deleted_at',
];

export class LogicFunctionSchema1786724600000 implements MigrationInterface {
  name = 'LogicFunctionSchema1786724600000';

  async up(runner: QueryRunner): Promise<void> {
    const [g] = (await runner.query(`SELECT pg_catalog.to_regprocedure('core.owner_login_grant_parity_guard()') IS NOT NULL AS guard`)) as Array<{ guard: boolean }>;
    if (!g?.guard) throw new Error(`${this.name}: core.owner_login_grant_parity_guard() does not exist (OwnerLoginGrantParityGuards1786721420000 first); refusing.`);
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
        is_tool          boolean     NOT NULL DEFAULT false,
        tool_input_schema jsonb      NOT NULL DEFAULT '{"type": "object", "required": [], "properties": {}, "additionalProperties": false}'::jsonb,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT logic_function_owner_fkey FOREIGN KEY (owner_user_id, organisation_id)
          REFERENCES core."user"(id, organisation_id) ON DELETE RESTRICT,
        CONSTRAINT logic_function_workspace_fkey FOREIGN KEY (workspace_id, organisation_id)
          REFERENCES core.manager_workspace(id, organisation_id) ON DELETE RESTRICT,
        CONSTRAINT logic_function_version_check CHECK (version >= 1),
        CONSTRAINT logic_function_name_check CHECK (name ~ '^[a-z][a-z0-9-]{1,47}$'),
        CONSTRAINT logic_function_description_check CHECK (length(description) <= 300),
        CONSTRAINT logic_function_timeout_check CHECK (timeout_seconds BETWEEN 1 AND 900),
        CONSTRAINT logic_function_mode_check CHECK (mode IN ('code', 'guided')),
        CONSTRAINT logic_function_source_check CHECK (octet_length(source) <= 16000 AND (mode = 'guided' OR length(source) > 0)),
        CONSTRAINT logic_function_guided_check CHECK (
          (mode = 'guided') = (guided IS NOT NULL)
          AND (guided IS NULL OR (jsonb_typeof(guided) = 'object' AND octet_length(guided::text) <= 8192))
        ),
        CONSTRAINT logic_function_tool_input_schema_check CHECK (
          jsonb_typeof(tool_input_schema) = 'object' AND octet_length(tool_input_schema::text) <= 8192
          AND tool_input_schema->>'type' = 'object'
          AND jsonb_typeof(tool_input_schema->'properties') = 'object'
          AND jsonb_typeof(tool_input_schema->'required') = 'array'
        ),
        CONSTRAINT logic_function_deleted_not_tool_check CHECK (deleted_at IS NULL OR NOT is_tool)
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
    // Owner-login grant parity: UPDATE allow-list = the runtime's UPDATE columns (per row: it compares OLD/NEW); DELETE and
    // TRUNCATE refused per STATEMENT (the runtime has neither), as grant-parity-guard-sql.ts generates them. The leading
    // underscore keeps the UPDATE guard first among BEFORE UPDATE triggers.
    await runner.query(
      `CREATE TRIGGER _logic_function_grant_parity_update BEFORE UPDATE ON core.logic_function FOR EACH ROW EXECUTE FUNCTION core.owner_login_grant_parity_guard(${UPDATE_COLUMNS.map((c) => `'${c}'`).join(', ')});`,
    );
    await runner.query(`CREATE TRIGGER _logic_function_grant_parity_delete BEFORE DELETE ON core.logic_function FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard();`);
    await runner.query(`CREATE TRIGGER _logic_function_grant_parity_truncate BEFORE TRUNCATE ON core.logic_function FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard();`);
    await runner.query(`ALTER TABLE core.logic_function ENABLE ROW LEVEL SECURITY;`);
    await runner.query(`ALTER TABLE core.logic_function FORCE ROW LEVEL SECURITY;`);
    await runner.query(`REVOKE ALL ON core.logic_function FROM PUBLIC;`);
    await runner.query(`REVOKE ALL ON core.logic_function FROM crewflow_app;`);

    await runner.query(`CREATE POLICY logic_function_owner_select ON core.logic_function FOR SELECT USING (${OWNER});`);
    await runner.query(`CREATE POLICY logic_function_owner_insert ON core.logic_function FOR INSERT WITH CHECK (${OWNER} AND core.ai_actor_eligible());`);
    await runner.query(
      `CREATE POLICY logic_function_owner_update ON core.logic_function FOR UPDATE USING (${OWNER} AND deleted_at IS NULL) WITH CHECK (${OWNER} AND core.ai_actor_eligible());`,
    );

    await runner.query(`GRANT SELECT ON core.logic_function TO crewflow_app;`);
    await runner.query(`GRANT INSERT (${INSERT_COLUMNS.join(', ')}) ON core.logic_function TO crewflow_app;`);
    await runner.query(`GRANT UPDATE (${UPDATE_COLUMNS.join(', ')}) ON core.logic_function TO crewflow_app;`);

    await this.verify(runner);
  }

  /**
   * Refuse to record the migration on drift: FORCE, owner, policies, CHECKs, the three grant-parity triggers (and no other),
   * the RESTRICT foreign keys, grants, no BYPASSRLS on the runtime role.
   */
  private async verify(runner: QueryRunner): Promise<void> {
    const [check] = (await runner.query(
      `SELECT
         (SELECT c.relrowsecurity AND c.relforcerowsecurity AND pg_get_userbyid(c.relowner) = 'crewflow'
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'core' AND c.relname = 'logic_function') AS forced,
         (SELECT count(*) FROM pg_policies WHERE schemaname = 'core' AND tablename = 'logic_function')::int AS policies,
         (SELECT count(*) FROM pg_policies WHERE schemaname = 'core' AND tablename = 'logic_function' AND cmd = 'DELETE')::int AS delete_policies,
         (SELECT count(*) FROM pg_constraint WHERE conrelid = 'core.logic_function'::regclass AND contype = 'c')::int AS checks,
         (SELECT array_agg(t.tgname::text ORDER BY t.tgname) FROM pg_trigger t
           WHERE t.tgrelid = 'core.logic_function'::regclass AND NOT t.tgisinternal AND t.tgenabled = 'O'
             AND t.tgfoid = 'core.owner_login_grant_parity_guard()'::regprocedure) AS parity_triggers,
         (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'core.logic_function'::regclass AND NOT t.tgisinternal)::int AS triggers,
         (SELECT count(*) FROM pg_constraint WHERE conrelid = 'core.logic_function'::regclass AND contype = 'f' AND confdeltype = 'r')::int AS restrict_fks,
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
    )) as Array<Record<string, number | boolean | string[] | null>>;
    if (
      check.forced !== true || check.policies !== 3 || check.delete_policies !== 0 || check.checks !== 9 || check.app_select !== true ||
      JSON.stringify(check.parity_triggers) !== JSON.stringify(['_logic_function_grant_parity_delete', '_logic_function_grant_parity_truncate', '_logic_function_grant_parity_update']) ||
      check.triggers !== 3 || check.restrict_fks !== 2 ||
      check.app_table_insert || check.app_table_update || check.app_delete || check.app_truncate || check.app_references || check.app_trigger ||
      check.app_insert_source !== true || check.app_insert_id || check.app_insert_version || check.app_insert_deleted_at ||
      check.app_update_source !== true || check.app_update_id || check.app_update_org || check.app_update_workspace || check.app_update_owner ||
      check.app_update_created_at || check.app_bypass
    ) {
      throw new Error(`${this.name}: post-condition failed ${JSON.stringify(check)}`);
    }
  }

  async down(runner: QueryRunner): Promise<void> {
    // Drops the table with its indexes, policies, triggers and grants. (No row-count guard: under FORCE RLS a migration identity sees
    // zero rows, so such a guard would pass vacuously — check-migration-tenant-context "unscoped-count".)
    await runner.query(`DROP TABLE IF EXISTS core.logic_function;`);
  }
}
