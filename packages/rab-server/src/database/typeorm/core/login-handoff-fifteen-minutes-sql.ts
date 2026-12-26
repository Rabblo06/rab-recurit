// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (the two lifetime ceilings, 60 and 900, and the live cap 5); no request or row data reaches these templates. Reviewed 2026-12-26 (lane tw-be, SQL draft TW-9).
/**
 * FROZEN with migration LoginHandoffFifteenMinutes1786724640000 (never edited after merge; a change is a new file + migration).
 *
 * Owner decision H65 (2026-12-26, "the login token works like Twenty's (15 minutes)"), SQL draft TW-9
 * (plan-docs/tw-be-SQL-DRAFT.md; SQL-REVIEW §115, queue H85). Twenty's login token lives 15 minutes and is ONE USE:
 * `LOGIN_TOKEN_EXPIRES_IN = '15m'` (twenty-server/src/engine/core-modules/twenty-config/config-variables.ts:440), and
 * `consumeLoginTokenOrThrow` burns its jti on first use (auth/token/services/login-token.service.ts:92-110).
 *
 * The ONLY change: the cross-host login handoff's lifetime ceiling, 60 s → 900 s, in the two places that hold it —
 *   1. the table CHECK `login_handoff_lifetime_check`;
 *   2. the clamp in `core.login_handoff_create` (CREATE OR REPLACE: owner rab_secure_owner, SECURITY DEFINER, search_path
 *      and the EXECUTE grants are kept by PostgreSQL). Its body is the LoginHandoff1786719910000 body with the clamp
 *      written as 900 (the spec proves every other character is identical).
 * Unchanged: burn-first single use, audience, workspace, suspension, security_version and live-source-session checks in
 * consume and peek, the cap of 5 live handoffs per user, cleanup, RLS (ENABLE + FORCE), policies and grants.
 */

export const LOGIN_HANDOFF_ORIGINAL_MAX_TTL_SECONDS = 60;
export const LOGIN_HANDOFF_FIFTEEN_MINUTES_MAX_TTL_SECONDS = 900;
const LIVE_PER_USER = 5;

const lifetimeConstraintSql = (maxTtlSeconds: number): string => `
ALTER TABLE core.login_handoff DROP CONSTRAINT login_handoff_lifetime_check;
ALTER TABLE core.login_handoff ADD CONSTRAINT login_handoff_lifetime_check
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '${maxTtlSeconds} seconds');
`;

/** `core.login_handoff_create` with the given clamp; with 60 it is exactly the 1786719910000 definition (spec-pinned). */
export const loginHandoffCreateFunctionSql = (maxTtlSeconds: number): string => `CREATE OR REPLACE FUNCTION core.login_handoff_create(p_source_session_id uuid, p_token_hash text, p_ttl_seconds integer DEFAULT 30)
RETURNS TABLE (handoff_id uuid, audience_label text, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
#variable_conflict use_column
DECLARE
  v_org   uuid := core.current_org();
  v_uid   uuid := core.current_uid();
  v_ttl   integer := LEAST(GREATEST(coalesce(p_ttl_seconds, 30), 1), ${maxTtlSeconds});
  v_ws    uuid;
  v_label text;
  v_app   text;
  v_prov  text;
  v_mfa   timestamptz;
  v_sv    bigint;
  v_live  integer;
  v_id    uuid;
  v_exp   timestamptz;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'login_handoff: token hash must be lowercase hex64' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_org IS NULL OR v_uid IS NULL THEN RETURN; END IF;

  SELECT s.workspace_id, s.application_target, s.auth_provider, s.mfa_verified_at
    INTO v_ws, v_app, v_prov, v_mfa
    FROM core.user_session s
   WHERE s.id = p_source_session_id AND s.organisation_id = v_org AND s.user_id = v_uid AND s.revoked_at IS NULL
     AND s.absolute_expires_at > pg_catalog.now() AND (s.idle_expires_at IS NULL OR s.idle_expires_at > pg_catalog.now())
     AND s.workspace_id IS NOT NULL;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT u.security_version INTO v_sv FROM core."user" u
   WHERE u.id = v_uid AND u.organisation_id = v_org AND u.status = 'active' AND u.deleted_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT pg_catalog.lower(w.subdomain::text) INTO v_label FROM core.manager_workspace w
   WHERE w.id = v_ws AND w.organisation_id = v_org AND w.status = 'active' AND w.schema_status = 'READY';
  IF NOT FOUND OR NOT coalesce(core.workspace_schema_routable(v_ws), false)
     OR coalesce(core.organisation_is_suspended(v_org), true) THEN
    RETURN;
  END IF;

  SELECT count(*)::int INTO v_live FROM core.login_handoff h
   WHERE h.user_id = v_uid AND h.consumed_at IS NULL AND h.expires_at > pg_catalog.now();
  IF v_live >= ${LIVE_PER_USER} THEN
    RAISE EXCEPTION 'login_handoff: too many live handoffs for this user' USING ERRCODE = 'CWH01';
  END IF;

  INSERT INTO core.login_handoff (organisation_id, user_id, source_session_id, workspace_id, audience_label,
                                  application_target, auth_provider, mfa_verified_at, security_version, token_hash,
                                  created_at, expires_at)
  VALUES (v_org, v_uid, p_source_session_id, v_ws, v_label, v_app, v_prov, v_mfa, v_sv, p_token_hash,
          pg_catalog.now(), pg_catalog.now() + pg_catalog.make_interval(secs => v_ttl))
  RETURNING id, login_handoff.expires_at INTO v_id, v_exp;

  RETURN QUERY SELECT v_id, v_label, v_exp;
END;
$f$;
`;

