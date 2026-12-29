// sql-injection-reviewed-file: SQL definition module (database layer). No interpolation at all: every statement is a fixed
// string of this repository; no request or row data reaches these templates. Reviewed 2026-12-27 (SQL-REVIEW §97 B).
/**
 * BUG-016 (P3, rises with BUG-002; SQL approved by the owner as H39 B, SQL-REVIEW §97 B): `core.organisation_slug_taken`
 * also refuses reserved host labels. FROZEN with migration OrganisationSlugReserved1786724530000: any change goes back to
 * the owner first.
 *
 * Before (host-label-namespace-sql.ts, HostLabelNamespace1786719820000) the one availability check for a new or changed
 * organisation slug looked at organisations, workspace subdomains and released labels only, so a slug such as `api`,
 * `www` or `platform` could be claimed. After, a reserved label (a core.reserved_host_label row or a reserved prefix,
 * through the existing core.host_label_is_reserved) is never available, whoever asks: `p_exclude_org_id` does not exempt
 * it, and NULL / '' count as reserved (fail closed). Existing slugs are never renamed: updateSubdomain returns before the
 * check when the slug is unchanged.
 *
 * The slug guard trigger core.host_label_guard_organisation() is deliberately unchanged: bootstrap_first_platform_admin
 * inserts slug 'platform', which is reserved (owner question B2: not now; tracked with BUG-002).
 *
 * CREATE OR REPLACE keeps the owner (rab_secure_owner), SECURITY DEFINER, proconfig and the ACL (EXECUTE for crewflow_app
 * and crewflow, PUBLIC revoked); the migration proves it by reading ORGANISATION_SLUG_TAKEN_SIGNATURE_SQL before and after.
 */

/** Refuses unless the session can act as the function's owner. */
export const ORGANISATION_SLUG_RESERVED_AUTHORITY_SQL = `DO $authority$
BEGIN
  IF NOT pg_has_role(current_user, 'rab_secure_owner', 'USAGE') THEN
    RAISE EXCEPTION 'OrganisationSlugReserved1786724530000 must run as the bootstrap identity (the function is owned by rab_secure_owner); refusing as %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$authority$;`;

/** Owner, DEFINER flag, search_path and ACL (role names only) of the function; no row when it does not exist. */
export const ORGANISATION_SLUG_TAKEN_SIGNATURE_SQL = `SELECT pg_get_userbyid(p.proowner) || '|definer=' || p.prosecdef || '|' || coalesce(array_to_string(p.proconfig, ','), '')
       || '|' || coalesce((SELECT string_agg(pg_get_userbyid(x.grantee) || ':' || x.privilege_type, ',' ORDER BY pg_get_userbyid(x.grantee), x.privilege_type)
                             FROM aclexplode(p.proacl) x), 'NULL-ACL') AS sig
  FROM pg_proc p
 WHERE p.oid = to_regprocedure('core.organisation_slug_taken(citext,uuid)');`;

/** up(): the one DDL statement. */
export const ORGANISATION_SLUG_TAKEN_RESERVED_SQL = `CREATE OR REPLACE FUNCTION core.organisation_slug_taken(p_slug citext, p_exclude_org_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'core', 'pg_temp'
AS $ot$
DECLARE
  v text := pg_catalog.lower(p_slug::text);
BEGIN
  -- BUG-016: a reserved label (a core.reserved_host_label row or a reserved prefix) is never available as a new or
  -- changed organisation slug, whoever asks; p_exclude_org_id does not exempt it. NULL / '' count as reserved
  -- (fail closed). The slug guard trigger is unchanged on purpose: bootstrap_first_platform_admin inserts 'platform'.
  RETURN core.host_label_is_reserved(v)
      OR EXISTS (SELECT 1 FROM core.organisation WHERE slug = p_slug AND id <> p_exclude_org_id)
      OR EXISTS (SELECT 1 FROM core.manager_workspace w WHERE w.subdomain OPERATOR(public.=) p_slug AND w.organisation_id IS DISTINCT FROM p_exclude_org_id)
      OR EXISTS (SELECT 1 FROM core.released_host_label r
                  WHERE r.label = v AND r.reclaimed_at IS NULL AND r.reserved_until > now() AND r.organisation_id IS DISTINCT FROM p_exclude_org_id);
END;
$ot$;`;

/** down(): the HostLabelNamespace1786719820000 definition (host-label-namespace-sql.ts), byte for byte. */
export const ORGANISATION_SLUG_TAKEN_BEFORE_SQL = `CREATE OR REPLACE FUNCTION core.organisation_slug_taken(p_slug citext, p_exclude_org_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'core', 'pg_temp'
AS $ot$
DECLARE
  v text := pg_catalog.lower(p_slug::text);
BEGIN
  RETURN EXISTS (SELECT 1 FROM core.organisation WHERE slug = p_slug AND id <> p_exclude_org_id)
      OR EXISTS (SELECT 1 FROM core.manager_workspace w WHERE w.subdomain OPERATOR(public.=) p_slug AND w.organisation_id IS DISTINCT FROM p_exclude_org_id)
      OR EXISTS (SELECT 1 FROM core.released_host_label r
                  WHERE r.label = v AND r.reclaimed_at IS NULL AND r.reserved_until > now() AND r.organisation_id IS DISTINCT FROM p_exclude_org_id);
END;
$ot$;`;

/**
 * Read-only pre-check, run once by the owner (or an operator the owner names) before merge, on each environment, as
 * crewflow (EXECUTE on host_label_collision_report is granted to crewflow only). It changes nothing: it lists existing
 * organisations whose slug is reserved; they keep it (never renamed silently, owner question B3).
 */
export const ORGANISATION_SLUG_RESERVED_PRECHECK_SQL = `SELECT label, organisation_id
  FROM core.host_label_collision_report()
 WHERE problem = 'RESERVED_ORGANISATION_SLUG'
 ORDER BY label;`;
