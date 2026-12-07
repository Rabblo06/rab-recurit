import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  ADMIN_MEMBER_DIRECTORY_FUNCTION_SQL,
  EXPECTED_MEMBER_DIRECTORY_STATE,
  MEMBER_DIRECTORY_ACL_SQL,
  MEMBER_DIRECTORY_DOWN_SQL,
  MEMBER_DIRECTORY_POLICY_SQL,
  MEMBER_DIRECTORY_UP_SQL,
  memberDirectoryPreflightProblems,
  memberDirectoryStateProblems,
  WORKSPACE_MEMBER_DIRECTORY_FUNCTION_SQL,
} from './admin-member-directory-sql';

/**
 * AdminMemberDirectory1786723400000 without a database: the statements' shape (GUC-gated policy, the setting set and
 * cleared only around the directory read, definer + fixed search_path, EXECUTE crewflow_app only, the admin search floor),
 * the pre-flight refusing a partial state, and the post-condition reporting every difference. The SQL against real
 * PostgreSQL is in member-directory.integration.spec.ts.
 */
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('AdminMemberDirectory SQL', () => {
  it('the policy applies to rab_secure_owner only, for the bound organisation + workspace, and only while rab.member_directory is on', () => {
    expect(flat(MEMBER_DIRECTORY_POLICY_SQL)).toBe(
      "CREATE POLICY workspace_directory_definer_select ON core.workspace_membership AS PERMISSIVE FOR SELECT TO rab_secure_owner USING ((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (current_setting('rab.member_directory', true) = 'on'))",
    );
  });

  it('the workspace directory sets the setting after its checks, clears it before returning, and is VOLATILE', () => {
    const fn = flat(WORKSPACE_MEMBER_DIRECTORY_FUNCTION_SQL);
    expect(fn).toContain(
      'RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp',
    );
    const membership = fn.indexOf(
      "RAISE EXCEPTION 'Active workspace membership required'",
    );
    const roleView = fn.indexOf("RAISE EXCEPTION 'role.view required'");
    const paging = fn.indexOf("RAISE EXCEPTION 'Invalid pagination'");
    const on = fn.indexOf(
      "PERFORM pg_catalog.set_config('rab.member_directory', 'on', true);",
    );
    const read = fn.indexOf(
      'FROM core.workspace_membership m JOIN core."user" u ON u.id = m.user_id WHERE m.organisation_id',
    );
    const off = fn.indexOf(
      "PERFORM pg_catalog.set_config('rab.member_directory', '', true); RETURN result;",
    );
    expect(
      [membership, roleView, paging, on, read, off].every((i) => i > 0),
    ).toBe(true);
    expect(
      membership < roleView &&
        roleView < on &&
        paging < on &&
        on < read &&
        read < off,
    ).toBe(true);
    // Exactly one set to 'on' and one clear.
    expect(fn.match(/set_config\('rab\.member_directory'/g)).toHaveLength(2);
  });

  it('the workspace directory requires role.view (42501) through an organisation-wide or this-workspace role of the caller, with an active membership', () => {
    expect(flat(WORKSPACE_MEMBER_DIRECTORY_FUNCTION_SQL)).toContain(
      "IF NOT EXISTS (SELECT 1 FROM core.workspace_membership m JOIN core.user_role ur ON ur.user_id = m.user_id AND ur.organisation_id = m.organisation_id JOIN core.role r ON r.id = ur.role_id JOIN core.role_permission rp ON rp.role_id = r.id JOIN core.permission p ON p.id = rp.permission_id WHERE m.user_id = core.current_uid() AND m.organisation_id = core.current_org() AND m.workspace_id = core.current_workspace() AND m.status = 'active' AND r.organisation_id = core.current_org() AND (r.workspace_id IS NULL OR r.workspace_id = core.current_workspace()) AND p.key = 'role.view') THEN RAISE EXCEPTION 'role.view required' USING ERRCODE = '42501'; END IF;",
    );
  });

  it('the admin directory: platform admins only, every search (an empty one too) under 3 characters refused (22023), STABLE, no set_config', () => {
    const fn = flat(ADMIN_MEMBER_DIRECTORY_FUNCTION_SQL);
    expect(fn).toContain(
      'RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp',
    );
    expect(fn).toContain(
      'IF core.current_uid() IS NULL OR NOT core.is_active_platform_admin(core.current_uid()) THEN',
    );
    expect(fn).toContain(
      "IF pg_catalog.char_length(v_search) < 3 THEN RAISE EXCEPTION 'admin_member_directory: a search must be at least 3 characters' USING ERRCODE = '22023';",
    );
    expect(fn).not.toContain("v_search <> ''");
    expect(fn).not.toMatch(/set_config/);
    expect(fn).not.toMatch(/token|password|hash|secret/i);
  });

  it('ACL: no PUBLIC, owner rab_secure_owner, nothing for crewflow, EXECUTE crewflow_app only; never CREATE OR REPLACE', () => {
    for (const fn of [
      'core.workspace_member_directory(text, integer, integer)',
      'core.admin_member_directory(text, integer, integer)',
    ]) {
      expect(MEMBER_DIRECTORY_ACL_SQL).toEqual(
        expect.arrayContaining([
          `REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`,
          `ALTER FUNCTION ${fn} OWNER TO rab_secure_owner`,
          `REVOKE ALL ON FUNCTION ${fn} FROM crewflow`,
          `GRANT EXECUTE ON FUNCTION ${fn} TO crewflow_app`,
        ]),
      );
    }
    expect(MEMBER_DIRECTORY_ACL_SQL).toHaveLength(8);
    expect(MEMBER_DIRECTORY_UP_SQL.join('\n')).not.toMatch(
      /CREATE OR REPLACE|GRANT [^\n]* TO (PUBLIC|crewflow)\b(?!_app)/,
    );
    expect(MEMBER_DIRECTORY_DOWN_SQL.join('\n')).not.toMatch(/IF EXISTS/);
  });

  it('pre-flight: up refuses any existing object, down refuses a partial state', () => {
    const base = { tables: true, functions: true, roles: 3 };
    const none = {
      ...base,
      workspace_fn: false,
      admin_fn: false,
      policy_present: false,
    };
    const all = {
      ...base,
      workspace_fn: true,
      admin_fn: true,
      policy_present: true,
    };
    expect(memberDirectoryPreflightProblems(none, 'up')).toEqual([]);
    expect(memberDirectoryPreflightProblems(all, 'down')).toEqual([]);
    expect(
      memberDirectoryPreflightProblems({ ...none, policy_present: true }, 'up'),
    ).toEqual(['policy workspace_directory_definer_select already exists']);
    expect(
      memberDirectoryPreflightProblems({ ...all, admin_fn: false }, 'down'),
    ).toEqual([
      'core.admin_member_directory(text, integer, integer) does not exist (partial state: nothing is dropped)',
    ]);
    expect(
      memberDirectoryPreflightProblems({ ...none, roles: 2 }, 'up'),
    ).toHaveLength(1);
    expect(memberDirectoryPreflightProblems(undefined, 'up')).toEqual([
      'cannot read the catalog',
    ]);
  });

  it('post-condition: nothing when as reviewed, every difference otherwise', () => {
    expect(
      memberDirectoryStateProblems({ ...EXPECTED_MEMBER_DIRECTORY_STATE }),
    ).toEqual([]);
    expect(EXPECTED_MEMBER_DIRECTORY_STATE.functions).toContain(
      'core.workspace_member_directory(text,integer,integer):owner=rab_secure_owner:definer=true:volatile=v',
    );
    expect(EXPECTED_MEMBER_DIRECTORY_STATE.functions).toContain(
      'core.admin_member_directory(text,integer,integer):owner=rab_secure_owner:definer=true:volatile=s',
    );
    const problems = memberDirectoryStateProblems({
      functions: EXPECTED_MEMBER_DIRECTORY_STATE.functions.replace(
        'acl=crewflow_app:EXECUTE',
        'acl=PUBLIC:EXECUTE+crewflow_app:EXECUTE',
      ),
      policy: EXPECTED_MEMBER_DIRECTORY_STATE.policy.replace(
        " AND (current_setting('rab.member_directory'::text, true) = 'on'::text)",
        '',
      ),
    });
    expect(problems).toHaveLength(2);
    expect(memberDirectoryStateProblems(undefined)).toEqual([
      'member directory: catalog state unreadable',
    ]);
  });

  it('the migration runs in one transaction, pre-flights, self-checks before commit and never uses IF EXISTS', () => {
    const migration = readFileSync(
      join(__dirname, 'migrations', '1786723400000-AdminMemberDirectory.ts'),
      'utf8',
    );
    expect(migration).toContain("this.assertInTransaction(queryRunner, 'up')");
    expect(migration).toContain(
      "this.assertInTransaction(queryRunner, 'down')",
    );
    expect(migration).toContain("await this.preflight(queryRunner, 'down')");
    expect(migration).toContain('memberDirectoryStateProblems(state)');
    expect(migration).toContain('secureOwnerInvariantViolations');
    expect(migration).not.toMatch(/IF EXISTS/);
  });
});
