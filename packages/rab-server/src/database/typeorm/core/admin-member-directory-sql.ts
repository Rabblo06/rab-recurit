// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (function signatures, role names); no request or row data reaches these templates. Reviewed 2026-12-07 (member directories, DRAFT for owner SQL review).
/**
 * SQL of migration AdminMemberDirectory1786723400000 (Settings → Members directory and the platform-admin member
 * directory), kept as data so the exact statements can be reviewed, scanned and unit-tested. DRAFT — owner SQL review first.
 *
 *   - core.workspace_member_directory(search, page, limit) — SECURITY DEFINER, VOLATILE, owner rab_secure_owner, EXECUTE
 *     crewflow_app only. The caller must hold an ACTIVE membership of the bound workspace (core.current_uid / current_org /
 *     current_workspace, never a parameter) AND hold role.view through a role of this organisation that is organisation-wide
 *     (system) or bound to this workspace (the join shape of core.member_holds_workspace_permission; 42501 otherwise, so a
 *     direct call by a Venue Manager or a custom member without role.view is refused in the database too). Role grants
 *     only: a per-user `grant` override of role.view alone is refused here (stricter than the service, fail closed).
 *     Returns userId, firstName, lastName, email of that workspace's active or suspended members. Page ≤ 1,000,000,
 *     limit ≤ 100, search ≤ 100 characters. The service and the route require role.view as well (PermissionGuard +
 *     MembersService.directory).
 *   - core.admin_member_directory(search, page, limit) — SECURITY DEFINER, STABLE, owner rab_secure_owner, EXECUTE
 *     crewflow_app only. An ACTIVE platform administrator only (42501 otherwise); every search, an empty one included,
 *     shorter than 3 characters (after trimming) is refused (22023): there is no "list everyone" call. Every non-deleted
 *     user of every organisation plus pending organisation (CEO) and member invitations, with organisation name and
 *     status; no token, hash or credential column.
 *   - Policy workspace_directory_definer_select on core.workspace_membership, FOR SELECT TO rab_secure_owner: the bound
 *     organisation + workspace AND the transaction-local setting `rab.member_directory = 'on'`. Only
 *     workspace_member_directory sets it (set_config(..., true)) around its one read and clears it before returning, so the
 *     other rab_secure_owner definers that read workspace_membership (resolve_membership_for_user / _for_session,
 *     suspend_ / reinstate_workspace_membership) never gain rows from it. crewflow_app could set the same setting itself,
 *     but the policy names rab_secure_owner only, so that gives the runtime login nothing.
 */

export const MEMBER_DIRECTORY_SETTING = 'rab.member_directory';

export const WORKSPACE_MEMBER_DIRECTORY_SIGNATURE =
  'core.workspace_member_directory(text, integer, integer)';
export const ADMIN_MEMBER_DIRECTORY_SIGNATURE =
  'core.admin_member_directory(text, integer, integer)';
export const MEMBER_DIRECTORY_FUNCTIONS: readonly string[] = Object.freeze([
  WORKSPACE_MEMBER_DIRECTORY_SIGNATURE,
  ADMIN_MEMBER_DIRECTORY_SIGNATURE,
]);

export const MEMBER_DIRECTORY_POLICY_SQL = `CREATE POLICY workspace_directory_definer_select ON core.workspace_membership
  AS PERMISSIVE FOR SELECT TO rab_secure_owner
  USING ((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace())
    AND (current_setting('rab.member_directory', true) = 'on'))`;

