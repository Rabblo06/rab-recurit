import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  MEMBER_DIRECTORY_DOWN_SQL,
  MEMBER_DIRECTORY_PREFLIGHT_SQL,
  MEMBER_DIRECTORY_STATE_SQL,
  MEMBER_DIRECTORY_UP_SQL,
  MemberDirectoryPreflight,
  memberDirectoryPreflightProblems,
  MemberDirectoryState,
  memberDirectoryStateProblems,
} from '../admin-member-directory-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';

/**
 * Settings → Members directory and the platform-admin member directory (renumbered from the crewflow-ui checkout's
 * 1786721130000). NOT owner-approved yet: DRAFT PR, exact SQL in the PR body. Read-only; existing tenant policies and runtime
 * table privileges are unchanged. Exact SQL and reasoning: ../admin-member-directory-sql.ts.
 *
 * Creates core.workspace_member_directory and core.admin_member_directory (SECURITY DEFINER, owner rab_secure_owner,
 * `search_path = pg_catalog, pg_temp`, EXECUTE crewflow_app only) and the SELECT policy workspace_directory_definer_select
 * on core.workspace_membership TO rab_secure_owner, which applies only while the transaction-local setting
 * `rab.member_directory` is 'on' (set and cleared by workspace_member_directory alone). workspace_membership is already in
 * the frozen R4 list (secure-owner-invariants.ts).
 *
 * One transaction (refused otherwise); pre-flight (refuses if any of the three objects already exists); self-check before
 * commit (rolled back on any difference): each function's owner / definer / volatility / search_path / ACL and the policy
 * as stored, then secureOwnerInvariantViolations() empty. down() refuses a partial state (any of the three missing) instead
 * of dropping what it finds.
 */
export class AdminMemberDirectory1786723400000 implements MigrationInterface {
  name = 'AdminMemberDirectory1786723400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    this.assertInTransaction(queryRunner, 'up');
    await this.pinSearchPath(queryRunner);
    await this.preflight(queryRunner, 'up');
    for (const sql of MEMBER_DIRECTORY_UP_SQL) await queryRunner.query(sql);

    const [state] = (await queryRunner.query(MEMBER_DIRECTORY_STATE_SQL)) as MemberDirectoryState[];
    const problems = memberDirectoryStateProblems(state);
    if (problems.length)
      throw new Error(`${this.name}: unexpected state after create (rolled back):\n  ${problems.join('\n  ')}`);

    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length)
      throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    this.assertInTransaction(queryRunner, 'down');
    await this.pinSearchPath(queryRunner);
    await this.preflight(queryRunner, 'down');
    for (const sql of MEMBER_DIRECTORY_DOWN_SQL) await queryRunner.query(sql);
  }

  /** The set_config(..., true) pin and the post-condition rely on ONE transaction. */
  private assertInTransaction(queryRunner: QueryRunner, direction: 'up' | 'down'): void {
    if (!queryRunner.isTransactionActive) {
      throw new Error(
        `${this.name}: refusing to run ${direction} outside a transaction (transaction = false is never allowed here).`,
      );
    }
  }

  /** Same as Phase 0b: this transaction resolves names in pg_catalog only; every object named here is schema-qualified. */
  private async pinSearchPath(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
  }

  private async preflight(queryRunner: QueryRunner, direction: 'up' | 'down'): Promise<void> {
    const [f] = (await queryRunner.query(MEMBER_DIRECTORY_PREFLIGHT_SQL)) as MemberDirectoryPreflight[];
    const problems = memberDirectoryPreflightProblems(f, direction);
    if (problems.length) throw new Error(`${this.name}: refusing to run ${direction}: ${problems.join('; ')}.`);
  }
}
