import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  EXPECTED_SHIFT_PARTY_STAFF_ROLE_STATE,
  SHIFT_PARTY_STAFF_ROLE_DOWN_SQL,
  SHIFT_PARTY_STAFF_ROLE_DOWN_UNFORCE_SQL,
  SHIFT_PARTY_STAFF_ROLE_GUARD_TRIGGERS,
  SHIFT_PARTY_STAFF_ROLE_OWNERSHIP_SQL,
  SHIFT_PARTY_STAFF_ROLE_SECURITY_SQL,
  SHIFT_PARTY_STAFF_ROLE_TABLE_SQL,
  shiftPartyStaffRoleStateProblems,
} from './shift-party-staff-role-sql';

/**
 * Static shape of ShiftPartyAndStaffRole1786722410000 (DRAFT, owner SQL review first). The live behaviour (RLS with and
 * without a tenant, WITH CHECK, guard triggers, grants) is in __tests__/integration/request-party-roles.integration.spec.ts.
 */
const all = [...SHIFT_PARTY_STAFF_ROLE_TABLE_SQL, ...SHIFT_PARTY_STAFF_ROLE_SECURITY_SQL, ...SHIFT_PARTY_STAFF_ROLE_OWNERSHIP_SQL];
const TENANT = '(organisation_id = core.current_org()) AND (workspace_id = core.current_workspace())';

