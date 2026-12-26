import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  LOGIN_HANDOFF_FIFTEEN_MINUTES_DOWN_SQL,
  LOGIN_HANDOFF_FIFTEEN_MINUTES_STATE_SQL,
  LOGIN_HANDOFF_FIFTEEN_MINUTES_UP_SQL,
  LOGIN_HANDOFF_ROWS_OVER_ORIGINAL_CEILING_SQL,
  LoginHandoffFifteenMinutesState,
  loginHandoffLifetimeProblems,
} from '../login-handoff-fifteen-minutes-sql';

/**
 * Owner decision H65 / SQL draft TW-9 (SQL-REVIEW §115, H85): the cross-host login handoff lives up to 15 minutes, one
 * use, like Twenty's login token. SQL and design: ../login-handoff-fifteen-minutes-sql.ts. Nothing else changes: no RLS,
 * FORCE, policy or grant change, no new object, no data deleted.
 *
 * Must run as the migration identity that is a member of rab_secure_owner (the owner of the table and the function), as
 * MfaHandoffFollowups1786719980000 does. down() refuses while a handoff longer than 60 s exists, instead of deleting it.
 */
export class LoginHandoffFifteenMinutes1786724640000 implements MigrationInterface {
  name = 'LoginHandoffFifteenMinutes1786724640000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.assertSecureOwnerMember(queryRunner);
    await queryRunner.query(LOGIN_HANDOFF_FIFTEEN_MINUTES_UP_SQL);
    await this.assertState(queryRunner, '00:15:00');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.assertSecureOwnerMember(queryRunner);
    // core.login_handoff is FORCE: only rab_secure_owner itself (its definer policy) sees every row.
    await queryRunner.query('SET LOCAL ROLE rab_secure_owner');
    const [{ n }] = await queryRunner.query(LOGIN_HANDOFF_ROWS_OVER_ORIGINAL_CEILING_SQL);
    await queryRunner.query('RESET ROLE');
    if (n > 0) {
      throw new Error(`${this.name}.down: ${n} login handoff(s) live longer than 60 s; refusing (wait up to 15 minutes, nothing is deleted)`);
    }
    await queryRunner.query(LOGIN_HANDOFF_FIFTEEN_MINUTES_DOWN_SQL);
    await this.assertState(queryRunner, '00:01:00');
  }

  private async assertSecureOwnerMember(queryRunner: QueryRunner): Promise<void> {
    const [{ ok }] = await queryRunner.query(`SELECT pg_has_role(current_user, 'rab_secure_owner', 'USAGE') AS ok`);
    if (!ok) throw new Error(`${this.name} must run as a member of rab_secure_owner (the owner of core.login_handoff)`);
  }

  private async assertState(queryRunner: QueryRunner, ceiling: '00:15:00' | '00:01:00'): Promise<void> {
    const [state] = (await queryRunner.query(LOGIN_HANDOFF_FIFTEEN_MINUTES_STATE_SQL)) as LoginHandoffFifteenMinutesState[];
    const problems = loginHandoffLifetimeProblems(state!, ceiling);
    if (problems.length) throw new Error(`${this.name}: ${problems.join('; ')} (rolled back)`);
  }
}
