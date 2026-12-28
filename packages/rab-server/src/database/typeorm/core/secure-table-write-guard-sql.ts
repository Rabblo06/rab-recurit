/**
 * R-8 (SQL-REVIEW-DB-PRS §137, owner H141; PENDING OWNER: built for its CI proof only, not approved, never merged before the
 * owner's yes): a statement guard owned by rab_secure_owner that refuses the owner login's direct UPDATE / DELETE /
 * TRUNCATE on core.login_history and DELETE / TRUNCATE on core.user_session (42501), as PAY-1b did for the crewflow-owned
 * tables. Allowed: rab_secure_owner itself (the N3 / N4 definers, and the user / organisation delete cascades, which
 * PostgreSQL runs as the referencing table's owner) and superusers. user_session UPDATE and both tables' INSERT stay
 * unguarded (sign-in, sign-out, revoke, last-seen).
 *
 * The SQL below is §137's text byte for byte (its "-- Before / -- After" comment lines dropped): the UP text runs as ONE
 * statement batch inside SET LOCAL ROLE rab_secure_owner … RESET ROLE, and the post-condition is §137's query unchanged.
 * Kept outside migrations/ on purpose: TypeORM loads every export of a migration file as a migration.
 */
export const SECURE_TABLE_WRITE_GUARD_UP_SQL = `CREATE FUNCTION core.secure_table_runtime_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $guard$
BEGIN
  IF current_user = 'rab_secure_owner'::name
     OR coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) THEN
    RETURN NULL;                                   -- statement-level: the return value is ignored
  END IF;
  RAISE EXCEPTION 'refused: % on %.% is only for the secure owner (grant parity)', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$guard$;
ALTER FUNCTION core.secure_table_runtime_write_guard() OWNER TO rab_secure_owner;
REVOKE ALL ON FUNCTION core.secure_table_runtime_write_guard() FROM PUBLIC;

CREATE TRIGGER _login_history_secure_write_guard BEFORE UPDATE OR DELETE OR TRUNCATE ON core.login_history
  FOR EACH STATEMENT EXECUTE FUNCTION core.secure_table_runtime_write_guard();
CREATE TRIGGER _user_session_secure_write_guard BEFORE DELETE OR TRUNCATE ON core.user_session
  FOR EACH STATEMENT EXECUTE FUNCTION core.secure_table_runtime_write_guard();
`;

export const SECURE_TABLE_WRITE_GUARD_DOWN_SQL: readonly string[] = Object.freeze([
  'DROP TRIGGER IF EXISTS _login_history_secure_write_guard ON core.login_history',
  'DROP TRIGGER IF EXISTS _user_session_secure_write_guard ON core.user_session',
  'DROP FUNCTION IF EXISTS core.secure_table_runtime_write_guard()',
]);

/** §137 post-condition, unchanged. */
export const SECURE_TABLE_WRITE_GUARD_CHECK_SQL = `SELECT
  (SELECT pg_catalog.array_agg(c.relname::text || ':' || t.tgname::text || ':' || t.tgenabled::text || ':' || t.tgtype::int ORDER BY c.relname)
     FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND t.tgfoid = 'core.secure_table_runtime_write_guard()'::regprocedure) AS triggers,
  (SELECT pg_catalog.pg_get_userbyid(p.proowner)::text FROM pg_catalog.pg_proc p
    WHERE p.oid = 'core.secure_table_runtime_write_guard()'::regprocedure) AS fn_owner,
  (SELECT p.prosecdef FROM pg_catalog.pg_proc p WHERE p.oid = 'core.secure_table_runtime_write_guard()'::regprocedure) AS fn_definer,
  (SELECT p.proconfig FROM pg_catalog.pg_proc p WHERE p.oid = 'core.secure_table_runtime_write_guard()'::regprocedure) AS fn_config,
  has_function_privilege('public', 'core.secure_table_runtime_write_guard()', 'EXECUTE') AS public_execute;`;

export interface SecureTableWriteGuardFacts {
  triggers: string[] | null;
  fn_owner: string | null;
  fn_definer: boolean | null;
  fn_config: string[] | null;
  public_execute: boolean | null;
}

export const SECURE_TABLE_WRITE_GUARD_EXPECTED: SecureTableWriteGuardFacts = Object.freeze({
  // tgtype bits: 2 BEFORE + 8 DELETE + 16 UPDATE + 32 TRUNCATE = 58; 2 + 8 + 32 = 42; statement level (bit 1 clear).
  triggers: ['login_history:_login_history_secure_write_guard:O:58', 'user_session:_user_session_secure_write_guard:O:42'],
  fn_owner: 'rab_secure_owner',
  fn_definer: false,
  fn_config: ['search_path=pg_catalog, pg_temp'],
  public_execute: false,
});

/** Every difference from §137's expected post-condition (empty = the reviewed end state). */
export function secureTableWriteGuardProblems(f: SecureTableWriteGuardFacts | undefined): string[] {
  if (!f) return ['no post-condition row'];
  const problems: string[] = [];
  for (const key of Object.keys(SECURE_TABLE_WRITE_GUARD_EXPECTED) as Array<keyof SecureTableWriteGuardFacts>) {
    const want = JSON.stringify(SECURE_TABLE_WRITE_GUARD_EXPECTED[key]);
    const got = JSON.stringify(f[key] ?? null);
    if (got !== want) problems.push(`${key} = ${got}, expected ${want}`);
  }
  return problems;
}
