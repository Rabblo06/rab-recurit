// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (the function's fixed blocks and its regprocedure literal); no request or row data reaches these templates. Reviewed 2027-01-02 (lane L16, item 16).
/**
 * FROZEN with migration LoginHandoffSingleExchange1786725160000 (never edited after merge; a change is a new file + migration).
 *
 * Item 16 (owner approval 2 Jan 05:30, "parallel hand-overs: fix it now"). Finding (Medium, pre-existing): with one stolen
 * session on the central host an attacker mints up to 5 hand-over tokens (the per-user live cap) and exchanges them in
 * parallel. `core.login_handoff_consume` only CHECKED that the source session was live; the service ended it later, in a
 * separate transaction (login-handoff.service.ts, `revokeFamily` after `issueHandedOffSession`). Every parallel exchange saw
 * it live, so one stolen session became up to 5 live sessions.
 *
 * The ONLY change: `core.login_handoff_consume` now ends the source session itself, in the same transaction that burns the
 * token, once every existing check has passed. Exactly one exchange per source session can succeed:
 *   1. `UPDATE core.refresh_token … WHERE family_id = <source> AND revoked_at IS NULL` — the source's refresh tokens;
 *   2. `UPDATE core.user_session … SET revoked_at, revoked_reason = 'login_handoff', security_version + 1 WHERE id = <source>
 *      AND revoked_at IS NULL AND <still live>` — the same columns `RefreshTokenService.revokeFamily` writes;
 *   3. no row updated in 2 → RETURN with no row, the uniform refusal.
 * The conditional UPDATE in 2 takes the row lock on the source session row. A concurrent exchange of another hand-over
 * minted from the same session blocks on it (or already in 1, on the refresh-token rows), and when the winner commits,
 * PostgreSQL re-checks the committed row version (READ COMMITTED), sees `revoked_at` set and updates nothing: that exchange
 * is refused. There is no explicit `SELECT … FOR UPDATE` on user_session: the one lock order every revoke path uses is
 * refresh_token, then user_session (`renew()` takes them in that order, #499 M1, pinned by
 * session-revoke-lock-order.arch.spec.ts, which also forbids any other row lock on user_session). Steps 1 then 2 follow that
 * order, so a concurrent renewal cannot deadlock with an exchange.
 *
 * Unchanged: the signature and result columns, LANGUAGE plpgsql, SECURITY DEFINER, `SET search_path = pg_catalog, pg_temp`,
 * volatility, the owner rab_secure_owner and the EXECUTE grants (CREATE OR REPLACE keeps owner and ACL; the migration
 * checks them after up() and down()); every line of the 1786719910000 body before the new block (the spec proves it
 * character for character); create, peek and cleanup; RLS (ENABLE + FORCE) on login_handoff, user_session and
 * refresh_token; every policy. No new object, no grant, nothing to PUBLIC, no row deleted.
 *
 * Reference (Twenty, read only): `consumeLoginTokenOrThrow` (auth/token/services/login-token.service.ts:92-110) makes each
 * login token single use with an atomic set-if-absent on its jti. A Twenty login token is minted from a fresh sign-in, not
 * from a live session, so Twenty has no "source session" to bound; this adds that bound at the same atomic point.
 */

const SOURCE_SESSION_LIVE_CHECK = `  IF NOT EXISTS (SELECT 1 FROM core.user_session s
                  WHERE s.id = h.source_session_id AND s.user_id = h.user_id AND s.revoked_at IS NULL
                    AND s.absolute_expires_at > pg_catalog.now()
                    AND (s.idle_expires_at IS NULL OR s.idle_expires_at > pg_catalog.now())) THEN
    RETURN;
  END IF;
`;

