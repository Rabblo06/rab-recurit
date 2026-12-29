// sql-injection-reviewed-file: SQL definition module (database layer). No interpolation at all: every statement is a fixed
// string of this repository; no request or row data reaches these templates. Reviewed 2026-12-28 (SQL-REVIEW §132).
/**
 * BUG-039 (Low, latent; SQL approved by the owner 2026-12-27 22:40 UTC, SQL-REVIEW §132, exactly as written, after #550):
 * `core.workspace_subdomain_taken` and `core.organisation_slug_taken` compare their citext columns with citext's own
 * `OPERATOR(public.=)`. FROZEN with migration HostLabelCitextCompare1786724560000: any change goes back to the owner first.
 *
 * Both functions are SECURITY DEFINER with `search_path = pg_catalog, core, pg_temp`. citext lives in `public`, which is not
 * on that path, so a bare `slug = p_slug` resolved through citext's implicit cast to text: a case-sensitive `text = text`
 * compare that also cannot use the citext unique index. Every other compare in host-label-namespace-sql.ts already writes
 * `OPERATOR(public.=)`. Writes are lower-cased today and core.host_label_claim still refuses a cross-case duplicate at
 * insert, so this was latent; after it the availability answer is case-insensitive, as the column type intends.
 *
 * Every text below is copied byte for byte from SQL-REVIEW §132 (sections 3a, 3b, 4a, 4b and 5). The signature read is
 * §132's one statement with its `<sig>` placeholder replaced by the fixed literal of each function, nothing else.
 * CREATE OR REPLACE keeps the owner (rab_secure_owner), SECURITY DEFINER, proconfig and the ACL (EXECUTE for crewflow_app
 * and crewflow, PUBLIC revoked); the migration proves it by reading the signature before and after, per function.
 */

/** Refuses unless the session can act as the functions' owner (§132 section 5). */
export const HOST_LABEL_CITEXT_COMPARE_AUTHORITY_SQL = `DO $authority$
BEGIN
  IF NOT pg_has_role(current_user, 'rab_secure_owner', 'USAGE') THEN
    RAISE EXCEPTION 'HostLabelCitextCompare1786724560000 must run as the bootstrap identity (the functions are owned by rab_secure_owner); refusing as %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$authority$;`;

/** Owner, DEFINER flag, search_path and ACL of core.workspace_subdomain_taken; no row when it does not exist (§132 section 5). */
export const WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL = `SELECT pg_get_userbyid(p.proowner) || '|definer=' || p.prosecdef || '|' || coalesce(array_to_string(p.proconfig, ','), '')
       || '|' || coalesce((SELECT string_agg(pg_get_userbyid(x.grantee) || ':' || x.privilege_type, ',' ORDER BY pg_get_userbyid(x.grantee), x.privilege_type)
                             FROM aclexplode(p.proacl) x), 'NULL-ACL') AS sig
  FROM pg_proc p
 WHERE p.oid = to_regprocedure('core.workspace_subdomain_taken(citext,uuid)');`;

/** Owner, DEFINER flag, search_path and ACL of core.organisation_slug_taken; no row when it does not exist (§132 section 5). */
export const ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL = `SELECT pg_get_userbyid(p.proowner) || '|definer=' || p.prosecdef || '|' || coalesce(array_to_string(p.proconfig, ','), '')
       || '|' || coalesce((SELECT string_agg(pg_get_userbyid(x.grantee) || ':' || x.privilege_type, ',' ORDER BY pg_get_userbyid(x.grantee), x.privilege_type)
                             FROM aclexplode(p.proacl) x), 'NULL-ACL') AS sig
  FROM pg_proc p
 WHERE p.oid = to_regprocedure('core.organisation_slug_taken(citext,uuid)');`;

/** Order guard (§132 section 5): the live organisation_slug_taken body is #550's (BUG-016), so this never drops it. */
export const ORGANISATION_SLUG_TAKEN_HAS_BUG016_SQL = `SELECT pg_catalog.strpos(p.prosrc, 'core.host_label_is_reserved(v)') > 0 AS has_bug016
  FROM pg_proc p
 WHERE p.oid = to_regprocedure('core.organisation_slug_taken(citext,uuid)');`;

/** up(), first: §132 section 4a. */
export const WORKSPACE_SUBDOMAIN_TAKEN_CITEXT_SQL = `CREATE OR REPLACE FUNCTION core.workspace_subdomain_taken(p_subdomain citext, p_exclude_workspace_id uuid DEFAULT NULL::uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'core', 'pg_temp'
AS $wt$
BEGIN
  -- BUG-039: citext's own = (public is not on search_path; a bare = would compare as case-sensitive text).
  RETURN core.host_label_status(p_subdomain::text, p_exclude_workspace_id) IN ('TAKEN', 'RESERVED')
      OR EXISTS (SELECT 1 FROM core.manager_workspace
                  WHERE subdomain OPERATOR(public.=) p_subdomain AND (p_exclude_workspace_id IS NULL OR id <> p_exclude_workspace_id));
END;
$wt$;`;

/** up(), second: §132 section 4b. */
export const ORGANISATION_SLUG_TAKEN_CITEXT_SQL = `CREATE OR REPLACE FUNCTION core.organisation_slug_taken(p_slug citext, p_exclude_org_id uuid)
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
  -- BUG-039: citext's own = (public is not on search_path; a bare = would compare as case-sensitive text).
  RETURN core.host_label_is_reserved(v)
      OR EXISTS (SELECT 1 FROM core.organisation WHERE slug OPERATOR(public.=) p_slug AND id <> p_exclude_org_id)
      OR EXISTS (SELECT 1 FROM core.manager_workspace w WHERE w.subdomain OPERATOR(public.=) p_slug AND w.organisation_id IS DISTINCT FROM p_exclude_org_id)
      OR EXISTS (SELECT 1 FROM core.released_host_label r
                  WHERE r.label = v AND r.reclaimed_at IS NULL AND r.reserved_until > now() AND r.organisation_id IS DISTINCT FROM p_exclude_org_id);
END;
$ot$;`;

/** down(), first: §132 section 3a (HostLabelNamespace1786719820000, host-label-namespace-sql.ts), byte for byte. */
export const WORKSPACE_SUBDOMAIN_TAKEN_BEFORE_SQL = `CREATE OR REPLACE FUNCTION core.workspace_subdomain_taken(p_subdomain citext, p_exclude_workspace_id uuid DEFAULT NULL::uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'core', 'pg_temp'
AS $wt$
BEGIN
  RETURN core.host_label_status(p_subdomain::text, p_exclude_workspace_id) IN ('TAKEN', 'RESERVED')
      OR EXISTS (SELECT 1 FROM core.manager_workspace
                  WHERE subdomain = p_subdomain AND (p_exclude_workspace_id IS NULL OR id <> p_exclude_workspace_id));
END;
$wt$;`;

/** down(), second: §132 section 3b (#550's OrganisationSlugReserved1786724530000 body), byte for byte. */
export const ORGANISATION_SLUG_TAKEN_BUG016_SQL = `CREATE OR REPLACE FUNCTION core.organisation_slug_taken(p_slug citext, p_exclude_org_id uuid)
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
