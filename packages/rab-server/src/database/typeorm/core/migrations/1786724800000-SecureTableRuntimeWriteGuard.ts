import { MigrationInterface, QueryRunner } from 'typeorm';

import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import {
  SECURE_TABLE_WRITE_GUARD_CHECK_SQL,
  SECURE_TABLE_WRITE_GUARD_DOWN_SQL,
  SECURE_TABLE_WRITE_GUARD_UP_SQL,
  SecureTableWriteGuardFacts,
  secureTableWriteGuardProblems,
} from '../secure-table-write-guard-sql';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';

/**
 * R-8 (SQL-REVIEW-DB-PRS §137, owner H141). PENDING OWNER: built only so CI can prove it; it does not merge before the
 * owner's yes.
 *
 * Why: the owner login `crewflow_owner` is a member of rab_secure_owner WITH INHERIT TRUE, so on core.login_history and
 * core.user_session only FORCE RLS stopped its direct UPDATE / DELETE: it got "0 rows", not a refusal. BUG-043 (#588)
 * removed the schema roles' grants but cannot touch inherited ownership. A statement-level BEFORE trigger, owned by
 * rab_secure_owner, now refuses (42501) for every role except rab_secure_owner itself and superusers, whatever the row
 * count (PAY-1b / MFA-SESS-1 pattern):
 *   - core.login_history: UPDATE, DELETE, TRUNCATE (every runtime write is an INSERT);
 *   - core.user_session: DELETE, TRUNCATE (UPDATE stays: revoke, last-seen, idle expiry; INSERT stays: sign-in).
 * Still allowed: the N3 / N4 definers (owned by rab_secure_owner) and the user / organisation delete cascades (PostgreSQL
 * runs referential actions as the referencing table's owner, rab_secure_owner).
 *
 * The SQL is §137's text byte for byte (../secure-table-write-guard-sql.ts), run as rab_secure_owner so the function and
 * the triggers belong to the secure owner (a crewflow-owned trigger function on a secure table would reopen channel 2).
 * Post-conditions (rolled back on any mismatch): §137's query and secureOwnerInvariantViolations().
 * down(): drops both triggers, then the function.
 *
 * Not production-approved (N1, production-migration-approval.ts).
 */
export class SecureTableRuntimeWriteGuard1786724800000 implements MigrationInterface {
  name = 'SecureTableRuntimeWriteGuard1786724800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await pinSearchPath(queryRunner);
    await this.preflight(queryRunner);
    await queryRunner.query('SET LOCAL ROLE rab_secure_owner');
    await queryRunner.query(SECURE_TABLE_WRITE_GUARD_UP_SQL);
    await queryRunner.query('RESET ROLE');
    const [facts] = (await queryRunner.query(SECURE_TABLE_WRITE_GUARD_CHECK_SQL)) as SecureTableWriteGuardFacts[];
    const problems = secureTableWriteGuardProblems(facts);
    problems.push(...(await secureOwnerInvariantViolations((sql) => queryRunner.query(sql))));
    if (problems.length) throw new Error(`${this.name}: post-condition failed (rolled back):\n  ${problems.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await pinSearchPath(queryRunner);
    await this.preflight(queryRunner);
    await queryRunner.query('SET LOCAL ROLE rab_secure_owner');
    for (const sql of SECURE_TABLE_WRITE_GUARD_DOWN_SQL) await queryRunner.query(sql);
    await queryRunner.query('RESET ROLE');
  }

  private async preflight(queryRunner: QueryRunner): Promise<void> {
    const [f] = (await queryRunner.query(BOOTSTRAP_IDENTITY_SQL)) as BootstrapIdentityFacts[];
    const problems = bootstrapIdentityProblems(f);
    if (f && !f.su && !f.can_set_secure) problems.push('cannot SET ROLE rab_secure_owner (the owner of both tables)');
    if (problems.length) throw new Error(`${this.name}: refusing to run as ${f?.who ?? 'unknown'}: ${problems.join('; ')}.`);
  }
}

/** Same as Phase 0b: this session resolves names in pg_catalog only; every object named here is core-qualified. */
async function pinSearchPath(queryRunner: QueryRunner): Promise<void> {
  await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
}