/** The new block, right after the live-source-session check and before the RETURN QUERY. */
export const LOGIN_HANDOFF_END_SOURCE_SESSION_BLOCK = `
  -- One exchange per source session: end it here, in the transaction that burns the token (refresh tokens first, then
  -- the session row, the one order every revocation path uses). A concurrent exchange of another hand-over minted from the
  -- same session waits on these rows, then re-reads them revoked, updates nothing and is refused.
  UPDATE core.refresh_token t SET revoked_at = pg_catalog.now()
   WHERE t.family_id = h.source_session_id AND t.revoked_at IS NULL;
  UPDATE core.user_session s
     SET revoked_at = pg_catalog.now(), revoked_reason = 'login_handoff', security_version = s.security_version + 1
   WHERE s.id = h.source_session_id AND s.user_id = h.user_id AND s.revoked_at IS NULL
     AND s.absolute_expires_at > pg_catalog.now()
     AND (s.idle_expires_at IS NULL OR s.idle_expires_at > pg_catalog.now());
  IF NOT FOUND THEN RETURN; END IF;
`;

/**
 * `core.login_handoff_consume`; with `endsSourceSession = false` it is exactly the 1786719910000 definition (spec-pinned),
 * with `true` that definition plus LOGIN_HANDOFF_END_SOURCE_SESSION_BLOCK.
 */
export const loginHandoffConsumeFunctionSql = (endsSourceSession: boolean): string => `CREATE OR REPLACE FUNCTION core.login_handoff_consume(p_token_hash text, p_host_label text)
RETURNS TABLE (organisation_id uuid, user_id uuid, workspace_id uuid, application_target text, auth_provider text,
               mfa_verified_at timestamptz, source_session_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
#variable_conflict use_column
DECLARE
  h       core.login_handoff%ROWTYPE;
  v_label text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_host_label, '')));
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;

  -- Burn first: any live token presented is single-use from here on, whatever the outcome below.
  UPDATE core.login_handoff x SET consumed_at = pg_catalog.clock_timestamp()
   WHERE x.token_hash = p_token_hash AND x.consumed_at IS NULL AND x.expires_at > pg_catalog.clock_timestamp()
  RETURNING x.* INTO h;
  IF NOT FOUND THEN RETURN; END IF;

  IF v_label <> h.audience_label THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM core.manager_workspace w
                  WHERE w.id = h.workspace_id AND w.organisation_id = h.organisation_id AND w.status = 'active'
                    AND w.schema_status = 'READY' AND pg_catalog.lower(w.subdomain::text) = h.audience_label) THEN
    RETURN;
  END IF;
  IF NOT coalesce(core.workspace_schema_routable(h.workspace_id), false)
     OR coalesce(core.organisation_is_suspended(h.organisation_id), true) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core."user" u
                  WHERE u.id = h.user_id AND u.organisation_id = h.organisation_id AND u.status = 'active'
                    AND u.deleted_at IS NULL AND u.security_version = h.security_version) THEN
    RETURN;
  END IF;
${SOURCE_SESSION_LIVE_CHECK}${endsSourceSession ? LOGIN_HANDOFF_END_SOURCE_SESSION_BLOCK : ''}
  RETURN QUERY SELECT h.organisation_id, h.user_id, h.workspace_id, h.application_target, h.auth_provider,
                      h.mfa_verified_at, h.source_session_id;
END;
$f$;
`;

export const LOGIN_HANDOFF_SINGLE_EXCHANGE_UP_SQL = loginHandoffConsumeFunctionSql(true);
export const LOGIN_HANDOFF_SINGLE_EXCHANGE_DOWN_SQL = loginHandoffConsumeFunctionSql(false);

const CONSUME = `'core.login_handoff_consume(text, text)'::regprocedure`;

