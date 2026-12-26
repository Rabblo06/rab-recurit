import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Settings → Apps → Logic functions: the per-organisation ADMIN SWITCH (owner decision H80, 2026-12-26 17:40: "Managers don't
 * see Logic functions. Only users with Workspace AI access (CEO or current Initial Manager), and only when the new admin
 * switch is on"). DRAFT: owner SQL review first (plan-docs/other-SQL-DRAFT.md §A, SQL-REVIEW §113, queue H82).
 *
 * `core.organisation_ai_setting.logic_functions_enabled` — default false; no row, NULL or any read error = OFF (fail closed).
 * Same pattern as `agents_enabled` (AiAgentSchema1786721050000): the table's RLS is UNCHANGED (ENABLE + FORCE; SELECT for the
 * bound organisation; INSERT / UPDATE only when `core.is_active_platform_admin(core.current_uid())`), so only an active
 * platform administrator can turn it on, for one organisation at a time. The only grant is the new column to crewflow_app.
 * Nothing to PUBLIC.
 *
 * Owner-login grant parity (OwnerLoginGrantParityGuards1786721420000): the table's UPDATE guard is an ALLOW-list of the
 * columns crewflow_app could update, frozen when that migration ran. It is re-created here with the same five columns plus
 * the new one (otherwise an owner-login runtime is refused the switch update with 42501); the guard function is unchanged and
 * the DROP + CREATE run in this migration's transaction, so there is no moment without the guard. A different current
 * allow-list refuses the migration (it must be reviewed, never silently replaced).
 *
 * down() drops the column (every organisation back to OFF, the fail-closed state) and restores the previous guard.
 */
const TABLE = 'core.organisation_ai_setting';
const TRIGGER = '_organisation_ai_setting_grant_parity_update';
const PREVIOUS_ALLOW_LIST = ['enabled', 'updated_by', 'reason', 'updated_at', 'agents_enabled'] as const;
const NEW_ALLOW_LIST = [...PREVIOUS_ALLOW_LIST, 'logic_functions_enabled'] as const;
/** SQL-REVIEW §113: the policy count "must equal the pre-migration count (5)"; both the measured count and the literal are required. */
const EXPECTED_POLICIES = 5;

const guardSql = (columns: readonly string[]) =>
  `CREATE TRIGGER ${TRIGGER} BEFORE UPDATE ON core."organisation_ai_setting" FOR EACH ROW EXECUTE FUNCTION core.owner_login_grant_parity_guard(${columns.map((c) => `'${c}'`).join(', ')})`;

/** The guard's current arguments, in order (pg_trigger.tgargs: NUL-separated, NUL-terminated). */
async function guardArguments(runner: QueryRunner): Promise<string[] | null> {
  const rows = (await runner.query(
    `SELECT pg_catalog.encode(t.tgargs, 'escape') AS args, t.tgnargs AS n, t.tgenabled AS enabled, p.oid = pg_catalog.to_regprocedure('core.owner_login_grant_parity_guard()') AS guard_fn
       FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = '${TABLE}'::regclass AND t.tgname = '${TRIGGER}' AND NOT t.tgisinternal`,
  )) as Array<{ args: string; n: number; enabled: string; guard_fn: boolean }>;
  const row = rows[0];
  if (!row || row.enabled !== 'O' || row.guard_fn !== true) return null;
  const args = row.args.split('\\000').filter((a, i, all) => !(i === all.length - 1 && a === ''));
  return args.length === row.n ? args : null;
}

const same = (a: readonly string[] | null, b: readonly string[]) => !!a && a.length === b.length && a.every((v, i) => v === b[i]);

export class LogicFunctionAdminSwitch1786724650000 implements MigrationInterface {
  name = 'LogicFunctionAdminSwitch1786724650000';

  async up(runner: QueryRunner): Promise<void> {
    const before = await guardArguments(runner);
    if (!same(before, PREVIOUS_ALLOW_LIST)) {
      throw new Error(`${this.name}: ${TRIGGER} allow-list is ${JSON.stringify(before)}, expected ${JSON.stringify(PREVIOUS_ALLOW_LIST)}; refusing (review it first).`);
    }
    const [policiesBefore] = (await runner.query(
      `SELECT count(*)::int AS n FROM pg_catalog.pg_policies WHERE schemaname = 'core' AND tablename = 'organisation_ai_setting'`,
    )) as Array<{ n: number }>;

    await runner.query(`ALTER TABLE ${TABLE} ADD COLUMN logic_functions_enabled boolean NOT NULL DEFAULT false;`);
    await runner.query(`GRANT SELECT (logic_functions_enabled), INSERT (logic_functions_enabled), UPDATE (logic_functions_enabled) ON ${TABLE} TO crewflow_app;`);
    await runner.query(`DROP TRIGGER ${TRIGGER} ON ${TABLE};`);
    await runner.query(guardSql(NEW_ALLOW_LIST));

    // ── Verification (refuse to record the migration on drift) ──────────────────────────────────────────────────────
    const [check] = (await runner.query(
      `SELECT has_column_privilege('crewflow_app', '${TABLE}', 'logic_functions_enabled', 'UPDATE') AS app_update,
              has_column_privilege('crewflow_app', '${TABLE}', 'logic_functions_enabled', 'SELECT') AS app_select,
              has_column_privilege('public', '${TABLE}', 'logic_functions_enabled', 'SELECT') AS public_select,
              has_column_privilege('public', '${TABLE}', 'logic_functions_enabled', 'UPDATE') AS public_update,
              has_table_privilege('crewflow_app', '${TABLE}', 'UPDATE') AS app_table_update,
              has_table_privilege('crewflow_app', '${TABLE}', 'DELETE') AS app_delete,
              (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_catalog.pg_class c WHERE c.oid = '${TABLE}'::regclass) AS forced,
              (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'core' AND tablename = 'organisation_ai_setting')::int AS policies,
              (SELECT a.atthasdef AND a.attnotnull FROM pg_catalog.pg_attribute a WHERE a.attrelid = '${TABLE}'::regclass AND a.attname = 'logic_functions_enabled') AS default_not_null,
              (SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = 'crewflow_app') AS app_bypass`,
    )) as Array<Record<string, number | boolean | null>>;
    const after = await guardArguments(runner);
    if (
      check.app_update !== true || check.app_select !== true || check.public_select !== false || check.public_update !== false ||
      check.app_table_update !== false || check.app_delete !== false || check.forced !== true ||
      policiesBefore?.n !== EXPECTED_POLICIES || check.policies !== EXPECTED_POLICIES || check.policies !== policiesBefore?.n ||
      check.default_not_null !== true || check.app_bypass !== false || !same(after, NEW_ALLOW_LIST)
    ) {
      throw new Error(`${this.name}: post-condition failed ${JSON.stringify({ ...check, guard: after })}`);
    }
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`DROP TRIGGER IF EXISTS ${TRIGGER} ON ${TABLE};`);
    await runner.query(guardSql(PREVIOUS_ALLOW_LIST));
    await runner.query(`REVOKE SELECT (logic_functions_enabled), INSERT (logic_functions_enabled), UPDATE (logic_functions_enabled) ON ${TABLE} FROM crewflow_app;`);
    await runner.query(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS logic_functions_enabled;`);
  }
}
