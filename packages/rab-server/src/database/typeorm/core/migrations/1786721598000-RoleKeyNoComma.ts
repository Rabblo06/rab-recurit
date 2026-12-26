import { MigrationInterface, QueryRunner } from 'typeorm';

import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';

/**
 * Owner-requested hardening before #243 (SQL-REVIEW-DB-PRS §21 risk 2; blanket owner approval 2026-12-07 lists it as
 * "0.7.0 role.key comma CHECK"). NEW SQL: pasted in the SQL review with its head SHA.
 *
 * Why: the session GUC `rab.role` is the caller's role KEYS joined with ',' (`AuthContext.role = security.roles.join(',')`).
 * StaffShiftTeamMultiRole1786721600000 (#243, structure level 24) widens RLS policy `staff_profile_shift_team_select` from
 * `rab.role = 'staff'` to `'staff' = ANY (string_to_array(rab.role, ','))`. That membership test is sound only while no
 * single role key can contain a comma: a key such as `custom_x,staff` would split into an element `staff` and admit its
 * holder through the policy. Today only the application prevents that (RoleService keys custom roles `custom_` + a
 * `[a-z0-9_]` slug; system keys are constants). This puts the rule in the database, for every writer.
 *
 * up(), in ONE transaction (runs before 1786721600000 by timestamp, so the policy never widens without it):
 *   1. identity check (the migration identity, as every 0.7.0 migration);
 *   2. state: the constraint is absent, or already exactly ours and validated (a re-run: nothing is done); anything else
 *      refuses (nothing changed);
 *   3. ADD CONSTRAINT ... NOT VALID: enforced for every new or updated row from here on, existing rows not yet read;
 *   4. PREFLIGHT = VALIDATE CONSTRAINT: reads every existing row of core.role. Constraint validation is not subject to RLS,
 *      so it sees all organisations' rows; a `SELECT count(*)` would not: core.role has FORCE RLS and the migrator is
 *      NOBYPASSRLS, so with no tenant bound such a count reads 0 and would pass a violating database (the #353 down()
 *      finding). A NOT VALID constraint never scans existing rows, so a 23514 here can only mean an EXISTING row has a
 *      comma: the migration then refuses with a named message and the whole transaction rolls back (nothing changed);
 *   5. the end state is re-read (present, validated, exact definition), then the secure-owner invariants.
 * Lock: ACCESS EXCLUSIVE on core.role (a small table: system roles + custom roles) until commit. The FIRST statement of
 * the transaction (up and down) is `set_config('lock_timeout', '5s', true)`: if a long transaction holds any lock on
 * core.role, the ALTER gives up after 5 s (55P03, rolled back, nothing changed) instead of queueing an ACCESS EXCLUSIVE
 * request that every later reader of core.role (each authenticated request resolves roles) would queue behind.
 * Not changed: RLS, FORCE, policies, grants, ownership, triggers (`role_identity_immutable` already freezes a role's key
 * after insert, so the CHECK is only ever exercised on INSERT).
 *
 * down(): DROP CONSTRAINT IF EXISTS (same identity check). It refuses while StaffShiftTeamMultiRole1786721600000 is applied,
 * because removing the CHECK under the widened policy is exactly the gap this closes.
 */
export const ROLE_KEY_NO_COMMA_CONSTRAINT = 'role_key_no_comma';
/** Transaction-local (is_local = true): reset at COMMIT/ROLLBACK, never leaks to the migrator's later statements. */
export const ROLE_KEY_NO_COMMA_LOCK_TIMEOUT_SQL = `SELECT pg_catalog.set_config('lock_timeout', '5s', true)`;
export const ROLE_KEY_NO_COMMA_ADD_SQL = `ALTER TABLE core.role ADD CONSTRAINT role_key_no_comma CHECK (pg_catalog.strpos(key, ',') = 0) NOT VALID`;
export const ROLE_KEY_NO_COMMA_VALIDATE_SQL = `ALTER TABLE core.role VALIDATE CONSTRAINT role_key_no_comma`;
export const ROLE_KEY_NO_COMMA_DROP_SQL = `ALTER TABLE core.role DROP CONSTRAINT IF EXISTS role_key_no_comma`;
/** pg_get_constraintdef of the constraint as PostgreSQL 16/17/18 deparse it. */
export const ROLE_KEY_NO_COMMA_DEFINITION = `CHECK ((strpos(key, ','::text) = 0))`;
export const ROLE_KEY_NO_COMMA_STATE_SQL = `SELECT k.convalidated AS validated, pg_catalog.pg_get_constraintdef(k.oid) AS def
  FROM pg_catalog.pg_constraint k
 WHERE k.conrelid = 'core.role'::pg_catalog.regclass AND k.conname = 'role_key_no_comma' AND k.contype = 'c'`;

