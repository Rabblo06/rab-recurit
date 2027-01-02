-- Deploy-order real-container tests (TEST-ONLY, disposable stack): the SAME synthetic staffing picture as
-- seed-organisations.sql, written in the layout the current release serves from (§84 C5: one schema per workspace, the old
-- core copies dropped). seed-organisations.sql stays for the pre-HWS images (R254 / R256 / 0.6.0), whose business rows live
-- in core.
--
-- Run by run-db-setup-tests.cjs (O1) as the disposable stack's PostgreSQL superuser (psql -v ON_ERROR_STOP=1), after a fresh
-- install of THIS release. The driver sets two session values first (validated there, never free text):
--   dot.app_version   this image's release version (readAppVersion(), read inside the image);
--   dot.initial_step  lastStepOfVersion(dot.app_version), read inside the image: the step a NEW workspace's is_initial
--                     logbook row names (markNewWorkspaceInitial), so the seeded workspaces read as adopted at this version.
--
-- Two organisations (dot-seed-a, dot-seed-b), per organisation, in the order ManagerWorkspaceService.createFor writes them:
--   core: the organisation, a CEO, the ceo / staff roles and user_role rows, its manager workspace (schema_status CREATING),
--         then the workspace's schema built by the product's own definer core.provision_workspace(uuid) with the organisation
--         and the OWNER bound (the function refuses anything else), the is_initial logbook row (scope workspace_init, the
--         new workspace bound), the CEO's manager_profile and membership, three staff users (user_role, membership), a payroll
--         calendar and period;
--   the workspace schema workspace_<32 hex>: two venues, a job role, three staff profiles, a completed shift two days ago
--         (2 needed, 2 worked) and an upcoming one (2 needed: 1 confirmed, 1 offered), assignments, offers, attendance
--         (worked minutes from the fixed clock-in/out below: 8 h minus a 30 min break = 450), approved payroll records and a
--         payroll run with its lines.
-- Every value is synthetic (.invalid e-mail domain, no real person). Money is bigint pence. Not written (the seeded workspaces
-- are fixture workspaces, as TestIdentityFactory's are): the standard-object metadata createFor syncs.
-- Idempotence: refuses to run twice (the slugs are UNIQUE). Every schema name is derived from the workspace id and checked
-- against ^workspace_[0-9a-f]{32}$ before use; every value reaches the dynamic statements as a bound parameter (USING).
\set ON_ERROR_STOP on
SET client_min_messages = warning;
DO $seed$
DECLARE
  tag text;
  org uuid; ceo uuid; ws uuid; s text; outcome text; role_id uuid; staff_role uuid; venue1 uuid; venue2 uuid; jr uuid;
  staff_user uuid; staff_ids uuid[]; sp uuid;
  past_shift uuid; future_shift uuid; asg uuid; att uuid; rec uuid; cal uuid; per uuid; run uuid;
  i int;
  app_version constant text := current_setting('dot.app_version');
  initial_step constant text := current_setting('dot.initial_step');
  -- A fixed synthetic argon2id-shaped value: nobody can log in with it (no password produces it in this test).
  pw constant text := '$argon2id$v=19$m=19456,t=2,p=1$ZG90c2VlZHNhbHQwMDAwMA$ZG90LXNlZWQtbm90LWEtcmVhbC1oYXNoLTAwMDAwMDA';
  t0 constant timestamptz := date_trunc('day', now()) - interval '2 days' + interval '9 hours';
BEGIN
  IF app_version !~ '^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$' OR initial_step !~ '^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})_[A-Za-z][A-Za-z0-9]{0,150}(_[0-9]{13})?$'
     OR split_part(initial_step, '_', 1) <> app_version THEN
    RAISE EXCEPTION 'seed-organisations-hws: dot.app_version / dot.initial_step are not a version and a step of that version';
  END IF;
  FOREACH tag IN ARRAY ARRAY['a', 'b'] LOOP
    INSERT INTO core.organisation (name, slug) VALUES ('Deploy-order seed ' || upper(tag), 'dot-seed-' || tag) RETURNING id INTO org;
    INSERT INTO core."user" (organisation_id, email, password_hash, first_name, last_name, status)
      VALUES (org, 'ceo-' || tag || '@dot-seed.invalid', pw, 'Seed', 'Ceo ' || upper(tag), 'active') RETURNING id INTO ceo;
    INSERT INTO core.role (organisation_id, key, name, is_system) VALUES (org, 'ceo', 'CEO', true) RETURNING id INTO role_id;
    INSERT INTO core.role (organisation_id, key, name, is_system) VALUES (org, 'staff', 'Staff', true) RETURNING id INTO staff_role;
    INSERT INTO core.user_role (user_id, role_id, organisation_id) VALUES (ceo, role_id, org);
    INSERT INTO core.manager_workspace (organisation_id, owner_user_id, name, subdomain, status, schema_status)
      VALUES (org, ceo, 'Seed workspace ' || upper(tag), 'dot-seed-' || tag, 'active', 'CREATING') RETURNING id INTO ws;

    -- The workspace's schema, built the way the API builds it (the server path), the organisation and the OWNER bound.
    PERFORM set_config('rab.organisation_id', org::text, true), set_config('rab.user_id', ceo::text, true), set_config('rab.workspace_id', '', true);
    outcome := core.provision_workspace(ws);
    IF outcome IS DISTINCT FROM 'READY' THEN
      RAISE EXCEPTION 'seed-organisations-hws: core.provision_workspace returned % for workspace %', outcome, tag;
    END IF;
    s := 'workspace_' || replace(ws::text, '-', '');
    IF s !~ '^workspace_[0-9a-f]{32}$' OR NOT EXISTS (SELECT 1 FROM core.workspace_schema_registry r WHERE r.workspace_id = ws AND r.schema_name = s AND r.status = 'READY') THEN
      RAISE EXCEPTION 'seed-organisations-hws: workspace % has no READY registry row for its derived schema', tag;
    END IF;
    -- Its is_initial logbook row, as markNewWorkspaceInitial writes it (scope workspace_init, the new workspace bound).
    PERFORM set_config('rab.upgrade_scope', 'workspace_init', true), set_config('rab.workspace_id', ws::text, true);
    INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced)
      VALUES (initial_step, 'completed', 1, app_version, true, ws, false);
    PERFORM set_config('rab.upgrade_scope', '', true);

    INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES (org, ceo, 'ceo', ws);
    INSERT INTO core.workspace_membership (organisation_id, user_id, workspace_id, status, source) VALUES (org, ceo, ws, 'active', 'write_path');
    EXECUTE format('INSERT INTO %I.venue (organisation_id, name, created_by, workspace_id) VALUES ($1, $2, $3, $4) RETURNING id', s)
      INTO venue1 USING org, 'Seed Hall ' || upper(tag), ceo, ws;
    EXECUTE format('INSERT INTO %I.venue (organisation_id, name, created_by, workspace_id) VALUES ($1, $2, $3, $4) RETURNING id', s)
      INTO venue2 USING org, 'Seed Garden ' || upper(tag), ceo, ws;
    EXECUTE format('INSERT INTO %I.job_role (organisation_id, name, default_rate_pence, created_by, workspace_id) VALUES ($1, $2, 1500, $3, $4) RETURNING id', s)
      INTO jr USING org, 'Seed Bartender', ceo, ws;
    staff_ids := ARRAY[]::uuid[];
    FOR i IN 1..3 LOOP
      INSERT INTO core."user" (organisation_id, email, password_hash, first_name, last_name, status)
        VALUES (org, 'staff' || i || '-' || tag || '@dot-seed.invalid', pw, 'Seed', 'Staff ' || i, 'active') RETURNING id INTO staff_user;
      INSERT INTO core.user_role (user_id, role_id, organisation_id) VALUES (staff_user, staff_role, org);
      EXECUTE format('INSERT INTO %I.staff_profile (organisation_id, user_id, staff_ref, created_by, workspace_id) VALUES ($1, $2, $3, $4, $5) RETURNING id', s)
        INTO sp USING org, staff_user, 'DOT-' || upper(tag) || '-' || i, ceo, ws;
      INSERT INTO core.workspace_membership (organisation_id, user_id, workspace_id, status, source) VALUES (org, staff_user, ws, 'active', 'write_path');
      staff_ids := staff_ids || sp;
    END LOOP;
    -- A completed shift two days ago (2 needed, 2 worked) and an upcoming one (2 needed: 1 confirmed, 1 offered).
    EXECUTE format('INSERT INTO %I.shift (organisation_id, venue_id, job_role_id, starts_at, ends_at, break_minutes, required_count, filled_count, pay_rate_pence, status, created_by, workspace_id)
                    VALUES ($1, $2, $3, $4, $5, 30, 2, 2, 1500, $6, $7, $8) RETURNING id', s)
      INTO past_shift USING org, venue1, jr, t0, t0 + interval '8 hours', 'completed', ceo, ws;
    EXECUTE format('INSERT INTO %I.shift (organisation_id, venue_id, job_role_id, starts_at, ends_at, break_minutes, required_count, filled_count, pay_rate_pence, status, created_by, workspace_id)
                    VALUES ($1, $2, $3, $4, $5, 30, 2, 1, 1500, $6, $7, $8) RETURNING id', s)
      INTO future_shift USING org, venue2, jr, t0 + interval '4 days', t0 + interval '4 days 8 hours', 'partially_filled', ceo, ws;
    INSERT INTO core.payroll_calendar (organisation_id, year, version, source, created_by) VALUES (org, 2026, 1, 'deploy-order-seed', ceo) RETURNING id INTO cal;
    INSERT INTO core.payroll_calendar_period (organisation_id, calendar_id, period_start, period_end, payday)
      VALUES (org, cal, (t0 - interval '7 days')::date, (t0 + interval '6 days')::date, (t0 + interval '10 days')::date) RETURNING id INTO per;
    EXECUTE format('INSERT INTO %I.payroll_run (organisation_id, workspace_id, period_id, prepared_by) VALUES ($1, $2, $3, $4) RETURNING id', s)
      INTO run USING org, ws, per, ceo;
    FOR i IN 1..2 LOOP
      EXECUTE format('INSERT INTO %I.shift_assignment (organisation_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, assigned_by, confirmed_at, period, workspace_id)
                      VALUES ($1, $2, $3, $4, 1500, $5, $6, $7, $8) RETURNING id', s)
        INTO asg USING org, past_shift, staff_ids[i], 'completed', ceo, t0 - interval '1 day', tstzrange(t0, t0 + interval '8 hours'), ws;
      EXECUTE format('INSERT INTO %I.job_offer (organisation_id, shift_assignment_id, staff_profile_id, status, sent_at, expires_at, estimated_pay_pence, created_by, workspace_id)
                      VALUES ($1, $2, $3, $4, $5, $6, 11250, $7, $8)', s)
        USING org, asg, staff_ids[i], 'staff_accepted', t0 - interval '2 days', t0 - interval '1 day', ceo, ws;
      EXECUTE format('INSERT INTO %I.attendance (organisation_id, shift_assignment_id, shift_id, staff_profile_id, workspace_id, clock_in_at, clock_out_at, status, worked_minutes, earned_pence)
                      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 450, 11250) RETURNING id', s)
        INTO att USING org, asg, past_shift, staff_ids[i], ws, t0, t0 + interval '8 hours', 'approved';
      EXECUTE format('INSERT INTO %I.payroll_record (organisation_id, workspace_id, attendance_id, shift_id, staff_profile_id, status, worked_minutes, pay_rate_pence, amount_pence, approved_at, approved_by)
                      VALUES ($1, $2, $3, $4, $5, $6, 450, 1500, 11250, $7, $8) RETURNING id', s)
        INTO rec USING org, ws, att, past_shift, staff_ids[i], 'approved', t0 + interval '1 day', ceo;
      EXECUTE format('INSERT INTO %I.payroll_run_line (organisation_id, workspace_id, run_id, payroll_record_id, staff_profile_id, work_date, worked_minutes, pay_rate_pence, amount_pence)
                      VALUES ($1, $2, $3, $4, $5, $6, 450, 1500, 11250)', s)
        USING org, ws, run, rec, staff_ids[i], t0::date;
    END LOOP;
    EXECUTE format('INSERT INTO %I.shift_assignment (organisation_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, assigned_by, confirmed_at, period, workspace_id)
                    VALUES ($1, $2, $3, $4, 1500, $5, now(), $6, $7)', s)
      USING org, future_shift, staff_ids[1], 'confirmed', ceo, tstzrange(t0 + interval '4 days', t0 + interval '4 days 8 hours'), ws;
    EXECUTE format('INSERT INTO %I.shift_assignment (organisation_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, assigned_by, period, workspace_id)
                    VALUES ($1, $2, $3, $4, 1500, $5, $6, $7) RETURNING id', s)
      INTO asg USING org, future_shift, staff_ids[3], 'offered', ceo, tstzrange(t0 + interval '4 days', t0 + interval '4 days 8 hours'), ws;
    EXECUTE format('INSERT INTO %I.job_offer (organisation_id, shift_assignment_id, staff_profile_id, status, sent_at, expires_at, estimated_pay_pence, created_by, workspace_id)
                    VALUES ($1, $2, $3, $4, now(), now() + interval ''3 days'', 11250, $5, $6)', s)
      USING org, asg, staff_ids[3], 'pending', ceo, ws;
    PERFORM set_config('rab.organisation_id', '', true), set_config('rab.user_id', '', true), set_config('rab.workspace_id', '', true);
  END LOOP;
END
$seed$;
