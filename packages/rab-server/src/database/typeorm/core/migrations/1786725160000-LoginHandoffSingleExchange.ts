import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  LOGIN_HANDOFF_SINGLE_EXCHANGE_DOWN_SQL,
  LOGIN_HANDOFF_SINGLE_EXCHANGE_STATE_SQL,
  LOGIN_HANDOFF_SINGLE_EXCHANGE_UP_SQL,
  LoginHandoffSingleExchangeState,
  loginHandoffSingleExchangeProblems,
} from '../login-handoff-single-exchange-sql';

/**
 * Item 16 (owner approval 2 Jan 05:30): one exchange per source session. `core.login_handoff_consume` ends the source
 * session in the same transaction that burns the token, so parallel exchanges of hand-overs minted from one session yield
 * exactly one new session. SQL and design: ../login-handoff-single-exchange-sql.ts. One CREATE OR REPLACE FUNCTION and
 * nothing else: no RLS, FORCE, policy, grant or owner change, no new object, no data deleted. up() and down() read the
 * function's owner, SECURITY DEFINER, volatility, search_path and ACL before and after, and roll back on any difference.
 *
 * Must run as the migration identity that is a member of rab_secure_owner (the owner of the function), as
 * LoginHandoffFifteenMinutes1786724590000 does.
 */
export class LoginHandoffSingleExchange1786725160000 implements MigrationInterface {
  name = 'LoginHandoffSingleExchange1786725160000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.replace(queryRunner, LOGIN_HANDOFF_SINGLE_EXCHANGE_UP_SQL, true);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.replace(queryRunner, LOGIN_HANDOFF_SINGLE_EXCHANGE_DOWN_SQL, false);
  }

  private async replace(queryRunner: QueryRunner, sql: string, endsSourceSession: boolean): Promise<void> {
    const [{ ok }] = await queryRunner.query(`SELECT pg_has_role(current_user, 'rab_secure_owner', 'USAGE') AS ok`);
    if (!ok) throw new Error(`${this.name} must run as a member of rab_secure_owner (the owner of core.login_handoff_consume)`);
    const [before] = (await queryRunner.query(LOGIN_HANDOFF_SINGLE_EXCHANGE_STATE_SQL)) as LoginHandoffSingleExchangeState[];
    await queryRunner.query(sql);
    const [after] = (await queryRunner.query(LOGIN_HANDOFF_SINGLE_EXCHANGE_STATE_SQL)) as LoginHandoffSingleExchangeState[];
    const problems = loginHandoffSingleExchangeProblems(before!, after!, endsSourceSession);
    if (problems.length) throw new Error(`${this.name}: ${problems.join('; ')} (rolled back)`);
  }
}
