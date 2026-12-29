import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { migrationSourceViolations } from '../../../database/typeorm/core/migration-source-rules';
import { LogicFunctionAdminSwitch1786724650000 } from '../../../database/typeorm/core/migrations/1786724650000-LogicFunctionAdminSwitch';

/**
 * Static checks of LogicFunctionAdminSwitch1786724650000 (owner decision H80; SQL in plan-docs/other-SQL-DRAFT.md §A).
 * It adds one default-off column under the table's EXISTING policies; it must not touch RLS, FORCE, policies or PUBLIC.
 * Behaviour on real PostgreSQL: apps-admin-switch.integration.spec.ts and the migration's own post-condition.
 */
const SOURCE = readFileSync(join(__dirname, '../../../database/typeorm/core/migrations/1786724650000-LogicFunctionAdminSwitch.ts'), 'utf8');
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

describe('LogicFunctionAdminSwitch1786724650000 (static)', () => {
  it('passes the post-Phase-0b migration source rules', () => {
    expect(migrationSourceViolations(SOURCE)).toEqual([]);
  });

  it('adds the switch NOT NULL DEFAULT false (fail closed: every existing organisation starts OFF)', () => {
    expect(CODE).toContain('ADD COLUMN logic_functions_enabled boolean NOT NULL DEFAULT false');
  });

  it('grants only the new column to crewflow_app; nothing to PUBLIC, no table-wide or DELETE / TRUNCATE grant', () => {
    expect(CODE).toContain('GRANT SELECT (logic_functions_enabled), INSERT (logic_functions_enabled), UPDATE (logic_functions_enabled) ON ${TABLE} TO crewflow_app;');
    expect(CODE).not.toMatch(/\bTO\s+PUBLIC\b/i);
    expect(CODE.match(/\bGRANT\b/g)).toHaveLength(1);
    expect(CODE).not.toMatch(/GRANT[^;`]*\b(DELETE|TRUNCATE)\b/);
  });

  it('never touches RLS, FORCE, policies, ownership or roles', () => {
    expect(CODE).not.toMatch(/ROW LEVEL SECURITY/i);
    expect(CODE).not.toMatch(/\b(CREATE|DROP|ALTER)\s+POLICY\b/i);
    expect(CODE).not.toMatch(/\bOWNER\s+TO\b/i);
    expect(CODE).not.toMatch(/\bBYPASSRLS\b|\bSECURITY DEFINER\b|DISABLE TRIGGER/i);
  });

  it('re-creates the grant-parity UPDATE guard with the reviewed allow-list (+ the new column), after checking the old one', () => {
    expect(CODE).toContain("const PREVIOUS_ALLOW_LIST = ['enabled', 'updated_by', 'reason', 'updated_at', 'agents_enabled'] as const;");
    expect(CODE).toContain("const NEW_ALLOW_LIST = [...PREVIOUS_ALLOW_LIST, 'logic_functions_enabled'] as const;");
    expect(CODE).toMatch(/EXECUTE FUNCTION core\.owner_login_grant_parity_guard\(/);
    // The pre-check runs before the DROP; down() restores the previous allow-list.
    expect(CODE.indexOf('guardArguments(runner)')).toBeLessThan(CODE.indexOf('DROP TRIGGER ${TRIGGER} ON ${TABLE};'));
    expect(CODE).toMatch(/async down[\s\S]*guardSql\(PREVIOUS_ALLOW_LIST\)/);
  });
});

/**
 * The exact statement list up() and down() run, captured with a fake QueryRunner (no database), so the text the owner
 * approves (SQL-REVIEW §113 A.1–A.4, addendum 1 and addendum 2 / H101) is pinned here: any change to a statement, its
 * order or its whitespace fails this test and goes back to the owner.
 */
describe('LogicFunctionAdminSwitch1786724650000 (statement capture)', () => {
  const PARITY_ARGS_READ = [
    "SELECT pg_catalog.encode(t.tgargs, 'escape') AS args, t.tgnargs AS n, t.tgenabled AS enabled, p.oid = pg_catalog.to_regprocedure('core.owner_login_grant_parity_guard()') AS guard_fn",
    '       FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid',
    "      WHERE t.tgrelid = 'core.organisation_ai_setting'::regclass AND t.tgname = '_organisation_ai_setting_grant_parity_update' AND NOT t.tgisinternal",
  ].join('\n');
  const POLICY_COUNT = "SELECT count(*)::int AS n FROM pg_catalog.pg_policies WHERE schemaname = 'core' AND tablename = 'organisation_ai_setting'";
  const POST_CONDITION = [
    "SELECT has_column_privilege('crewflow_app', 'core.organisation_ai_setting', 'logic_functions_enabled', 'UPDATE') AS app_update,",
    "              has_column_privilege('crewflow_app', 'core.organisation_ai_setting', 'logic_functions_enabled', 'SELECT') AS app_select,",
    "              has_column_privilege('public', 'core.organisation_ai_setting', 'logic_functions_enabled', 'SELECT') AS public_select,",
    "              has_column_privilege('public', 'core.organisation_ai_setting', 'logic_functions_enabled', 'UPDATE') AS public_update,",
    "              has_table_privilege('crewflow_app', 'core.organisation_ai_setting', 'UPDATE') AS app_table_update,",
    "              has_table_privilege('crewflow_app', 'core.organisation_ai_setting', 'DELETE') AS app_delete,",
    "              (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'core.organisation_ai_setting'::regclass) AS forced,",
    "              (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'core' AND tablename = 'organisation_ai_setting')::int AS policies,",
    "              (SELECT a.atthasdef AND a.attnotnull FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'core.organisation_ai_setting'::regclass AND a.attname = 'logic_functions_enabled') AS default_not_null,",
    "              (SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = 'crewflow_app') AS app_bypass",
  ].join('\n');
  const CREATE_GUARD = (args: string) =>
    `CREATE TRIGGER _organisation_ai_setting_grant_parity_update BEFORE UPDATE ON core."organisation_ai_setting" FOR EACH ROW EXECUTE FUNCTION core.owner_login_grant_parity_guard(${args})`;
  const OLD_ARGS = "'enabled', 'updated_by', 'reason', 'updated_at', 'agents_enabled'";
  const NEW_ARGS = `${OLD_ARGS}, 'logic_functions_enabled'`;

  const UP = [
    PARITY_ARGS_READ,
    POLICY_COUNT,
    'ALTER TABLE core.organisation_ai_setting ADD COLUMN logic_functions_enabled boolean NOT NULL DEFAULT false;',
    'GRANT SELECT (logic_functions_enabled), INSERT (logic_functions_enabled), UPDATE (logic_functions_enabled) ON core.organisation_ai_setting TO crewflow_app;',
    'DROP TRIGGER _organisation_ai_setting_grant_parity_update ON core.organisation_ai_setting;',
    CREATE_GUARD(NEW_ARGS),
    POST_CONDITION,
    PARITY_ARGS_READ,
  ];
  const DOWN = [
    'DROP TRIGGER IF EXISTS _organisation_ai_setting_grant_parity_update ON core.organisation_ai_setting;',
    CREATE_GUARD(OLD_ARGS),
    'REVOKE SELECT (logic_functions_enabled), INSERT (logic_functions_enabled), UPDATE (logic_functions_enabled) ON core.organisation_ai_setting FROM crewflow_app;',
    'ALTER TABLE core.organisation_ai_setting DROP COLUMN IF EXISTS logic_functions_enabled;',
  ];

  /** pg_trigger.tgargs as encode(..., 'escape') returns it: each argument followed by a literal `\000`. */
  const tgargs = (cols: string[]) => ({ args: cols.map((c) => `${c}\\000`).join(''), n: cols.length, enabled: 'O', guard_fn: true });
  const OLD = ['enabled', 'updated_by', 'reason', 'updated_at', 'agents_enabled'];
  const NEW = [...OLD, 'logic_functions_enabled'];
  const PASSING = {
    app_update: true, app_select: true, public_select: false, public_update: false, app_table_update: false, app_delete: false,
    forced: true, policies: 5, default_not_null: true, app_bypass: false,
  };

  function runner(over: { before?: string[]; policiesBefore?: number; check?: Partial<typeof PASSING>; after?: string[] } = {}) {
    const statements: string[] = [];
    let parityReads = 0;
    const query = jest.fn(async (sql: string) => {
      statements.push(sql);
      if (sql === PARITY_ARGS_READ) return [tgargs(parityReads++ === 0 ? (over.before ?? OLD) : (over.after ?? NEW))];
      if (sql === POLICY_COUNT) return [{ n: over.policiesBefore ?? 5 }];
      if (sql === POST_CONDITION) return [{ ...PASSING, ...over.check }];
      return [];
    });
    return { runner: { query } as never, statements };
  }

  it('up() runs exactly the approved statements, in order', async () => {
    const r = runner();
    await new LogicFunctionAdminSwitch1786724650000().up(r.runner);
    expect(r.statements).toEqual(UP);
  });

  it('down() runs exactly the approved statements, in order', async () => {
    const r = runner();
    await new LogicFunctionAdminSwitch1786724650000().down(r.runner);
    expect(r.statements).toEqual(DOWN);
  });

  it('refuses before any change when the current parity allow-list is not the reviewed one', async () => {
    const r = runner({ before: [...OLD, 'unexpected'] });
    await expect(new LogicFunctionAdminSwitch1786724650000().up(r.runner)).rejects.toThrow(/allow-list/);
    expect(r.statements).toEqual([PARITY_ARGS_READ]);
  });

  // Info-3 (review of f19c14dfe): the policy count must equal the measured count AND the literal 5 in §113.
  it.each([
    ['4 before and 4 after (unchanged, but not the reviewed 5)', 4, 4],
    ['6 before and 6 after', 6, 6],
    ['5 before, 6 after', 5, 6],
    ['5 before, 4 after', 5, 4],
  ])('the post-condition fails with %s policies', async (_label, before, after) => {
    const r = runner({ policiesBefore: before, check: { policies: after } });
    await expect(new LogicFunctionAdminSwitch1786724650000().up(r.runner)).rejects.toThrow(/post-condition failed/);
  });

  it.each([
    ['public can read the column', { public_select: true }],
    ['crewflow_app has a table-wide UPDATE', { app_table_update: true }],
    ['FORCE is off', { forced: false }],
    ['crewflow_app bypasses RLS', { app_bypass: true }],
  ])('the post-condition fails when %s', async (_label, check) => {
    const r = runner({ check });
    await expect(new LogicFunctionAdminSwitch1786724650000().up(r.runner)).rejects.toThrow(/post-condition failed/);
  });

  it('the post-condition fails when the new guard does not carry the new allow-list', async () => {
    const r = runner({ after: OLD });
    await expect(new LogicFunctionAdminSwitch1786724650000().up(r.runner)).rejects.toThrow(/post-condition failed/);
  });
});
