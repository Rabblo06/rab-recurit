import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  ORGANISATION_SELF_EMAIL_CHANGE_ROLES_DOWN_REFUSAL,
  ORGANISATION_SELF_EMAIL_CHANGE_ROLES_STATE_SQL,
  ORGANISATION_SELF_EMAIL_CHANGE_ROLES_UP_SQL,
  OrganisationSelfEmailChangeRolesState,
  organisationSelfEmailChangeRolesProblems,
} from '../own-email-change-sql';

/**
 * Own-email change (owner H103 / §R.7, 27 Dec 2026; TW-12 option A, SQL-REVIEW §121, owner-approved H105 after its security
 * review; the post-condition SELECT is with the owner, see ../own-email-change-sql.ts): which
 * members may change their own sign-in email, `core.organisation.self_email_change_roles text[] NOT NULL DEFAULT
 * '{manager}'` with a CHECK that it only names `manager` and `staff` (Twenty: workspace.entity.ts:399
 * `editableProfileFields`, checked in user.resolver.ts:790). Default: managers may, staff may not. No backfill.
 *
 * RLS: core.organisation already has ENABLE + FORCE and the `organisation_self` policy (USING and WITH CHECK
 * `id = core.current_org()`), so a new column needs no new policy. No grant: crewflow_app already holds table-level
 * SELECT and UPDATE here; the post-condition refuses to record the migration if that ever stops being true.
 * Statements: ../own-email-change-sql.ts.
 *
 * down() refuses: dropping the column would delete organisations' settings, and no migration identity can see them to
 * count them (core.organisation is FORCE and owned by rab_secure_owner).
 */
export class OrganisationSelfEmailChangeRoles1786724790000 implements MigrationInterface {
  name = 'OrganisationSelfEmailChangeRoles1786724790000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) throw new Error(`${this.name}: refusing to run up outside a transaction.`);
    for (const sql of ORGANISATION_SELF_EMAIL_CHANGE_ROLES_UP_SQL) await queryRunner.query(sql);
    const [state] = (await queryRunner.query(ORGANISATION_SELF_EMAIL_CHANGE_ROLES_STATE_SQL)) as OrganisationSelfEmailChangeRolesState[];
    const problems = organisationSelfEmailChangeRolesProblems(state);
    if (problems.length) throw new Error(`${this.name}: unexpected state after the change (rolled back):\n  ${problems.join('\n  ')}`);
  }

  public async down(): Promise<void> {
    throw new Error(`${this.name}: ${ORGANISATION_SELF_EMAIL_CHANGE_ROLES_DOWN_REFUSAL}`);
  }
}