describe('ShiftPartyAndStaffRole SQL', () => {
  it.each(['shift_party', 'shift_staff_role'])('core.%s: ENABLE + FORCE RLS, PUBLIC revoked, in the same migration as CREATE TABLE', (table) => {
    expect(SHIFT_PARTY_STAFF_ROLE_TABLE_SQL.some((s) => s.includes(`CREATE TABLE core.${table} (`))).toBe(true);
    expect(SHIFT_PARTY_STAFF_ROLE_SECURITY_SQL).toEqual(expect.arrayContaining([
      `ALTER TABLE core.${table} ENABLE ROW LEVEL SECURITY`,
      `ALTER TABLE core.${table} FORCE ROW LEVEL SECURITY`,
      `REVOKE ALL ON TABLE core.${table} FROM PUBLIC`,
    ]));
    // organisation_id NOT NULL, so tools/check-rls-coverage.ts finds the table in its main pass.
    expect(SHIFT_PARTY_STAFF_ROLE_TABLE_SQL.find((s) => s.includes(`CREATE TABLE core.${table} (`))).toMatch(/organisation_id\s+uuid\s+NOT NULL/);
  });

  it('every policy is tenant-bound; every INSERT also binds created_by to the caller; no UPDATE policy exists', () => {
    const policies = SHIFT_PARTY_STAFF_ROLE_SECURITY_SQL.filter((s) => s.startsWith('CREATE POLICY'));
    expect(policies).toHaveLength(5);
    for (const p of policies) expect(p).toContain(TENANT);
    for (const p of policies.filter((s) => s.includes('FOR INSERT'))) {
      expect(p).toContain('WITH CHECK (');
      expect(p).toContain('(created_by = core.current_uid())');
    }
    expect(policies.some((s) => s.includes('FOR UPDATE') || s.includes('FOR ALL'))).toBe(false);
    expect(policies.filter((s) => s.includes('FOR DELETE')).map((s) => s.split(' ')[2])).toEqual(['shift_staff_role_delete']);
  });

  it('grants: crewflow_app gets SELECT, INSERT (party) and SELECT, INSERT, DELETE (roles); never UPDATE or TRUNCATE', () => {
    const grants = SHIFT_PARTY_STAFF_ROLE_SECURITY_SQL.filter((s) => s.startsWith('GRANT'));
    expect(grants).toEqual([
      'GRANT SELECT, INSERT ON TABLE core.shift_party TO crewflow_app',
      'GRANT SELECT, INSERT, DELETE ON TABLE core.shift_staff_role TO crewflow_app',
    ]);
  });

  it('owner-login guard triggers refuse UPDATE/DELETE/TRUNCATE (party) and UPDATE/TRUNCATE (roles) at statement level', () => {
    expect(SHIFT_PARTY_STAFF_ROLE_GUARD_TRIGGERS.map((g) => `${g.table}:${g.event}`).sort()).toEqual([
      'shift_party:DELETE', 'shift_party:TRUNCATE', 'shift_party:UPDATE', 'shift_staff_role:TRUNCATE', 'shift_staff_role:UPDATE',
    ]);
    for (const g of SHIFT_PARTY_STAFF_ROLE_GUARD_TRIGGERS) {
      // Not in the PAY-1 `_%_grant_parity_%` name set that owner-login-guards counts.
      expect(g.name).not.toMatch(/_.*_grant_parity_/);
      expect(SHIFT_PARTY_STAFF_ROLE_SECURITY_SQL).toContain(
        `CREATE TRIGGER ${g.name} BEFORE ${g.event} ON core.${g.table} FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
      );
    }
  });

  it('tenant FKs pin the workspace to its organisation; each FK has a leading-column index', () => {
    for (const table of ['shift_party', 'shift_staff_role']) {
      const create = SHIFT_PARTY_STAFF_ROLE_TABLE_SQL.find((s) => s.includes(`CREATE TABLE core.${table} (`))!;
      expect(create).toContain('FOREIGN KEY (workspace_id, organisation_id) REFERENCES core.manager_workspace(id, organisation_id) ON DELETE CASCADE');
      expect(create).toContain('FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE CASCADE');
      expect(SHIFT_PARTY_STAFF_ROLE_TABLE_SQL).toContain(`CREATE INDEX ${table}_tenant_idx ON core.${table} (organisation_id, workspace_id)`);
    }
  });

  it('party_name is trimmed and 1..200 characters at the database too', () => {
    expect(SHIFT_PARTY_STAFF_ROLE_TABLE_SQL.join('\n')).toContain('CHECK (party_name = btrim(party_name) AND char_length(party_name) BETWEEN 1 AND 200)');
  });

  it('every statement schema-qualifies its objects (the migration pins search_path to pg_catalog)', () => {
    for (const sql of all) expect(sql).toMatch(/core\.(shift_party|shift_staff_role)/);
  });

  it('down() drops only the two new tables, roles first, after NO FORCE for the row count', () => {
    expect(SHIFT_PARTY_STAFF_ROLE_DOWN_UNFORCE_SQL).toEqual([
      'ALTER TABLE core.shift_party NO FORCE ROW LEVEL SECURITY',
      'ALTER TABLE core.shift_staff_role NO FORCE ROW LEVEL SECURITY',
    ]);
    expect(SHIFT_PARTY_STAFF_ROLE_DOWN_SQL).toEqual(['DROP TABLE core.shift_staff_role', 'DROP TABLE core.shift_party']);
  });

  it('the post-create state check accepts the reviewed state and names every difference', () => {
    expect(shiftPartyStaffRoleStateProblems(EXPECTED_SHIFT_PARTY_STAFF_ROLE_STATE.map((r) => ({ ...r })))).toEqual([]);
    expect(shiftPartyStaffRoleStateProblems([])).toEqual(['core.shift_party: missing', 'core.shift_staff_role: missing']);
    const drifted = EXPECTED_SHIFT_PARTY_STAFF_ROLE_STATE.map((r) => ({ ...r }));
    drifted[0].force = false;
    drifted[1].acl += ',crewflow_app:UPDATE';
    expect(shiftPartyStaffRoleStateProblems(drifted)).toEqual([
      'core.shift_party.force: expected true, found false',
      expect.stringContaining('core.shift_staff_role.acl:'),
    ]);
  });

  it('the migration does not reuse the owner\'s local-only 1786730000000 name and refuses down() while rows exist', () => {
    const source = readFileSync(join(__dirname, 'migrations', '1786722410000-ShiftPartyAndStaffRole.ts'), 'utf8');
    expect(source).toContain("name = 'ShiftPartyAndStaffRole1786722410000'");
    expect(source).not.toMatch(/name = '[A-Za-z]+1786730000000'/);
    expect(source).toContain('refusing down()');
  });
});
