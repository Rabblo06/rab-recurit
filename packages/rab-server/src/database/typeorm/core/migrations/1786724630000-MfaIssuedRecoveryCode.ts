import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';
import {
  MFA_ISSUED_RECOVERY_CODE_CREATE_SQL,
  MFA_ISSUED_RECOVERY_CODE_DOWN_SQL,
  MFA_ISSUED_RECOVERY_CODE_DOWN_UNFORCE_SQL,
  MFA_ISSUED_RECOVERY_CODE_OWNERSHIP_SQL,
  MFA_ISSUED_RECOVERY_CODE_PRECONDITION_SQL,
  MFA_ISSUED_RECOVERY_CODE_ROWS_SQL,
  MFA_ISSUED_RECOVERY_CODE_SECURITY_SQL,
  MFA_ISSUED_RECOVERY_CODE_STATE_SQL,
  MfaIssuedRecoveryCodeState,
  mfaIssuedRecoveryCodeStateProblems,
} from '../mfa-issued-recovery-code-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';

/**
 * Admin sign-in like Twenty, PR 4, row 5 (owner decision H68, 26 Dec 2026; SQL draft TW-5 revision 4, SQL-REVIEW §110;
 * index names H81 / §112): `core.mfa_issued_recovery_code`, a one-time recovery code the CEO of the member's organisation
 * or a platform administrator issues for a member who lost their authenticator (Twenty:
 * two-factor-authentication-recovery.service.ts, a 1-hour code; redeeming it turns the factor off and signs the member
 * out everywhere else).
 *
 * In THIS migration (CLAUDE.md): organisation_id, ENABLE + FORCE ROW LEVEL SECURITY, the tenant policy (USING + WITH
 * CHECK), a RESTRICTIVE INSERT policy (the issuer is the bound user), column grants (no DELETE / TRUNCATE: rows are kept),
 * and the owner-login grant-parity triggers (row UPDATE allow-list used_at / revoked_at; statement DELETE and TRUNCATE).
 * Every foreign key is RESTRICT; (user_id, organisation_id) is composite, so a member of another organisation is refused by
 * the database. Not read before authentication, so not on the NOT-FORCE list; tools/check-rls-coverage.ts finds it through
 * organisation_id.
 *
 * Self-check before commit (rolled back on any difference): §5.2 (owner, RLS, policies, triggers, grants, keys), then
 * secureOwnerInvariantViolations() empty. down() refuses while any row exists (retention).
 */
export class MfaIssuedRecoveryCode1786724630000 implements MigrationInterface {
  name = 'MfaIssuedRecoveryCode1786724630000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    this.assertInTransaction(queryRunner, 'up');
    const [pre] = (await queryRunner.query(MFA_ISSUED_RECOVERY_CODE_PRECONDITION_SQL)) as Array<{ guard: boolean; table_present: boolean }>;
    if (pre?.guard !== true) throw new Error(`${this.name}: refusing to run up: core.owner_login_grant_parity_guard() must exist (OwnerLoginGrantParityGuards1786721420000 first).`);
    if (pre.table_present) throw new Error(`${this.name}: refusing to run up: core.mfa_issued_recovery_code already exists.`);

    for (const sql of MFA_ISSUED_RECOVERY_CODE_CREATE_SQL) await queryRunner.query(sql);
    await withCrewflowCoreCreate(queryRunner, async () => {
      await queryRunner.query(MFA_ISSUED_RECOVERY_CODE_OWNERSHIP_SQL);
    });
    for (const sql of MFA_ISSUED_RECOVERY_CODE_SECURITY_SQL) await queryRunner.query(sql);

    const [state] = (await queryRunner.query(MFA_ISSUED_RECOVERY_CODE_STATE_SQL)) as MfaIssuedRecoveryCodeState[];
    const problems = mfaIssuedRecoveryCodeStateProblems(state);
    if (problems.length) throw new Error(`${this.name}: unexpected state after create (rolled back):\n  ${problems.join('\n  ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    this.assertInTransaction(queryRunner, 'down');
    // Retention: never drop issued-code evidence. The count needs NO FORCE (a migration binds no tenant); a refusal rolls back.
    await queryRunner.query(MFA_ISSUED_RECOVERY_CODE_DOWN_UNFORCE_SQL);
    const [{ n }] = (await queryRunner.query(MFA_ISSUED_RECOVERY_CODE_ROWS_SQL)) as Array<{ n: number }>;
    if (Number(n) !== 0) throw new Error(`${this.name}: refusing down(): core.mfa_issued_recovery_code holds ${n} row(s). Nothing was dropped.`);
    await queryRunner.query(MFA_ISSUED_RECOVERY_CODE_DOWN_SQL);
  }

  private assertInTransaction(queryRunner: QueryRunner, direction: 'up' | 'down'): void {
    if (!queryRunner.isTransactionActive) throw new Error(`${this.name}: refusing to run ${direction} outside a transaction.`);
  }
}
