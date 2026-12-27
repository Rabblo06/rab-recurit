CREATE FUNCTION core.first_run_is_open()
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
