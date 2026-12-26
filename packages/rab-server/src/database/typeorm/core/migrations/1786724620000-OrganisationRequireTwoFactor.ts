import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  ORGANISATION_REQUIRE_TWO_FACTOR_DOWN_REFUSAL,
  ORGANISATION_REQUIRE_TWO_FACTOR_STATE_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_UP_SQL,
  OrganisationRequireTwoFactorState,
  organisationRequireTwoFactorProblems,
} from '../mfa-issued-recovery-code-sql';

/**
 * Admin sign-in like Twenty, PR 4, row 3 (owner decision H68, 26 Dec 2026; SQL draft TW-2, SQL-REVIEW §107): the
 * organisation's own "Require two-factor" switch, `core.organisation.require_two_factor boolean NOT NULL DEFAULT false`
 * (Twenty: workspace.entity.ts `isTwoFactorAuthenticationEnforced`, default false). Default false: no organisation
 * changes behaviour on deploy, and there is no backfill.
 *
 * RLS: core.organisation already has ENABLE + FORCE and the `organisation_self` policy (USING and WITH CHECK
 * `id = core.current_org()`), so a new column needs no new policy. TW-3 is dropped by its own condition: crewflow_app
 * already holds table-level SELECT and UPDATE here, so no grant is issued; the post-condition refuses to record the
 * migration if that ever stops being true (it would need the owner's TW-3 GRANT). Statements: ../mfa-issued-recovery-code-sql.ts.
 *
 * down() refuses: dropping the column would delete organisations' settings, and no migration identity can see them to
 * count them (core.organisation is FORCE and owned by rab_secure_owner).
 */
export class OrganisationRequireTwoFactor1786724620000 implements MigrationInterface {
  name = 'OrganisationRequireTwoFactor1786724620000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) throw new Error(`${this.name}: refusing to run up outside a transaction.`);
    for (const sql of ORGANISATION_REQUIRE_TWO_FACTOR_UP_SQL) await queryRunner.query(sql);
    const [state] = (await queryRunner.query(ORGANISATION_REQUIRE_TWO_FACTOR_STATE_SQL)) as OrganisationRequireTwoFactorState[];
    const problems = organisationRequireTwoFactorProblems(state);
    if (problems.length) throw new Error(`${this.name}: unexpected state after the change (rolled back):\n  ${problems.join('\n  ')}`);
  }

  public async down(): Promise<void> {
    throw new Error(`${this.name}: ${ORGANISATION_REQUIRE_TWO_FACTOR_DOWN_REFUSAL}`);
  }
}
