import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { migrationSourceViolations } from '../../../database/typeorm/core/migration-source-rules';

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
