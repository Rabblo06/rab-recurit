import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { migrationSourceViolations } from '../../../database/typeorm/core/migration-source-rules';
import { LOGIC_FUNCTION_LIMITS, LOGIC_FUNCTION_NAME_PATTERN } from '../contract/logic-function.contract';

/**
 * Static checks of LogicFunctionSchema1786724600000 against the contract (the DB CHECKs, the DTO/service limits and the
 * contract must be the same numbers) and the repository's RLS rules. Behaviour on real PostgreSQL:
 * __tests__/integration/logic-function-rls.integration.spec.ts.
 */
const SOURCE = readFileSync(join(__dirname, '../../../database/typeorm/core/migrations/1786724600000-LogicFunctionSchema.ts'), 'utf8');

describe('LogicFunctionSchema1786724600000 (static)', () => {
  it('passes the post-Phase-0b migration source rules', () => {
    expect(migrationSourceViolations(SOURCE)).toEqual([]);
  });

  it('organisation_id + ENABLE + FORCE RLS + USING + WITH CHECK in the same migration', () => {
    expect(SOURCE).toMatch(/organisation_id\s+uuid\s+NOT NULL/);
    expect(SOURCE).toMatch(/ALTER TABLE core\.logic_function ENABLE ROW LEVEL SECURITY/);
    expect(SOURCE).toMatch(/ALTER TABLE core\.logic_function FORCE ROW LEVEL SECURITY/);
    expect(SOURCE).toMatch(/ALTER TABLE core\.logic_function OWNER TO crewflow/);
    expect(SOURCE).toMatch(/FOR SELECT USING \(\$\{OWNER\}\)/);
    expect(SOURCE).toMatch(/FOR INSERT WITH CHECK \(\$\{OWNER\} AND core\.ai_actor_eligible\(\)\)/);
    expect(SOURCE).toMatch(/FOR UPDATE USING \(\$\{OWNER\} AND deleted_at IS NULL\) WITH CHECK \(\$\{OWNER\} AND core\.ai_actor_eligible\(\)\)/);
  });

  it('the owner predicate binds organisation, workspace AND owner to the session', () => {
    expect(SOURCE).toContain("const ORG = 'organisation_id = core.current_org()';");
    expect(SOURCE).toContain('const OWNER = `${ORG} AND workspace_id = core.current_workspace() AND owner_user_id = core.current_uid()`;');
  });

  it('no DELETE policy and no DELETE / TRUNCATE / table-wide INSERT or UPDATE grant to crewflow_app', () => {
    expect(SOURCE).not.toMatch(/FOR DELETE/);
    expect(SOURCE).not.toMatch(/GRANT[^;`]*\bDELETE\b/);
    expect(SOURCE).not.toMatch(/GRANT[^;`]*\bTRUNCATE\b/);
    expect(SOURCE).toMatch(/GRANT SELECT ON core\.logic_function TO crewflow_app;/);
    expect(SOURCE).toMatch(/GRANT INSERT \(\$\{INSERT_COLUMNS\.join\(', '\)\}\) ON core\.logic_function TO crewflow_app;/);
    expect(SOURCE).toMatch(/GRANT UPDATE \(\$\{UPDATE_COLUMNS\.join\(', '\)\}\) ON core\.logic_function TO crewflow_app;/);
  });

  it('identity columns are never updatable and never inserted by the runtime', () => {
    const list = (name: string) => {
      const m = SOURCE.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`));
      return (m?.[1] ?? '').match(/'([a-z_]+)'/g)!.map((s) => s.slice(1, -1));
    };
    const update = list('UPDATE_COLUMNS');
    for (const c of ['id', 'organisation_id', 'workspace_id', 'owner_user_id', 'created_at']) expect(update).not.toContain(c);
    const insert = list('INSERT_COLUMNS');
    for (const c of ['id', 'version', 'created_at', 'updated_at', 'deleted_at']) expect(insert).not.toContain(c);
  });

  it('the database CHECKs are the contract limits', () => {
    expect(SOURCE).toContain(`CHECK (name ~ '${LOGIC_FUNCTION_NAME_PATTERN.source}')`);
    expect(SOURCE).toContain(`CHECK (length(description) <= ${LOGIC_FUNCTION_LIMITS.descriptionMaxChars})`);
    expect(SOURCE).toContain(`CHECK (timeout_seconds BETWEEN ${LOGIC_FUNCTION_LIMITS.timeoutMinSeconds} AND ${LOGIC_FUNCTION_LIMITS.timeoutMaxSeconds})`);
    expect(SOURCE).toMatch(new RegExp(`timeout_seconds\\s+integer\\s+NOT NULL DEFAULT ${LOGIC_FUNCTION_LIMITS.timeoutDefaultSeconds}`));
    expect(SOURCE).toContain(`octet_length(source) <= ${LOGIC_FUNCTION_LIMITS.sourceMaxBytes}`);
    expect(SOURCE.match(new RegExp(`::text\\) <= ${LOGIC_FUNCTION_LIMITS.jsonMaxBytes}`, 'g'))).toHaveLength(2); // guided, tool_input_schema
    expect(SOURCE).toContain("tool_input_schema->>'type' = 'object'");
    expect(SOURCE).toContain('CHECK (deleted_at IS NULL OR NOT is_tool)');
  });

  it('only the AI tool trigger exists: no column for the "Coming soon" triggers', () => {
    expect(SOURCE).not.toMatch(/\btriggers\s+jsonb/);
    expect(SOURCE).not.toMatch(/ai_tool_enabled|ai_parameters/);
    expect(SOURCE).toMatch(/is_tool\s+boolean\s+NOT NULL DEFAULT false/);
  });

  it('records are kept for audit, never deleted automatically: both foreign keys are ON DELETE RESTRICT (owner decision)', () => {
    expect(SOURCE.match(/REFERENCES core\.(?:"user"|manager_workspace)\(id, organisation_id\) ON DELETE RESTRICT/g)).toHaveLength(2);
    expect(SOURCE).not.toMatch(/ON DELETE CASCADE/);
    expect(SOURCE).toContain('restrict_fks !== 2');
  });

  it('owner-login grant parity: an UPDATE allow-list of exactly the runtime UPDATE columns, and DELETE refused', () => {
    expect(SOURCE).toContain(
      "CREATE TRIGGER _logic_function_grant_parity_update BEFORE UPDATE ON core.logic_function FOR EACH ROW EXECUTE FUNCTION core.owner_login_grant_parity_guard(${UPDATE_COLUMNS.map((c) => `'${c}'`).join(', ')});",
    );
    // DELETE and TRUNCATE are refused per STATEMENT (even when RLS leaves no row; TRUNCATE is never filtered by RLS).
    expect(SOURCE).toContain('CREATE TRIGGER _logic_function_grant_parity_delete BEFORE DELETE ON core.logic_function FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard();');
    expect(SOURCE).toContain('CREATE TRIGGER _logic_function_grant_parity_truncate BEFORE TRUNCATE ON core.logic_function FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard();');
    expect(SOURCE).not.toMatch(/BEFORE (?:DELETE|TRUNCATE) ON core\.logic_function FOR EACH ROW/);
    expect(SOURCE).toContain("to_regprocedure('core.owner_login_grant_parity_guard()') IS NOT NULL");
    expect(SOURCE).toContain("JSON.stringify(['_logic_function_grant_parity_delete', '_logic_function_grant_parity_truncate', '_logic_function_grant_parity_update'])");
    expect(SOURCE).toContain('check.triggers !== 3');
  });

  it('one live name per owner, organisation and workspace (partial unique index named as the service expects)', () => {
    expect(SOURCE).toMatch(/CREATE UNIQUE INDEX logic_function_owner_name_key ON core\.logic_function \(owner_user_id, organisation_id, workspace_id, name\) WHERE deleted_at IS NULL/);
  });

  it('exports its migration class only (TypeORM loads every function export as a migration)', () => {
    expect(SOURCE.match(/^export /gm)).toHaveLength(1);
  });
});