export const WORKSPACE_MEMBER_DIRECTORY_FUNCTION_SQL = `CREATE FUNCTION core.workspace_member_directory(p_search text, p_page integer, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $dir$
DECLARE
  result jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM core.workspace_membership m JOIN core."user" u ON u.id = m.user_id
    WHERE m.user_id = core.current_uid() AND m.organisation_id = core.current_org()
      AND m.workspace_id = core.current_workspace() AND m.status = 'active'
      AND u.deleted_at IS NULL AND u.status = 'active') THEN
    RAISE EXCEPTION 'Active workspace membership required' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.workspace_membership m
      JOIN core.user_role ur ON ur.user_id = m.user_id AND ur.organisation_id = m.organisation_id
      JOIN core.role r ON r.id = ur.role_id
      JOIN core.role_permission rp ON rp.role_id = r.id
      JOIN core.permission p ON p.id = rp.permission_id
    WHERE m.user_id = core.current_uid() AND m.organisation_id = core.current_org()
      AND m.workspace_id = core.current_workspace() AND m.status = 'active'
      AND r.organisation_id = core.current_org()
      AND (r.workspace_id IS NULL OR r.workspace_id = core.current_workspace())
      AND p.key = 'role.view') THEN
    RAISE EXCEPTION 'role.view required' USING ERRCODE = '42501';
  END IF;
  IF p_page IS NULL OR p_page < 1 OR p_page > 1000000 OR p_limit IS NULL OR p_limit < 1 OR p_limit > 100
    OR pg_catalog.length(coalesce(p_search, '')) > 100 THEN
    RAISE EXCEPTION 'Invalid pagination' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('rab.member_directory', 'on', true);
  WITH matches AS (
    SELECT u.id AS "userId", coalesce(u.first_name, '') AS "firstName", coalesce(u.last_name, '') AS "lastName", u.email::text AS email
    FROM core.workspace_membership m JOIN core."user" u ON u.id = m.user_id
    WHERE m.organisation_id = core.current_org() AND m.workspace_id = core.current_workspace()
      AND u.organisation_id = core.current_org() AND m.status IN ('active', 'suspended') AND u.deleted_at IS NULL
      AND pg_catalog.strpos(pg_catalog.lower(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '') || ' ' || u.email::text),
                            pg_catalog.lower(pg_catalog.btrim(coalesce(p_search, '')))) > 0
  ), page AS (
    SELECT * FROM matches ORDER BY pg_catalog.lower(email), "userId" LIMIT p_limit OFFSET ((p_page::bigint - 1) * p_limit)
  )
  SELECT pg_catalog.jsonb_build_object(
    'data', coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(p) ORDER BY pg_catalog.lower(p.email), p."userId") FROM page p), '[]'::jsonb),
    'total', (SELECT count(*) FROM matches), 'page', p_page, 'limit', p_limit) INTO result;
  PERFORM pg_catalog.set_config('rab.member_directory', '', true);
  RETURN result;
END;
$dir$`;

export const ADMIN_MEMBER_DIRECTORY_FUNCTION_SQL = `CREATE FUNCTION core.admin_member_directory(p_search text, p_page integer, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  result jsonb;
  v_search text := pg_catalog.btrim(coalesce(p_search, ''));
BEGIN
  IF core.current_uid() IS NULL OR NOT core.is_active_platform_admin(core.current_uid()) THEN
    RAISE EXCEPTION 'Active platform administrator required' USING ERRCODE = '42501';
  END IF;
  IF p_page IS NULL OR p_page < 1 OR p_page > 1000000 OR p_limit IS NULL OR p_limit < 1 OR p_limit > 100
    OR pg_catalog.length(coalesce(p_search, '')) > 100 THEN
    RAISE EXCEPTION 'Invalid directory pagination' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.char_length(v_search) < 3 THEN
    RAISE EXCEPTION 'admin_member_directory: a search must be at least 3 characters' USING ERRCODE = '22023';
  END IF;
  WITH entries AS (
    SELECT 'user:' || u.id AS id, u.id AS "userId", 'user'::text AS kind,
           coalesce(u.first_name, '') AS "firstName", coalesce(u.last_name, '') AS "lastName",
           u.email::text AS email, u.status::text AS status, o.name AS "organisationName",
           NULL::timestamptz AS "expiresAt"
    FROM core."user" u JOIN core.organisation o ON o.id = u.organisation_id
    WHERE u.deleted_at IS NULL
    UNION ALL
    SELECT 'organisation-invite:' || i.id, NULL::uuid, 'organisation-invitation', '', '', i.email::text,
           CASE WHEN i.expires_at > pg_catalog.now() THEN 'invited' ELSE 'expired' END, NULL::text, i.expires_at
    FROM core.organisation_invitation i
    WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.superseded_at IS NULL
    UNION ALL
    SELECT 'member-invite:' || i.id, NULL::uuid, 'member-invitation', '', '', i.email::text,
           CASE WHEN i.expires_at > pg_catalog.now() THEN 'invited' ELSE 'expired' END, o.name, i.expires_at
    FROM core.member_invitation i JOIN core.organisation o ON o.id = i.organisation_id
    WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.superseded_at IS NULL
  ), matches AS (
    SELECT * FROM entries
    WHERE pg_catalog.strpos(pg_catalog.lower("firstName" || ' ' || "lastName" || ' ' || email), pg_catalog.lower(v_search)) > 0
  ), page AS (
    SELECT * FROM matches ORDER BY pg_catalog.lower(email), id LIMIT p_limit OFFSET ((p_page::bigint - 1) * p_limit)
  )
  SELECT pg_catalog.jsonb_build_object(
    'data', coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(p) ORDER BY pg_catalog.lower(p.email), p.id) FROM page p), '[]'::jsonb),
    'total', (SELECT count(*) FROM matches), 'page', p_page, 'limit', p_limit) INTO result;
  RETURN result;
END;
$fn$`;

