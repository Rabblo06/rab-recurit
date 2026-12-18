import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SEMANTIC_GOLDEN_PG16 } from '../../posture-drift/semantic-golden.pg16';
import { SEMANTIC_GOLDEN_PG17 } from '../../posture-drift/semantic-golden.pg17';
import { SEMANTIC_GOLDEN_PG18 } from '../../posture-drift/semantic-golden.pg18';
import {
  ADVANCE_FUNCTION_SQL,
  AUDIT_SHIP_CALLABLE_SIGNATURES,
  AUDIT_SHIP_CURSOR_DOWN_SQL,
  AUDIT_SHIP_CURSOR_EXPECTED_STATE,
  AUDIT_SHIP_CURSOR_SEED_SQL,
  AUDIT_SHIP_CURSOR_TABLE_SQL,
  AUDIT_SHIP_CURSOR_UP_SQL,
  auditShipCursorProblems,
  expectedAuditShipPrivilegeLines,
  GUARD_FUNCTION_SQL,
  LOCK_FUNCTION_SQL,
  LOGIN_FAILURES_FUNCTION_SQL,
} from './audit-ship-cursor-sql';
import { R4_CREWFLOW_TABLES_REACHED_BY_SECURE_DEFINERS } from './secure-owner-invariants';

/**
 * AuditShipCursor1786724400000 without a database: the Phase 0b body rules, the reviewed grants, and that the posture
 * goldens hold exactly the lines these statements produce (the same md5 formulas as semantic-posture.ts — prosrc + '|' for
 * a body, the whitespace-normalised expression for a policy, tgtype|attrs|when|deferrable|initdeferred|args|old|new for a
 * trigger). A changed body without a regenerated golden, or a golden edited by hand, fails here before CI's database run.
 */
const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const body = (sql: string) => sql.slice(sql.indexOf('$fn$') + 4, sql.lastIndexOf('$fn$'));
const BODIES = { GUARD_FUNCTION_SQL, LOCK_FUNCTION_SQL, ADVANCE_FUNCTION_SQL, LOGIN_FAILURES_FUNCTION_SQL };