/** Post-condition, read from the catalogue only (no RLS applies): one row. */
export const LOGIN_HANDOFF_SINGLE_EXCHANGE_STATE_SQL = `
SELECT
  (SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p WHERE p.oid = ${CONSUME}) AS consume_owner,
  (SELECT p.prosecdef FROM pg_catalog.pg_proc p WHERE p.oid = ${CONSUME}) AS consume_definer,
  (SELECT p.provolatile::text FROM pg_catalog.pg_proc p WHERE p.oid = ${CONSUME}) AS consume_volatility,
  (SELECT pg_catalog.array_to_string(p.proconfig, ';') FROM pg_catalog.pg_proc p WHERE p.oid = ${CONSUME}) AS consume_config,
  (SELECT p.proacl::text FROM pg_catalog.pg_proc p WHERE p.oid = ${CONSUME}) AS consume_acl,
  pg_catalog.has_function_privilege('crewflow_app', ${CONSUME}, 'EXECUTE') AS app_execute,
  (SELECT p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')
     FROM pg_catalog.pg_proc p WHERE p.oid = ${CONSUME}) AS public_execute,
  (SELECT pg_catalog.strpos(p.prosrc, 'revoked_reason = ''login_handoff''') > 0 FROM pg_catalog.pg_proc p WHERE p.oid = ${CONSUME}) AS ends_source_session,
  (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'core.login_handoff'::regclass) AS login_handoff_forced,
  (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'core.user_session'::regclass) AS user_session_forced,
  (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'core.refresh_token'::regclass) AS refresh_token_forced
`;

export interface LoginHandoffSingleExchangeState {
  consume_owner: string | null;
  consume_definer: boolean | null;
  consume_volatility: string | null;
  consume_config: string | null;
  consume_acl: string | null;
  app_execute: boolean;
  public_execute: boolean | null;
  ends_source_session: boolean | null;
  login_handoff_forced: boolean | null;
  user_session_forced: boolean | null;
  refresh_token_forced: boolean | null;
}

/**
 * Problems with the state after up() (`endsSourceSession` true) or down() (false), compared with `before` (the same query
 * run first, in the same transaction): owner, SECURITY DEFINER, volatility, search_path and the whole ACL must be
 * identical, i.e. the grant / owner / definer diff must be empty. Empty when right.
 */
export function loginHandoffSingleExchangeProblems(before: LoginHandoffSingleExchangeState, state: LoginHandoffSingleExchangeState, endsSourceSession: boolean): string[] {
  const problems: string[] = [];
  for (const key of ['consume_owner', 'consume_definer', 'consume_volatility', 'consume_config', 'consume_acl'] as const) {
    if (state[key] !== before[key]) problems.push(`login_handoff_consume ${key} changed: ${String(before[key])} -> ${String(state[key])}`);
  }
  if (state.consume_owner !== 'rab_secure_owner') problems.push(`login_handoff_consume owner is ${state.consume_owner ?? 'missing'}, expected rab_secure_owner`);
  if (state.consume_definer !== true) problems.push('login_handoff_consume is not SECURITY DEFINER');
  if (state.consume_volatility !== 'v') problems.push(`login_handoff_consume volatility changed: ${state.consume_volatility ?? 'missing'}`);
  if (state.consume_config !== 'search_path=pg_catalog, pg_temp') problems.push(`login_handoff_consume search_path changed: ${state.consume_config ?? 'none'}`);
  if (state.app_execute !== true) problems.push('crewflow_app lost EXECUTE on login_handoff_consume');
  if (state.public_execute !== false) problems.push('PUBLIC holds EXECUTE on login_handoff_consume');
  if (state.ends_source_session !== endsSourceSession) {
    problems.push(endsSourceSession ? 'login_handoff_consume does not end the source session' : 'login_handoff_consume still ends the source session');
  }
  if (state.login_handoff_forced !== true) problems.push('core.login_handoff is no longer ENABLE + FORCE ROW LEVEL SECURITY');
  if (state.user_session_forced !== true) problems.push('core.user_session is no longer ENABLE + FORCE ROW LEVEL SECURITY');
  if (state.refresh_token_forced !== true) problems.push('core.refresh_token is no longer ENABLE + FORCE ROW LEVEL SECURITY');
  return problems;
}