/** Per function: no PUBLIC EXECUTE, owned by rab_secure_owner, nothing for crewflow, EXECUTE for crewflow_app only. */
export const MEMBER_DIRECTORY_ACL_SQL: readonly string[] = Object.freeze(
  MEMBER_DIRECTORY_FUNCTIONS.flatMap((fn) => [
    `REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`,
    `ALTER FUNCTION ${fn} OWNER TO rab_secure_owner`,
    `REVOKE ALL ON FUNCTION ${fn} FROM crewflow`,
    `GRANT EXECUTE ON FUNCTION ${fn} TO crewflow_app`,
  ]),
);

/** up(), in order. */
export const MEMBER_DIRECTORY_UP_SQL: readonly string[] = Object.freeze([
  MEMBER_DIRECTORY_POLICY_SQL,
  WORKSPACE_MEMBER_DIRECTORY_FUNCTION_SQL,
  ADMIN_MEMBER_DIRECTORY_FUNCTION_SQL,
  ...MEMBER_DIRECTORY_ACL_SQL,
]);

/** down(), only after the preflight found all three objects (never IF EXISTS: a partial state is refused, not tidied). */
export const MEMBER_DIRECTORY_DOWN_SQL: readonly string[] = Object.freeze([
  `DROP FUNCTION ${WORKSPACE_MEMBER_DIRECTORY_SIGNATURE}`,
  `DROP FUNCTION ${ADMIN_MEMBER_DIRECTORY_SIGNATURE}`,
  'DROP POLICY workspace_directory_definer_select ON core.workspace_membership',
]);

/** Pre-flight facts: what up() relies on, and which of the three objects already exist. */
export const MEMBER_DIRECTORY_PREFLIGHT_SQL = `
SELECT pg_catalog.to_regprocedure('core.workspace_member_directory(text, integer, integer)') IS NOT NULL AS workspace_fn,
       pg_catalog.to_regprocedure('core.admin_member_directory(text, integer, integer)') IS NOT NULL AS admin_fn,
       EXISTS (SELECT 1 FROM pg_catalog.pg_policy p
                WHERE p.polrelid = pg_catalog.to_regclass('core.workspace_membership')
                  AND p.polname = 'workspace_directory_definer_select') AS policy_present,
       pg_catalog.to_regclass('core.workspace_membership') IS NOT NULL AND pg_catalog.to_regclass('core."user"') IS NOT NULL
         AND pg_catalog.to_regclass('core.organisation') IS NOT NULL AND pg_catalog.to_regclass('core.organisation_invitation') IS NOT NULL
         AND pg_catalog.to_regclass('core.member_invitation') IS NOT NULL AND pg_catalog.to_regclass('core.user_role') IS NOT NULL
         AND pg_catalog.to_regclass('core.role') IS NOT NULL AND pg_catalog.to_regclass('core.role_permission') IS NOT NULL
         AND pg_catalog.to_regclass('core.permission') IS NOT NULL AS tables,
       pg_catalog.to_regprocedure('core.current_org()') IS NOT NULL AND pg_catalog.to_regprocedure('core.current_workspace()') IS NOT NULL
         AND pg_catalog.to_regprocedure('core.current_uid()') IS NOT NULL
         AND pg_catalog.to_regprocedure('core.is_active_platform_admin(uuid)') IS NOT NULL AS functions,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_roles WHERE rolname IN ('crewflow', 'crewflow_app', 'rab_secure_owner'))::int AS roles`;

export interface MemberDirectoryPreflight {
  workspace_fn: boolean;
  admin_fn: boolean;
  policy_present: boolean;
  tables: boolean;
  functions: boolean;
  roles: number;
}