export const LOGIN_HANDOFF_FIFTEEN_MINUTES_UP_SQL =
  lifetimeConstraintSql(LOGIN_HANDOFF_FIFTEEN_MINUTES_MAX_TTL_SECONDS) + loginHandoffCreateFunctionSql(LOGIN_HANDOFF_FIFTEEN_MINUTES_MAX_TTL_SECONDS);

/** Run as rab_secure_owner (SET LOCAL ROLE): the table is FORCE, so any other non-superuser member counts 0 rows. */
export const LOGIN_HANDOFF_ROWS_OVER_ORIGINAL_CEILING_SQL = `SELECT count(*)::int AS n FROM core.login_handoff WHERE expires_at > created_at + interval '${LOGIN_HANDOFF_ORIGINAL_MAX_TTL_SECONDS} seconds'`;

export const LOGIN_HANDOFF_FIFTEEN_MINUTES_DOWN_SQL =
  lifetimeConstraintSql(LOGIN_HANDOFF_ORIGINAL_MAX_TTL_SECONDS) + loginHandoffCreateFunctionSql(LOGIN_HANDOFF_ORIGINAL_MAX_TTL_SECONDS);

/** Post-condition, read from the catalogue only (no RLS applies): one row. */
export const LOGIN_HANDOFF_FIFTEEN_MINUTES_STATE_SQL = `
SELECT
  (SELECT pg_catalog.pg_get_constraintdef(c.oid) FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'core.login_handoff'::regclass AND c.conname = 'login_handoff_lifetime_check') AS lifetime_check,
  (SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
    WHERE p.oid = 'core.login_handoff_create(uuid, text, integer)'::regprocedure) AS create_owner,
  (SELECT p.prosecdef FROM pg_catalog.pg_proc p
    WHERE p.oid = 'core.login_handoff_create(uuid, text, integer)'::regprocedure) AS create_definer,
  (SELECT pg_catalog.array_to_string(p.proconfig, ';') FROM pg_catalog.pg_proc p
    WHERE p.oid = 'core.login_handoff_create(uuid, text, integer)'::regprocedure) AS create_config,
  pg_catalog.has_function_privilege('crewflow_app', 'core.login_handoff_create(uuid, text, integer)', 'EXECUTE') AS app_execute,
  (SELECT p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')
     FROM pg_catalog.pg_proc p WHERE p.oid = 'core.login_handoff_create(uuid, text, integer)'::regprocedure) AS public_execute,
  (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_catalog.pg_class c
    WHERE c.oid = 'core.login_handoff'::regclass) AS rls_forced
`;

export interface LoginHandoffFifteenMinutesState {
  lifetime_check: string | null;
  create_owner: string | null;
  create_definer: boolean | null;
  create_config: string | null;
  app_execute: boolean;
  public_execute: boolean | null;
  rls_forced: boolean | null;
}

/** Problems with the state after up() (`expectedCeiling` = '00:15:00') or after down() ('00:01:00'); empty when right. */
export function loginHandoffLifetimeProblems(state: LoginHandoffFifteenMinutesState, expectedCeiling: '00:15:00' | '00:01:00'): string[] {
  const problems: string[] = [];
  if (!state.lifetime_check || !state.lifetime_check.includes(`'${expectedCeiling}'::interval`)) {
    problems.push(`login_handoff_lifetime_check is not the ${expectedCeiling} ceiling: ${state.lifetime_check ?? 'missing'}`);
  }
  if (state.create_owner !== 'rab_secure_owner') problems.push(`login_handoff_create owner is ${state.create_owner ?? 'missing'}, expected rab_secure_owner`);
  if (state.create_definer !== true) problems.push('login_handoff_create is not SECURITY DEFINER');
  if (state.create_config !== 'search_path=pg_catalog, pg_temp') problems.push(`login_handoff_create search_path changed: ${state.create_config ?? 'none'}`);
  if (state.app_execute !== true) problems.push('crewflow_app lost EXECUTE on login_handoff_create');
  if (state.public_execute !== false) problems.push('PUBLIC holds EXECUTE on login_handoff_create');
  if (state.rls_forced !== true) problems.push('core.login_handoff is no longer ENABLE + FORCE ROW LEVEL SECURITY');
  return problems;
}
