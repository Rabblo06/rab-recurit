import { LOGIN_HANDOFF_MAX_LIVE_PER_USER, LOGIN_HANDOFF_MAX_TTL_SECONDS, LOGIN_HANDOFF_UP_SQL } from './login-handoff-sql';
import {
  LOGIN_HANDOFF_FIFTEEN_MINUTES_DOWN_SQL,
  LOGIN_HANDOFF_FIFTEEN_MINUTES_UP_SQL,
  LOGIN_HANDOFF_ROWS_OVER_ORIGINAL_CEILING_SQL,
  LoginHandoffFifteenMinutesState,
  loginHandoffCreateFunctionSql,
  loginHandoffLifetimeProblems,
} from './login-handoff-fifteen-minutes-sql';

/** The frozen 1786719910000 definition of core.login_handoff_create, as it was created. */
const frozenCreate = (): string => {
  const start = LOGIN_HANDOFF_UP_SQL.indexOf('CREATE FUNCTION core.login_handoff_create(');
  const end = LOGIN_HANDOFF_UP_SQL.indexOf('$f$;\n', start) + '$f$;\n'.length;
  expect(start).toBeGreaterThan(0);
  return LOGIN_HANDOFF_UP_SQL.slice(start, end);
};

describe('TW-9 (owner H65): the login handoff lives 15 minutes, one use', () => {
  it('with the original ceiling, the create function is character for character the frozen 1786719910000 one', () => {
    expect(LOGIN_HANDOFF_MAX_TTL_SECONDS).toBe(60);
    expect(LOGIN_HANDOFF_MAX_LIVE_PER_USER).toBe(5);
    expect(loginHandoffCreateFunctionSql(60)).toBe(frozenCreate().replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION'));
  });

  it('the 15-minute version differs from it in the clamp only', () => {
    const before = loginHandoffCreateFunctionSql(60).split('\n');
    const after = loginHandoffCreateFunctionSql(900).split('\n');
    expect(after).toHaveLength(before.length);
    const changed = after.map((line, i) => [before[i], line]).filter(([a, b]) => a !== b);
    expect(changed).toEqual([
      [
        '  v_ttl   integer := LEAST(GREATEST(coalesce(p_ttl_seconds, 30), 1), 60);',
        '  v_ttl   integer := LEAST(GREATEST(coalesce(p_ttl_seconds, 30), 1), 900);',
      ],
    ]);
  });

  it('up: the table ceiling becomes 900 s, then the function; no RLS, policy, grant, owner or data statement', () => {
    expect(LOGIN_HANDOFF_FIFTEEN_MINUTES_UP_SQL.startsWith(`
ALTER TABLE core.login_handoff DROP CONSTRAINT login_handoff_lifetime_check;
ALTER TABLE core.login_handoff ADD CONSTRAINT login_handoff_lifetime_check
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '900 seconds');
CREATE OR REPLACE FUNCTION core.login_handoff_create(`)).toBe(true);
    for (const sql of [LOGIN_HANDOFF_FIFTEEN_MINUTES_UP_SQL, LOGIN_HANDOFF_FIFTEEN_MINUTES_DOWN_SQL]) {
      expect(sql).not.toMatch(/\b(ROW LEVEL SECURITY|POLICY|GRANT|REVOKE|OWNER TO|DELETE FROM|TRUNCATE|DROP TABLE|DROP FUNCTION|PUBLIC)\b/i);
    }
  });

  it('down restores the 60 s ceiling and the frozen function', () => {
    expect(LOGIN_HANDOFF_FIFTEEN_MINUTES_DOWN_SQL).toContain("interval '60 seconds'");
    expect(LOGIN_HANDOFF_FIFTEEN_MINUTES_DOWN_SQL).toContain(loginHandoffCreateFunctionSql(60));
    expect(LOGIN_HANDOFF_ROWS_OVER_ORIGINAL_CEILING_SQL).toBe(
      "SELECT count(*)::int AS n FROM core.login_handoff WHERE expires_at > created_at + interval '60 seconds'",
    );
  });

  describe('post-condition', () => {
    const good: LoginHandoffFifteenMinutesState = {
      lifetime_check: "CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:15:00'::interval))))",
      create_owner: 'rab_secure_owner',
      create_definer: true,
      create_config: 'search_path=pg_catalog, pg_temp',
      app_execute: true,
      public_execute: false,
      rls_forced: true,
    };

    it('accepts the expected state', () => {
      expect(loginHandoffLifetimeProblems(good, '00:15:00')).toEqual([]);
    });

    it.each<[string, Partial<LoginHandoffFifteenMinutesState>, RegExp]>([
      ['old ceiling', { lifetime_check: "CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:01:00'::interval))))" }, /00:15:00/],
      ['constraint missing', { lifetime_check: null }, /missing/],
      ['owner changed', { create_owner: 'crewflow' }, /owner/],
      ['not a definer', { create_definer: false }, /SECURITY DEFINER/],
      ['search_path changed', { create_config: 'search_path=public' }, /search_path/],
      ['runtime lost EXECUTE', { app_execute: false }, /crewflow_app/],
      ['PUBLIC holds EXECUTE', { public_execute: true }, /PUBLIC/],
      ['FORCE removed', { rls_forced: false }, /FORCE/],
    ])('refuses: %s', (_name, patch, message) => {
      expect(loginHandoffLifetimeProblems({ ...good, ...patch }, '00:15:00').join('; ')).toMatch(message);
    });
  });
});