describe('AuditShipCursor1786724400000 SQL (static)', () => {
  it.each(Object.entries(BODIES))('%s follows the Phase 0b body rules', (_name, sql) => {
    expect(sql).toContain('SET search_path = pg_catalog, pg_temp');
    const text = body(sql);
    // R4: no crewflow-owned core table named in a rab_secure_owner body (word scan, comments and literals count).
    for (const table of R4_CREWFLOW_TABLES_REACHED_BY_SECURE_DEFINERS) expect(text).not.toMatch(new RegExp(`\\b${table}\\b`));
    // No dynamic SQL; every core object schema-qualified.
    expect(text).not.toMatch(/\bEXECUTE\b/);
    for (const m of text.matchAll(/\b(?:(?<!DISTINCT )FROM|JOIN|INTO|(?<!FOR )UPDATE)\s+(?<obj>[a-z_."]+)/gi)) expect(m.groups?.obj).toMatch(/^(core|pg_catalog)\./);
  });

  it('the definers are SECURITY DEFINER, the guard is SECURITY INVOKER', () => {
    for (const sql of [LOCK_FUNCTION_SQL, ADVANCE_FUNCTION_SQL, LOGIN_FAILURES_FUNCTION_SQL]) expect(sql).toMatch(/SECURITY DEFINER/);
    expect(GUARD_FUNCTION_SQL).toMatch(/SECURITY INVOKER/);
  });

  it('advance moves forward only and never past the horizon; it never inserts or deletes', () => {
    const text = body(ADVANCE_FUNCTION_SQL);
    expect(text).toContain('(p_through_at, p_through_id) > (c.shipped_through_at, c.shipped_through_id)');
    expect(text).toContain('p_through_at <= pg_catalog.now() - pg_catalog.make_interval(secs => c.lag_seconds)');
    expect(text).not.toMatch(/\b(INSERT|DELETE|TRUNCATE)\b/);
  });

  it('login_failures returns only pre-authentication failures after the cursor, clamped to 1..500', () => {
    const text = body(LOGIN_FAILURES_FUNCTION_SQL);
    expect(text).toContain('h.organisation_id IS NULL AND h.success = false');
    expect(text).toContain("c.stream = 'login_failed'");
    expect(text).toContain('pg_catalog.int4larger(pg_catalog.int4smaller(COALESCE(p_limit, 100), 500), 1)');
    // Never the IP, the user agent or a user id.
    expect(text).not.toMatch(/h\.(ip|user_agent|user_id)\b/);
  });

  it('the guard lets only the definer UPDATE and a superuser through; everything else is 42501', () => {
    const text = body(GUARD_FUNCTION_SQL);
    expect(text).toContain("IF TG_OP = 'UPDATE' AND CURRENT_USER = 'rab_secure_owner'::name THEN");
    // Even the owner role (SET ROLE rab_secure_owner, the residual) may only move a cursor forward, never re-key it or change its lag.
    expect(text).toContain('NEW.sink IS DISTINCT FROM OLD.sink OR NEW.stream IS DISTINCT FROM OLD.stream');
    expect(text).toContain('NEW.lag_seconds IS DISTINCT FROM OLD.lag_seconds');
    expect(text).toContain('(NEW.shipped_through_at, NEW.shipped_through_id) < (OLD.shipped_through_at, OLD.shipped_through_id)');
    expect(text).toContain("ERRCODE = '42501'");
  });

  it('creates the table with FORCE RLS, the owner-only policy and the runtime deny in the same migration; no table grant', () => {
    expect(AUDIT_SHIP_CURSOR_TABLE_SQL).not.toMatch(/organisation_id/);
    const up = AUDIT_SHIP_CURSOR_UP_SQL.join('\n');
    expect(up).toContain('ALTER TABLE core.audit_ship_cursor ENABLE ROW LEVEL SECURITY');
    expect(up).toContain('ALTER TABLE core.audit_ship_cursor FORCE ROW LEVEL SECURITY');
    expect(up).toContain('AS RESTRICTIVE FOR ALL TO crewflow, crewflow_app, crewflow_worker USING (false) WITH CHECK (false)');
    expect(up).not.toMatch(/GRANT [A-Z, ]+ ON TABLE/);
    // The seed runs before RLS and the guard exist (as the creator), and is the only INSERT.
    expect(AUDIT_SHIP_CURSOR_UP_SQL.indexOf(AUDIT_SHIP_CURSOR_SEED_SQL)).toBe(1);
    expect(up.match(/INSERT INTO/g)).toHaveLength(1);
    for (const f of AUDIT_SHIP_CALLABLE_SIGNATURES) expect(up).toContain(`GRANT EXECUTE ON FUNCTION ${f} TO crewflow_app`);
    expect(up.match(/GRANT /g)).toHaveLength(3);
    // audit_log is never altered, updated or granted on.
    expect(up).not.toMatch(/\baudit_log\b/);
    expect(AUDIT_SHIP_CURSOR_DOWN_SQL.join('\n')).not.toMatch(/\baudit_log\b/);
  });

  it('expected privileges: no table privilege for any runtime role; EXECUTE on the three definers via crewflow_app only', () => {
    const lines = expectedAuditShipPrivilegeLines();
    expect(lines.filter((l) => l.includes('|table|')).every((l) => l.endsWith('|false'))).toBe(true);
    expect(lines.filter((l) => l.startsWith('crewflow|')).every((l) => l.endsWith('|false'))).toBe(true);
    expect(lines.filter((l) => l.endsWith('|true')).sort()).toEqual(
      ['crewflow_app', 'crewflow_worker'].flatMap((r) => AUDIT_SHIP_CALLABLE_SIGNATURES.map((f) => `${r}|${f}|true`)).sort(),
    );
  });

  it('auditShipCursorProblems: empty for the reviewed state, names every drift', async () => {
    const reviewed = async (sql: string) => {
      if (sql.includes('to_regclass')) return [{ present: true }];
      if (sql.includes('has_table_privilege')) return expectedAuditShipPrivilegeLines().map((line) => ({ line }));
      return [{ ...AUDIT_SHIP_CURSOR_EXPECTED_STATE }];
    };
    await expect(auditShipCursorProblems(reviewed)).resolves.toEqual([]);
    const drifted = async (sql: string) => {
      if (sql.includes('to_regclass')) return [{ present: true }];
      if (sql.includes('has_table_privilege')) return [...expectedAuditShipPrivilegeLines().filter((l) => l !== 'crewflow_app|table|UPDATE|false'), 'crewflow_app|table|UPDATE|true'].map((line) => ({ line }));
      return [{ ...AUDIT_SHIP_CURSOR_EXPECTED_STATE, table: 'rab_secure_owner:true:false', triggers: '' }];
    };
    const problems = await auditShipCursorProblems(drifted);
    expect(problems.join('\n')).toMatch(/table: expected/);
    expect(problems.join('\n')).toMatch(/triggers: expected/);
    expect(problems.join('\n')).toMatch(/unexpected \[crewflow_app\|table\|UPDATE\|true\]/);
    await expect(auditShipCursorProblems(async () => [{ present: false }])).resolves.toEqual([expect.stringMatching(/does not exist/)]);
  });

  describe('posture goldens hold exactly what these statements produce', () => {
    const OWNER = md5("(CURRENT_USER = 'rab_secure_owner'::name)");
    const FALSE = md5('false');
    const semantic = [
      `function|audit_ship_cursor_advance(p_sink text, p_stream text, p_through_at timestamp with time zone, p_through_id uuid)|owner=rab_secure_owner|definer=true|lang=plpgsql|vol=v|strict=false|leakproof=false|config=search_path=pg_catalog, pg_temp|body=${md5(body(ADVANCE_FUNCTION_SQL) + '|')}`,
      `function|audit_ship_cursor_guard()|owner=rab_secure_owner|definer=false|lang=plpgsql|vol=v|strict=false|leakproof=false|config=search_path=pg_catalog, pg_temp|body=${md5(body(GUARD_FUNCTION_SQL) + '|')}`,
      `function|audit_ship_cursor_lock(p_sink text, p_stream text)|owner=rab_secure_owner|definer=true|lang=sql|vol=v|strict=false|leakproof=false|config=search_path=pg_catalog, pg_temp|body=${md5(body(LOCK_FUNCTION_SQL) + '|')}`,
      `function|audit_ship_login_failures(p_sink text, p_limit integer)|owner=rab_secure_owner|definer=true|lang=sql|vol=s|strict=false|leakproof=false|config=search_path=pg_catalog, pg_temp|body=${md5(body(LOGIN_FAILURES_FUNCTION_SQL) + '|')}`,
      'owner|r|audit_ship_cursor|rab_secure_owner',
      `policy|audit_ship_cursor|audit_ship_cursor_definer|PERMISSIVE|rab_secure_owner|*|using=${OWNER}|check=${OWNER}`,
      `policy|audit_ship_cursor|audit_ship_cursor_runtime_deny|RESTRICTIVE|crewflow,crewflow_app,crewflow_worker|*|using=${FALSE}|check=${FALSE}`,
      'rls|audit_ship_cursor|enable=true|force=true',
      `trigger|audit_ship_cursor|audit_ship_cursor_guard_row|enabled=O|core.audit_ship_cursor_guard()|def=${md5('31|-|-|false|false||-|-')}`,
      `trigger|audit_ship_cursor|audit_ship_cursor_guard_truncate|enabled=O|core.audit_ship_cursor_guard()|def=${md5('34|-|-|false|false||-|-')}`,
    ];
    it.each([
      ['16', SEMANTIC_GOLDEN_PG16],
      ['17', SEMANTIC_GOLDEN_PG17],
      ['18', SEMANTIC_GOLDEN_PG18],
    ])('semantic golden PG%s', (_major, golden) => {
      expect(golden.filter((l) => l.includes('audit_ship_')).sort()).toEqual([...semantic].sort());
    });

    it('security posture golden', () => {
      const golden = readFileSync(join(__dirname, 'security-posture.golden.txt'), 'utf8').split('\n').filter((l) => l.includes('audit_ship_'));
      const fns: Array<[string, boolean, boolean]> = [
        ['audit_ship_cursor_advance(text,text,timestamp with time zone,uuid)', true, true],
        ['audit_ship_cursor_guard()', false, false],
        ['audit_ship_cursor_lock(text,text)', true, true],
        ['audit_ship_login_failures(text,integer)', true, true],
      ];
      const expected = [
        ...fns.flatMap(([fn, definer, callable]) => [
          `execute|${fn}|crewflow_app|${callable}`,
          `execute|${fn}|crewflow|false`,
          ...(definer ? [`execute|${fn}|PUBLIC|false`, `owner|function|${fn}|rab_secure_owner|definer=true|search_path=pg_catalog, pg_temp`] : [`owner|function|${fn}|rab_secure_owner|definer=false`]),
        ]),
        'owner|table|audit_ship_cursor|rab_secure_owner',
        'rls|audit_ship_cursor|enable=true|force=true',
        'table|audit_ship_cursor|crewflow_app|',
        'table|audit_ship_cursor|crewflow|',
      ];
      expect([...golden].sort()).toEqual(expected.sort());
    });

    it('the restricted-migrator drift check lists exactly the two new policies', () => {
      // The script runs its checks on import, so its source is read instead.
      const source = readFileSync(join(__dirname, '../scripts/migration-security-check.ts'), 'utf8');
      const entry = source.slice(source.indexOf("'1786724400000-AuditShipCursor': ["));
      const lines = [...entry.slice(0, entry.indexOf('],')).matchAll(/^\s+["'](\+ policy\|.*)["'],$/gm)].map((m) => m[1]);
      expect(lines).toEqual([
        "+ policy|audit_ship_cursor|audit_ship_cursor_definer|*|permissive=true|roles=rab_secure_owner|using=(CURRENT_USER = 'rab_secure_owner'::name)|check=(CURRENT_USER = 'rab_secure_owner'::name)",
        '+ policy|audit_ship_cursor|audit_ship_cursor_runtime_deny|*|permissive=false|roles=crewflow,crewflow_app,crewflow_worker|using=false|check=false',
      ]);
    });
  });
});
