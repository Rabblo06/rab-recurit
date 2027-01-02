import { createHash } from 'node:crypto';

import { LOGIN_HANDOFF_UP_SQL } from './login-handoff-sql';
import {
  LOGIN_HANDOFF_END_SOURCE_SESSION_BLOCK,
  LOGIN_HANDOFF_SINGLE_EXCHANGE_DOWN_SQL,
  LOGIN_HANDOFF_SINGLE_EXCHANGE_STATE_SQL,
  LOGIN_HANDOFF_SINGLE_EXCHANGE_UP_SQL,
  LoginHandoffSingleExchangeState,
  loginHandoffConsumeFunctionSql,
  loginHandoffSingleExchangeProblems,
} from './login-handoff-single-exchange-sql';
import { SEMANTIC_GOLDEN_PG16 } from '../../posture-drift/semantic-golden.pg16';
import { SEMANTIC_GOLDEN_PG17 } from '../../posture-drift/semantic-golden.pg17';
import { SEMANTIC_GOLDEN_PG18 } from '../../posture-drift/semantic-golden.pg18';

/** The frozen 1786719910000 definition of core.login_handoff_consume, as it was created. */
const frozenConsume = (): string => {
  const start = LOGIN_HANDOFF_UP_SQL.indexOf('CREATE FUNCTION core.login_handoff_consume(');
  const end = LOGIN_HANDOFF_UP_SQL.indexOf('$f$;\n', start) + '$f$;\n'.length;
  expect(start).toBeGreaterThan(0);
  return LOGIN_HANDOFF_UP_SQL.slice(start, end);
};

/** What the semantic posture golden hashes for a plpgsql function: md5(prosrc || '|' || ''), prosrc = the text between the $f$ quotes. */
const bodyMd5 = (createSql: string): string => {
  const from = createSql.indexOf('AS $f$') + 'AS $f$'.length;
  return createHash('md5').update(`${createSql.slice(from, createSql.indexOf('$f$;', from))}|`).digest('hex');
};

