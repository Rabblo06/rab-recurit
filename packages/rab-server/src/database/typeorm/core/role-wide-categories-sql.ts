// sql-injection-reviewed-file: SQL definition / check module (database layer). Every statement is a constant of this repository; no request or row data reaches these templates.
/**
 * SQL of migration RoleWideCategories1786724250000 (owner decision 2026-12-09, §76a, approved verbatim): role-wide permission
 * categories for the organisation-level system `ceo` role, kept as data so the exact statements can be reviewed and tested.
 *
 *   - core.permission.role_wide_category: the category a key DECLARES (settings | ai); NULL = never reached by a role-wide
 *     grant. Three CHECKs: known category; category = the key's prefix; never a money, pay, AI-spend or authority key (prefix
 *     denylist, explicit list settings.edit / ai.settings, a money-word pattern and an AI-spend pattern).
 *   - core.role.role_wide_categories: the categories a role holds; non-empty only on the organisation-level system `ceo` role.
 *   - core.role_wide_categories_guard(): new CEO roles get {settings, ai}; only `crewflow` (a migration, or an upgrade command
 *     acting as crewflow) may change the column; every change bumps permission_version by exactly +1.
 *   - core.effective_permission_keys(user): THE definition of a user's effective permissions (SECURITY INVOKER, so the caller's
 *     RLS applies to every table it reads): explicit role keys plus role-wide keys, minus the per-key revokes, plus grants. A
 *     revoke of any key of category C also switches C's role-wide expansion off for that user (§76a Q4).
 *
 * Existing CEO roles are NOT flagged here (owner rule, Q5): that is the per-organisation upgrade command
 * FlagCeoRoleWideCategories (engine/core-modules/upgrade/upgrade-commands/0-8/flag-ceo-role-wide-categories.ts).
 */

/** Transaction-local (is_local = true): reset at COMMIT/ROLLBACK. FIRST statement of up() and down(). */
export const ROLE_WIDE_LOCK_TIMEOUT_SQL = `SELECT pg_catalog.set_config('lock_timeout', '5s', true)`;

export const ROLE_WIDE_GUARD_FUNCTION = 'core.role_wide_categories_guard';
export const EFFECTIVE_PERMISSION_KEYS_FUNCTION = 'core.effective_permission_keys';

/** 1. Catalogue column, its three CHECKs, the comment, and the declared values of today's three role-wide keys. */
export const ROLE_WIDE_CATALOGUE_SQL: readonly string[] = [
  `ALTER TABLE core.permission ADD COLUMN role_wide_category text`,
  `ALTER TABLE core.permission ADD CONSTRAINT permission_role_wide_category_known
  CHECK (role_wide_category IS NULL OR role_wide_category IN ('settings', 'ai'))`,
  `ALTER TABLE core.permission ADD CONSTRAINT permission_role_wide_category_matches_key
  CHECK (role_wide_category IS NULL OR role_wide_category = split_part(key, '.', 1))`,
  `ALTER TABLE core.permission ADD CONSTRAINT permission_role_wide_never_money_or_authority
  CHECK (role_wide_category IS NULL OR (
        key !~ '^(payroll|payslip|manager|venue_manager|user|role|attendance|offer|venue|staff|staff_document|report|audit|schedule|staffing_request|review|dashboard)\\.'
    AND key NOT IN ('settings.edit', 'ai.settings')
    AND key !~ '(pay|rate|wage|salary|money|bill|invoice|cost|budget|spend|price|refund|tip|fee|charge|currency|discount)'
    AND key !~ '^ai\\..*(setting|model|tier|usage|quota|credit|token|limit|cap|meter|plan)'))`,
  `COMMENT ON COLUMN core.permission.role_wide_category IS
  'Role-wide category of this key (settings | ai); NULL = only an explicit role_permission row or a per-user grant gives it. Money, pay, AI spend and authority keys can never carry one (CHECKs).'`,
  `UPDATE core.permission SET role_wide_category = 'settings' WHERE key = 'settings.view'`,
  `UPDATE core.permission SET role_wide_category = 'ai' WHERE key IN ('ai.use', 'ai.agents.manage')`,
];

/** 2. Role column and its two CHECKs. Existing rows take the DDL default '{}' (no existing role is flagged here). */
export const ROLE_WIDE_ROLE_SQL: readonly string[] = [
  `ALTER TABLE core.role ADD COLUMN role_wide_categories text[] NOT NULL DEFAULT '{}'::text[]`,
  `ALTER TABLE core.role ADD CONSTRAINT role_wide_categories_known
  CHECK (role_wide_categories <@ ARRAY['settings', 'ai']::text[] AND array_position(role_wide_categories, NULL) IS NULL)`,
  `ALTER TABLE core.role ADD CONSTRAINT role_wide_categories_ceo_only
  CHECK (cardinality(role_wide_categories) = 0
         OR (is_system AND workspace_id IS NULL AND key = 'ceo' AND NOT assignable_to_agents))`,
];

/** 3a. The guard trigger function (created inside withCrewflowCoreCreate, then owned by crewflow). */
export const ROLE_WIDE_GUARD_FUNCTION_SQL = `CREATE FUNCTION core.role_wide_categories_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.is_system AND NEW.workspace_id IS NULL AND NEW.key = 'ceo' THEN
      NEW.role_wide_categories := ARRAY['settings', 'ai']::text[];
    ELSE
      NEW.role_wide_categories := '{}'::text[];
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.role_wide_categories IS DISTINCT FROM OLD.role_wide_categories THEN
    IF current_user <> 'crewflow' THEN
      RAISE EXCEPTION 'role_wide_categories can only change in a migration or upgrade command'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.permission_version := OLD.permission_version + 1;
  END IF;
  RETURN NEW;
END $fn$`;

