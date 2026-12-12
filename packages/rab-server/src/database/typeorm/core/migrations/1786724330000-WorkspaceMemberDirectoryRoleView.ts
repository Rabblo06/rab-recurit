import { MigrationInterface, QueryRunner } from 'typeorm';

import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import {
  MEMBER_DIRECTORY_ROLE_VIEW_DOWN_SQL,
  MEMBER_DIRECTORY_ROLE_VIEW_PREFLIGHT_SQL,
  MEMBER_DIRECTORY_ROLE_VIEW_STATE_SQL,
  MEMBER_DIRECTORY_ROLE_VIEW_UP_SQL,
  MemberDirectoryRoleViewPreflight,
  memberDirectoryRoleViewPreflightProblems,
  MemberDirectoryRoleViewState,
  memberDirectoryRoleViewStateProblems,
} from '../workspace-member-directory-role-view-sql';

/**
 * Owner decision 103 (2026-12-09; SQL §62, approved as sent): `role.view` is re-checked INSIDE core.workspace_member_directory
 * (layer 3), so a Staff member's tenant context calling the definer directly no longer lists every member's name and email.
 * Exact SQL and reasoning: ../workspace-member-directory-role-view-sql.ts. Never edit after merge.
 *
 * One transaction (refused otherwise); search_path pinned to pg_catalog, pg_temp; pre-flight (the function and the five tables
 * exist, the check not yet present); post-condition before commit (rolled back on any difference): the function's owner,
 * SECURITY DEFINER, volatility, search_path and ACL unchanged, the check present, rab_secure_owner's SELECT on
 * core.user_permission_override, then secureOwnerInvariantViolations() empty (permission, role_permission and
 * user_permission_override are R4_REVIEWED_LATER_ADDITION_PAIRS: allowed for this function only, not required, so every
 * migration before this one still passes on a fresh install; any other rab_secure_owner function naming them still fails). down() restores the previous body exactly and revokes the grant.
 *
 * Renumbered from 1786723700000 to 1786724330000 after main's UpgradeOrganisationStep1786724210000 and
 * DropSmtpPasswordEncrypted1786724300000: the release floor's ledger attribution refuses a migration that sorts before one
 * already on main. The SQL is unchanged.
 */
export class WorkspaceMemberDirectoryRoleView1786724330000 implements MigrationInterface {
  name = 'WorkspaceMemberDirectoryRoleView1786724330000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.run(queryRunner, 'up', MEMBER_DIRECTORY_ROLE_VIEW_UP_SQL);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.run(queryRunner, 'down', MEMBER_DIRECTORY_ROLE_VIEW_DOWN_SQL);
  }

  private async run(queryRunner: QueryRunner, direction: 'up' | 'down', statements: readonly string[]): Promise<void> {
    if (!queryRunner.isTransactionActive) {
      throw new Error(`${this.name}: refusing to run ${direction} outside a transaction (transaction = false is never allowed here).`);
    }
    await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
    const [f] = (await queryRunner.query(MEMBER_DIRECTORY_ROLE_VIEW_PREFLIGHT_SQL)) as MemberDirectoryRoleViewPreflight[];
    const preflight = memberDirectoryRoleViewPreflightProblems(f, direction);
    if (preflight.length) throw new Error(`${this.name}: refusing to run ${direction}: ${preflight.join('; ')}.`);
    for (const sql of statements) await queryRunner.query(sql);
    const [state] = (await queryRunner.query(MEMBER_DIRECTORY_ROLE_VIEW_STATE_SQL)) as MemberDirectoryRoleViewState[];
    const problems = memberDirectoryRoleViewStateProblems(state, direction);
    if (problems.length) throw new Error(`${this.name}: unexpected state after ${direction} (rolled back):\n  ${problems.join('\n  ')}`);
  }
}
