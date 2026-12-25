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
    expect(SOURCE).toMatch(/FOR UPDATE USING \(\$\{OWNER\}\) WITH CHECK \(\$\{OWNER\} AND core\.ai_actor_eligible\(\)\)/);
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
    expect(SOURCE.match(new RegExp(`::text\\) <= ${LOGIC_FUNCTION_LIMITS.jsonMaxBytes}`, 'g'))).toHaveLength(3);
    expect(SOURCE).toContain(`jsonb_array_length(ai_parameters) <= ${LOGIC_FUNCTION_LIMITS.aiParametersMax}`);
    expect(SOURCE).toContain('CHECK (deleted_at IS NULL OR NOT ai_tool_enabled)');
  });

  it('one live name per owner, organisation and workspace (partial unique index named as the service expects)', () => {
    expect(SOURCE).toMatch(/CREATE UNIQUE INDEX logic_function_owner_name_key ON core\.logic_function \(owner_user_id, organisation_id, workspace_id, name\) WHERE deleted_at IS NULL/);
  });

  it('exports its migration class only (TypeORM loads every function export as a migration)', () => {
    expect(SOURCE.match(/^export /gm)).toHaveLength(1);
  });
});