/** 3b. Owner, EXECUTE and the trigger. */
export const ROLE_WIDE_GUARD_GRANTS_AND_TRIGGER_SQL: readonly string[] = [
  `ALTER FUNCTION core.role_wide_categories_guard() OWNER TO crewflow`,
  `REVOKE ALL ON FUNCTION core.role_wide_categories_guard() FROM PUBLIC`,
  `CREATE TRIGGER role_wide_categories_guard BEFORE INSERT OR UPDATE ON core.role
  FOR EACH ROW EXECUTE FUNCTION core.role_wide_categories_guard()`,
];

/** 4a. The single definition of effective permissions (SECURITY INVOKER: the caller's RLS applies to every table read). */
export const EFFECTIVE_PERMISSION_KEYS_FUNCTION_SQL = `CREATE FUNCTION core.effective_permission_keys(p_user_id uuid)
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH ovr AS (
    SELECT p.key, p.role_wide_category, o.effect
      FROM core.user_permission_override o
      JOIN core.permission p ON p.id = o.permission_id
     WHERE o.user_id = p_user_id AND o.organisation_id = core.current_org()
  ),
  explicit_role AS (
    SELECT p.key
      FROM core.user_role ur
      JOIN core.role r ON r.id = ur.role_id                      -- RLS-visible roles only (G5)
      JOIN core.role_permission rp ON rp.role_id = ur.role_id
      JOIN core.permission p ON p.id = rp.permission_id
     WHERE ur.user_id = p_user_id
  ),
  role_wide AS (
    SELECT p.key
      FROM core.user_role ur
      JOIN core.role r ON r.id = ur.role_id
      JOIN core.permission p ON p.role_wide_category = ANY (r.role_wide_categories)
     WHERE ur.user_id = p_user_id
       AND r.is_system AND r.workspace_id IS NULL AND r.key = 'ceo'          -- belt and braces with the CHECK
       AND NOT EXISTS (SELECT 1 FROM ovr                                     -- Q4: a revoke in C switches C off
                        WHERE ovr.effect = 'revoke' AND ovr.role_wide_category = p.role_wide_category)
  )
  SELECT key FROM (SELECT key FROM explicit_role UNION SELECT key FROM role_wide) rk
   WHERE key NOT IN (SELECT key FROM ovr WHERE effect = 'revoke')           -- the per-key revoke wins
  UNION
  SELECT key FROM ovr WHERE effect = 'grant'
$fn$`;

/** 4b. Owner and EXECUTE. */
export const EFFECTIVE_PERMISSION_KEYS_GRANTS_SQL: readonly string[] = [
  `ALTER FUNCTION core.effective_permission_keys(uuid) OWNER TO crewflow`,
  `REVOKE ALL ON FUNCTION core.effective_permission_keys(uuid) FROM PUBLIC`,
  `GRANT EXECUTE ON FUNCTION core.effective_permission_keys(uuid) TO crewflow, crewflow_app`,
];

/** down(): no loop over existing roles; dropping the column removes the flags. */
export const ROLE_WIDE_DOWN_SQL: readonly string[] = [
  `DROP FUNCTION core.effective_permission_keys(uuid)`,
  `DROP TRIGGER role_wide_categories_guard ON core.role`,
  `DROP FUNCTION core.role_wide_categories_guard()`,
  `ALTER TABLE core.role DROP CONSTRAINT role_wide_categories_ceo_only,
                      DROP CONSTRAINT role_wide_categories_known,
                      DROP COLUMN role_wide_categories`,
  `ALTER TABLE core.permission DROP CONSTRAINT permission_role_wide_never_money_or_authority,
                            DROP CONSTRAINT permission_role_wide_category_matches_key,
                            DROP CONSTRAINT permission_role_wide_category_known,
                            DROP COLUMN role_wide_category`,
];

/** Post-condition read of up(): the declared catalogue values and the two functions. */
export const ROLE_WIDE_STATE_SQL = `SELECT
  (SELECT pg_catalog.string_agg(p.key || '=' || p.role_wide_category, ',' ORDER BY p.key) FROM core.permission p WHERE p.role_wide_category IS NOT NULL) AS categorised,
  pg_catalog.to_regprocedure('core.effective_permission_keys(uuid)') IS NOT NULL AS has_effective,
  pg_catalog.to_regprocedure('core.role_wide_categories_guard()') IS NOT NULL AS has_guard,
  EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = 'core.role'::pg_catalog.regclass AND t.tgname = 'role_wide_categories_guard' AND NOT t.tgisinternal) AS has_trigger`;

/** Expected `categorised` after up(): exactly the three keys the owner approved (§76a), nothing else. */
export const ROLE_WIDE_EXPECTED_CATEGORISED = 'ai.agents.manage=ai,ai.use=ai,settings.view=settings';

/**
 * The cache term (SC-03 style, content-derived): a change to which keys are role-wide, or a deleted categorised key, moves
 * no version counter, so the auth-context cache key, the AI fingerprint and the realtime re-admission include this hash of
 * the categorised catalogue rows. core.permission is global reference data (no RLS); only a handful of rows qualify.
 */
export const ROLE_WIDE_CATALOGUE_FINGERPRINT_SQL = `(SELECT count(*)::text || '-' || coalesce(md5(string_agg(p.id::text || ':' || p.role_wide_category, ',' ORDER BY p.id)), '0')
   FROM core.permission p WHERE p.role_wide_category IS NOT NULL)`;