/** Every reason up() or down() must not run (empty = go). down() runs only when all three objects exist. */
export function memberDirectoryPreflightProblems(
  f: MemberDirectoryPreflight | undefined,
  direction: 'up' | 'down',
): string[] {
  if (!f) return ['cannot read the catalog'];
  const problems: string[] = [];
  if (Number(f.roles) !== 3)
    problems.push(
      'the roles crewflow, crewflow_app and rab_secure_owner must exist',
    );
  if (!f.tables)
    problems.push(
      'core.workspace_membership, core."user", core.organisation, core.organisation_invitation, core.member_invitation, core.user_role, core.role, core.role_permission and core.permission must exist',
    );
  if (!f.functions)
    problems.push(
      'core.current_org(), core.current_workspace(), core.current_uid() and core.is_active_platform_admin(uuid) must exist',
    );
  const present: Array<[boolean, string]> = [
    [f.workspace_fn, WORKSPACE_MEMBER_DIRECTORY_SIGNATURE],
    [f.admin_fn, ADMIN_MEMBER_DIRECTORY_SIGNATURE],
    [f.policy_present, 'policy workspace_directory_definer_select'],
  ];
  for (const [exists, name] of present) {
    if (direction === 'up' && exists) problems.push(`${name} already exists`);
    if (direction === 'down' && !exists)
      problems.push(
        `${name} does not exist (partial state: nothing is dropped)`,
      );
  }
  return problems;
}

/** Post-condition: each function's owner / definer / volatility / search_path / ACL, and the policy as stored. */
export const MEMBER_DIRECTORY_STATE_SQL = `
SELECT coalesce((SELECT pg_catalog.string_agg(f.v, ',' ORDER BY f.v) FROM (
          SELECT p.oid::pg_catalog.regprocedure::text
                 || ':owner=' || pg_catalog.pg_get_userbyid(p.proowner)::text
                 || ':definer=' || p.prosecdef::text
                 || ':volatile=' || p.provolatile::text
                 || ':config=' || coalesce(pg_catalog.array_to_string(p.proconfig, ';'), '-')
                 || ':acl=' || coalesce((SELECT pg_catalog.string_agg(g.v, '+' ORDER BY g.v) FROM (
                      SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END
                             || ':' || a.privilege_type AS v
                        FROM pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
                       WHERE a.grantee <> p.proowner) g), '') AS v
            FROM pg_catalog.pg_proc p
           WHERE p.oid IN (pg_catalog.to_regprocedure('core.workspace_member_directory(text, integer, integer)'),
                           pg_catalog.to_regprocedure('core.admin_member_directory(text, integer, integer)'))) f), '') AS functions,
       coalesce((SELECT pg_catalog.string_agg(
                   pol.polname::text || ':' || pol.polcmd::text || ':permissive=' || pol.polpermissive::text
                   || ':roles=' || coalesce((SELECT pg_catalog.string_agg(pg_catalog.pg_get_userbyid(r)::text, '+' ORDER BY pg_catalog.pg_get_userbyid(r)::text)
                                              FROM pg_catalog.unnest(pol.polroles) r), '')
                   || ':using=' || coalesce(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '')
                   || ':check=' || coalesce(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), ''), ',')
                   FROM pg_catalog.pg_policy pol
                  WHERE pol.polrelid = pg_catalog.to_regclass('core.workspace_membership')
                    AND pol.polname = 'workspace_directory_definer_select'), '') AS policy`;

export interface MemberDirectoryState {
  functions: string;
  policy: string;
}

const FN_STATE = (signature: string, volatile: 's' | 'v') =>
  `${signature}:owner=rab_secure_owner:definer=true:volatile=${volatile}:config=search_path=pg_catalog, pg_temp:acl=crewflow_app:EXECUTE`;

export const EXPECTED_MEMBER_DIRECTORY_STATE: Readonly<MemberDirectoryState> =
  Object.freeze({
    functions: [
      FN_STATE('core.admin_member_directory(text,integer,integer)', 's'),
      FN_STATE('core.workspace_member_directory(text,integer,integer)', 'v'),
    ]
      .sort()
      .join(','),
    policy:
      "workspace_directory_definer_select:r:permissive=true:roles=rab_secure_owner:using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (current_setting('rab.member_directory'::text, true) = 'on'::text)):check=",
  });

/** Every difference between the catalog and EXPECTED_MEMBER_DIRECTORY_STATE (empty = as reviewed). */
export function memberDirectoryStateProblems(
  row: MemberDirectoryState | undefined,
): string[] {
  if (!row) return ['member directory: catalog state unreadable'];
  const problems: string[] = [];
  for (const key of Object.keys(EXPECTED_MEMBER_DIRECTORY_STATE) as Array<
    keyof MemberDirectoryState
  >) {
    if (String(row[key]) !== String(EXPECTED_MEMBER_DIRECTORY_STATE[key])) {
      problems.push(
        `member directory ${key}: expected ${JSON.stringify(EXPECTED_MEMBER_DIRECTORY_STATE[key])}, found ${JSON.stringify(row[key])}`,
      );
    }
  }
  return problems;
}