interface RoleKeyConstraintRow {
  validated: boolean;
  def: string;
}

export class RoleKeyNoComma1786721598000 implements MigrationInterface {
  name = 'RoleKeyNoComma1786721598000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.inTransaction(queryRunner, async () => {
      const before = (await queryRunner.query(ROLE_KEY_NO_COMMA_STATE_SQL)) as RoleKeyConstraintRow[];
      if (before.length === 1 && before[0].validated && before[0].def === ROLE_KEY_NO_COMMA_DEFINITION) return; // re-run
      if (before.length) {
        throw new Error(`${this.name}: refusing: core.role already has a ${ROLE_KEY_NO_COMMA_CONSTRAINT} constraint that is not the expected one (nothing changed)`);
      }
      await queryRunner.query(ROLE_KEY_NO_COMMA_ADD_SQL);
      try {
        await queryRunner.query(ROLE_KEY_NO_COMMA_VALIDATE_SQL);
      } catch (error) {
        if ((error as { code?: string }).code === '23514') {
          throw new Error(
            `${this.name}: refusing: at least one existing core.role key contains a comma. Such a key would be split by ` +
              `the comma-joined rab.role and could satisfy a role-membership policy. Review those roles (as a superuser: ` +
              `SELECT id, organisation_id, key FROM core.role WHERE strpos(key, ',') > 0) before applying (rolled back, nothing changed).`,
          );
        }
        throw error;
      }
      const after = (await queryRunner.query(ROLE_KEY_NO_COMMA_STATE_SQL)) as RoleKeyConstraintRow[];
      if (after.length !== 1 || !after[0].validated || after[0].def !== ROLE_KEY_NO_COMMA_DEFINITION) {
        throw new Error(`${this.name}: unexpected ${ROLE_KEY_NO_COMMA_CONSTRAINT} after the change: ${JSON.stringify(after)} (rolled back)`);
      }
    });
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.inTransaction(queryRunner, async () => {
      const [{ widened }] = (await queryRunner.query(
        `SELECT EXISTS (SELECT 1 FROM core.migrations WHERE name = 'StaffShiftTeamMultiRole1786721600000') AS widened`,
      )) as Array<{ widened: boolean }>;
      if (widened) {
        throw new Error(`${this.name}: refusing: StaffShiftTeamMultiRole1786721600000 is applied; revert it first (nothing changed)`);
      }
      await queryRunner.query(ROLE_KEY_NO_COMMA_DROP_SQL);
    });
  }

  private async inTransaction(queryRunner: QueryRunner, body: () => Promise<void>): Promise<void> {
    const outer = queryRunner.isTransactionActive;
    if (!outer) await queryRunner.query('BEGIN');
    try {
      await queryRunner.query(ROLE_KEY_NO_COMMA_LOCK_TIMEOUT_SQL);
      await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
      const [f] = (await queryRunner.query(BOOTSTRAP_IDENTITY_SQL)) as BootstrapIdentityFacts[];
      const problems = bootstrapIdentityProblems(f);
      if (problems.length) throw new Error(`${this.name}: refusing to run as ${f?.who ?? 'unknown'}: ${problems.join('; ')}.`);
      await body();
      const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
      if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
      if (!outer) await queryRunner.query('COMMIT');
    } catch (error) {
      if (!outer) await queryRunner.query('ROLLBACK');
      throw error;
    }
  }
}