describe('item 16: one hand-over exchange per source session (core.login_handoff_consume ends the source session)', () => {
  it('without the new block, the function is character for character the frozen 1786719910000 one', () => {
    expect(loginHandoffConsumeFunctionSql(false)).toBe(frozenConsume().replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION'));
    expect(LOGIN_HANDOFF_SINGLE_EXCHANGE_DOWN_SQL).toBe(loginHandoffConsumeFunctionSql(false));
  });

  it('up differs from it by the inserted block only, right after the live-source-session check', () => {
    const before = LOGIN_HANDOFF_SINGLE_EXCHANGE_DOWN_SQL;
    const anchor = '    RETURN;\n  END IF;\n\n  RETURN QUERY SELECT';
    expect(before.split(anchor)).toHaveLength(2);
    const at = before.indexOf(anchor) + '    RETURN;\n  END IF;\n'.length;
    expect(LOGIN_HANDOFF_SINGLE_EXCHANGE_UP_SQL).toBe(before.slice(0, at) + LOGIN_HANDOFF_END_SOURCE_SESSION_BLOCK + before.slice(at));
    // The block just above it is the live-source-session check.
    expect(before.slice(0, at)).toMatch(/FROM core\.user_session s\n\s+WHERE s\.id = h\.source_session_id[^;]*\) THEN\n    RETURN;\n  END IF;\n$/);
  });

  it('the block ends refresh tokens first, then the session row, conditionally, and refuses when that updates nothing', () => {
    const lines = LOGIN_HANDOFF_END_SOURCE_SESSION_BLOCK.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
    expect(lines).toEqual([
      '  UPDATE core.refresh_token t SET revoked_at = pg_catalog.now()',
      '   WHERE t.family_id = h.source_session_id AND t.revoked_at IS NULL;',
      '  UPDATE core.user_session s',
      "     SET revoked_at = pg_catalog.now(), revoked_reason = 'login_handoff', security_version = s.security_version + 1",
      '   WHERE s.id = h.source_session_id AND s.user_id = h.user_id AND s.revoked_at IS NULL',
      '     AND s.absolute_expires_at > pg_catalog.now()',
      '     AND (s.idle_expires_at IS NULL OR s.idle_expires_at > pg_catalog.now());',
      '  IF NOT FOUND THEN RETURN; END IF;',
    ]);
  });

  it('up and down are one CREATE OR REPLACE each: same signature, SECURITY DEFINER, search_path; no RLS, policy, grant, owner or data statement', () => {
    for (const sql of [LOGIN_HANDOFF_SINGLE_EXCHANGE_UP_SQL, LOGIN_HANDOFF_SINGLE_EXCHANGE_DOWN_SQL]) {
      expect(sql.startsWith(`CREATE OR REPLACE FUNCTION core.login_handoff_consume(p_token_hash text, p_host_label text)
RETURNS TABLE (organisation_id uuid, user_id uuid, workspace_id uuid, application_target text, auth_provider text,
               mfa_verified_at timestamptz, source_session_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
`)).toBe(true);
      expect(sql.match(/CREATE (OR REPLACE )?FUNCTION/g)).toHaveLength(1);
      expect(sql).not.toMatch(/\b(ROW LEVEL SECURITY|POLICY|GRANT|REVOKE|OWNER TO|DELETE|TRUNCATE|DROP|INSERT|PUBLIC|BYPASSRLS|SET ROLE|FOR UPDATE|FOR SHARE)\b/i);
    }
  });

  it('the semantic posture goldens (16, 17, 18) carry the new body hash for the unchanged signature, owner, definer and config', () => {
    const line = `function|login_handoff_consume(p_token_hash text, p_host_label text)|owner=rab_secure_owner|definer=true|lang=plpgsql|vol=v|strict=false|leakproof=false|config=search_path=pg_catalog, pg_temp|body=${bodyMd5(LOGIN_HANDOFF_SINGLE_EXCHANGE_UP_SQL)}`;
    for (const golden of [SEMANTIC_GOLDEN_PG16, SEMANTIC_GOLDEN_PG17, SEMANTIC_GOLDEN_PG18]) {
      expect(golden.filter((l) => l.startsWith('function|login_handoff_consume('))).toEqual([line]);
    }
    // The old body's hash (what the goldens carried before this migration) is computed the same way.
    expect(bodyMd5(LOGIN_HANDOFF_SINGLE_EXCHANGE_DOWN_SQL)).toBe('26f9aa7d5b8455e0833392ca1f1abd94');
  });

  it('the state query reads the catalogue only', () => {
    expect(LOGIN_HANDOFF_SINGLE_EXCHANGE_STATE_SQL).not.toMatch(/\bcore\.(login_handoff|user_session|refresh_token)\b(?!'::regclass)/);
  });

  describe('post-condition: the owner / definer / grant diff must be empty', () => {
    const good: LoginHandoffSingleExchangeState = {
      consume_owner: 'rab_secure_owner',
      consume_definer: true,
      consume_volatility: 'v',
      consume_config: 'search_path=pg_catalog, pg_temp',
      consume_acl: '{rab_secure_owner=X/rab_secure_owner,crewflow_app=X/rab_secure_owner}',
      app_execute: true,
      public_execute: false,
      ends_source_session: true,
      login_handoff_forced: true,
      user_session_forced: true,
      refresh_token_forced: true,
    };

    it('accepts the expected state after up and after down', () => {
      expect(loginHandoffSingleExchangeProblems({ ...good, ends_source_session: false }, good, true)).toEqual([]);
      expect(loginHandoffSingleExchangeProblems(good, { ...good, ends_source_session: false }, false)).toEqual([]);
    });

    it.each<[string, Partial<LoginHandoffSingleExchangeState>, RegExp]>([
      ['body not replaced', { ends_source_session: false }, /does not end the source session/],
      ['owner changed', { consume_owner: 'crewflow' }, /consume_owner changed/],
      ['not a definer', { consume_definer: false }, /SECURITY DEFINER/],
      ['volatility changed', { consume_volatility: 's' }, /volatility/],
      ['search_path changed', { consume_config: 'search_path=public' }, /search_path/],
      ['a grant added', { consume_acl: '{rab_secure_owner=X/rab_secure_owner,crewflow_app=X/rab_secure_owner,crewflow=X/rab_secure_owner}' }, /consume_acl changed/],
      ['ACL reset to the default (PUBLIC EXECUTE)', { consume_acl: null, public_execute: true }, /PUBLIC/],
      ['runtime lost EXECUTE', { app_execute: false }, /crewflow_app/],
      ['FORCE removed from login_handoff', { login_handoff_forced: false }, /login_handoff is no longer/],
      ['FORCE removed from user_session', { user_session_forced: false }, /user_session is no longer/],
      ['FORCE removed from refresh_token', { refresh_token_forced: false }, /refresh_token is no longer/],
    ])('refuses: %s', (_name, patch, message) => {
      expect(loginHandoffSingleExchangeProblems({ ...good, ends_source_session: false }, { ...good, ...patch }, true).join('; ')).toMatch(message);
    });
  });
});
