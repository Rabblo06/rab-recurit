import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * TW-11 / owner decision H66 (a), H90 (SQL-REVIEW-DB-PRS.md §117, approved as written): the first person to sign up on an
 * EMPTY install becomes the platform admin, through a public first-run route (`GET` / `POST /rest/v1/auth/first-run`) that
 * works only while the install is empty, under the advisory lock, and then closes for good. It replaces the
 * `BOOTSTRAP_ADMIN_*` boot-time bootstrap (removed in the same PR); the operator command `bootstrap-admin` and its function
 * `core.bootstrap_first_platform_admin` are unchanged (§117 Q2, option 1).
 *
 * Two new SECURITY DEFINER functions, owned by `rab_secure_owner`, `search_path` pinned to `pg_catalog, pg_temp`, every name
 * schema-qualified. EXECUTE is revoked from PUBLIC and granted to `crewflow_app` only (the API runtime must reach them; the
 * runtime login `crewflow_owner` holds it through its `crewflow_app` membership). Nothing to `crewflow`.
 *
 *   core.first_run_is_open() → boolean
 *     true only while core.platform_admin, core.organisation and core."user" are all empty (§117 Q1, option 1: stricter
 *     than "no platform admin", so a seeded or upgraded database with tenants but no admin can never be handed to a
 *     stranger). Discloses nothing else (no count, no email).
 *
 *   core.first_run_create_platform_admin(email, first, last, org name, org slug, argon2id hash) → (outcome, user_id, organisation_id)
 *     1. pg_advisory_xact_lock(hashtext('rab_bootstrap_platform_admin')): the key core.bootstrap_first_platform_admin
 *        already takes, so the CLI bootstrap and this route serialise; two concurrent first-runs → one admin.
 *     2. Not empty (any platform_admin row ever, revoked included; any organisation; any user) → 'CLOSED', nothing written.
 *     3. Input checked again (22023 on anything malformed, nothing written): email shape, names, organisation name ≤ 120,
 *        slug shape, an argon2id hash (the password itself never reaches the database).
 *     4. organisation, user (ACTIVE, the person's own password, email_verified_at NULL: §117 Q4, option 1) and the
 *        platform_admin row (granted_by NULL) → 'CREATED'.
 *
 * Differences from Twenty, on purpose (sign-in-up.service.ts hasServerAdmin / signUpOnNewWorkspace): serialised under a lock
 * (Twenty's count-then-insert can mint two admins); only the platform_admin row is granted (no impersonation right, H86);
 * never reopens once any platform_admin row has existed.
 *
 * No table, column, policy, RLS or FORCE change; no role gains a table privilege, membership, BYPASSRLS or ownership. Both
 * functions write the three pre-auth tables through their existing owner-only definer policies, exactly like
 * core.bootstrap_first_platform_admin and core.create_organisation. down() drops both functions and deletes no data (an
 * admin created through the route is an ordinary platform_admin row).
 *
 * SECURITY TRADE-OFF (H66, THREAT-MODEL.md "First sign-up becomes the platform admin"): until the first sign-up, anyone who
 * can reach the address can become the platform admin. Mitigation: the deploy-guide step "Sign up first, before sharing the
 * address"; the functions are inert on every install that has a platform admin, an organisation or a user.
 *
 * The SQL below is byte-for-byte the approved text (UP and DOWN blocks of §117); first-run-platform-admin-sql.spec.ts compares
 * what up() and down() emit with the committed copy of that text (../first-run-platform-admin.approved-*.sql), byte for byte
 * and with whitespace collapsed, so any change to a token fails the build. Each is ONE multi-statement query (no parameters,
 * so PostgreSQL's simple-query protocol runs them in order inside the migration's transaction).
 */
/** §117 UP, verbatim. */
export const FIRST_RUN_PLATFORM_ADMIN_UP_SQL = `CREATE FUNCTION core.first_run_is_open()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NOT EXISTS (SELECT 1 FROM core.platform_admin)
     AND NOT EXISTS (SELECT 1 FROM core.organisation)
     AND NOT EXISTS (SELECT 1 FROM core."user");
$$;
ALTER FUNCTION core.first_run_is_open() OWNER TO rab_secure_owner;
REVOKE ALL ON FUNCTION core.first_run_is_open() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.first_run_is_open() TO crewflow_app;

CREATE FUNCTION core.first_run_create_platform_admin(
  p_email public.citext, p_first_name text, p_last_name text, p_org_name text, p_org_slug public.citext, p_password_hash text
)
RETURNS TABLE (outcome text, user_id uuid, organisation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_email text := lower(btrim(coalesce(p_email::text, '')));
  v_slug text := lower(btrim(coalesce(p_org_slug::text, '')));
  v_first text := btrim(coalesce(p_first_name, ''));
  v_last text := btrim(coalesce(p_last_name, ''));
  v_org_name text := btrim(coalesce(p_org_name, ''));
  v_user uuid;
  v_org uuid;
BEGIN
  -- The key core.bootstrap_first_platform_admin already takes: the old CLI bootstrap and this route serialise.
  PERFORM pg_advisory_xact_lock(hashtext('rab_bootstrap_platform_admin'));

  -- Open only on an empty install. Any platform_admin row ever (revoked included) closes it for good.
  IF EXISTS (SELECT 1 FROM core.platform_admin)
     OR EXISTS (SELECT 1 FROM core.organisation)
     OR EXISTS (SELECT 1 FROM core."user") THEN
    RETURN QUERY SELECT 'CLOSED'::text, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  IF v_email = '' OR length(v_email) > 320 OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'first_run_create_platform_admin: a valid email address is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_first = '' OR v_last = '' OR length(v_first) > 200 OR length(v_last) > 200 THEN
    RAISE EXCEPTION 'first_run_create_platform_admin: first and last name are required (up to 200 characters)' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_org_name = '' OR length(v_org_name) > 120 THEN
    RAISE EXCEPTION 'first_run_create_platform_admin: organisation name is required (up to 120 characters)' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_slug !~ '^[a-z0-9][a-z0-9-]{0,62}$' THEN
    RAISE EXCEPTION 'first_run_create_platform_admin: organisation slug must be lowercase letters, digits and hyphens' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_password_hash IS NULL OR left(p_password_hash, 10) <> '$argon2id$' OR length(p_password_hash) > 512 THEN
    RAISE EXCEPTION 'first_run_create_platform_admin: an argon2id password hash is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  INSERT INTO core.organisation (name, slug) VALUES (v_org_name, v_slug::public.citext) RETURNING id INTO v_org;

  INSERT INTO core."user" (organisation_id, email, first_name, last_name, status, password_hash, must_reset_password)
  VALUES (v_org, v_email::public.citext, v_first, v_last, 'active', p_password_hash, false)
  RETURNING id INTO v_user;

  INSERT INTO core.platform_admin (user_id, granted_by) VALUES (v_user, NULL);

  RETURN QUERY SELECT 'CREATED'::text, v_user, v_org;
END
$$;
ALTER FUNCTION core.first_run_create_platform_admin(public.citext, text, text, text, public.citext, text) OWNER TO rab_secure_owner;
REVOKE ALL ON FUNCTION core.first_run_create_platform_admin(public.citext, text, text, text, public.citext, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.first_run_create_platform_admin(public.citext, text, text, text, public.citext, text) TO crewflow_app;
`;

/** §117 DOWN, verbatim. */
export const FIRST_RUN_PLATFORM_ADMIN_DOWN_SQL = `DROP FUNCTION IF EXISTS core.first_run_create_platform_admin(public.citext, text, text, text, public.citext, text);
DROP FUNCTION IF EXISTS core.first_run_is_open();
`;

export class FirstRunPlatformAdmin1786724490000 implements MigrationInterface {
  name = 'FirstRunPlatformAdmin1786724490000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(FIRST_RUN_PLATFORM_ADMIN_UP_SQL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(FIRST_RUN_PLATFORM_ADMIN_DOWN_SQL);
  }
}
