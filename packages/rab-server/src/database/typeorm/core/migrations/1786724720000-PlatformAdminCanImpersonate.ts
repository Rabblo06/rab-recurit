import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  PLATFORM_ADMIN_CAN_IMPERSONATE_DOWN_REFUSAL,
  PLATFORM_ADMIN_CAN_IMPERSONATE_MISSED_SQL,
  PLATFORM_ADMIN_CAN_IMPERSONATE_STATE_SQL,
  PLATFORM_ADMIN_CAN_IMPERSONATE_UP_SQL,
  PlatformAdminCanImpersonateState,
  platformAdminCanImpersonateProblems,
} from '../platform-admin-can-impersonate-sql';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';

/**
 * Admin sign-in like Twenty, AS-12 (owner H86 = option (a) and H100, 27 Dec 2026; SQL-REVIEW §121 "TW-4 revision 3",
 * owner-approved H105 exactly as written after its security review): `core.platform_admin.can_impersonate boolean NOT
 * NULL DEFAULT false` (Twenty `user.canImpersonate`). Every admin active at deploy keeps Admin Inspect (backfill true); a
 * new admin starts false; the flag changes only through PlatformAdminService with the actor's own two-factor and a fresh
 * code. Statements: ../platform-admin-can-impersonate-sql.ts.
 *
 * RLS / FORCE unchanged (core.platform_admin keeps ENABLE + FORCE, owner rab_secure_owner, its policies). The table is
 * FORCE, so the backfill runs as its owner (`SET LOCAL ROLE rab_secure_owner`, then `RESET ROLE`), the pattern of
 * 1786721350000 / 1786721400000. Column grants to crewflow_app only (narrow column ACLs on this table).
 *
 * Identity: superuser, or a login that can SET ROLE rab_secure_owner (the owner-login migrator crewflow_owner). The
 * ordinary `crewflow` cannot, and is refused here before anything changes.
 *
 * Post-conditions (rolled back on any failure): the column is boolean NOT NULL DEFAULT false, crewflow_app holds SELECT
 * and UPDATE on it, RLS + FORCE still on, and, read as rab_secure_owner, no active admin is left without the flag.
 *
 * down() refuses (data: who may use Admin Inspect), like OrganisationRequireTwoFactor.
 */
export class PlatformAdminCanImpersonate1786724720000 implements MigrationInterface {
  name = 'PlatformAdminCanImpersonate1786724720000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.preflight(queryRunner);
    await queryRunner.query(PLATFORM_ADMIN_CAN_IMPERSONATE_UP_SQL);

    const [state] = (await queryRunner.query(PLATFORM_ADMIN_CAN_IMPERSONATE_STATE_SQL)) as PlatformAdminCanImpersonateState[];
    await queryRunner.query('SET LOCAL ROLE rab_secure_owner');
    let missed: number | undefined;
    try {
      const [row] = (await queryRunner.query(PLATFORM_ADMIN_CAN_IMPERSONATE_MISSED_SQL)) as Array<{ count: number }>;
      missed = row ? Number(row.count) : undefined;
    } finally {
      await queryRunner.query('RESET ROLE');
    }
    const problems = platformAdminCanImpersonateProblems(state, missed);
    if (problems.length) throw new Error(`${this.name}: post-condition failed (rolled back):\n  ${problems.join('\n  ')}`);
  }

  public async down(): Promise<void> {
    throw new Error(PLATFORM_ADMIN_CAN_IMPERSONATE_DOWN_REFUSAL);
  }

  private async preflight(queryRunner: QueryRunner): Promise<void> {
    const [f] = (await queryRunner.query(BOOTSTRAP_IDENTITY_SQL)) as BootstrapIdentityFacts[];
    const problems = bootstrapIdentityProblems(f);
    if (f && !f.su && !f.can_set_secure) problems.push('cannot SET ROLE rab_secure_owner (owner of core.platform_admin; the backfill and the post-condition run as it)');
    if (problems.length) throw new Error(`${this.name}: refusing to run as ${f?.who ?? 'unknown'}: ${problems.join('; ')}.`);
  }
}
