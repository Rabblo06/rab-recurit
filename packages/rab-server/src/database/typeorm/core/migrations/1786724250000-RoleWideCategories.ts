import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';
import {
  EFFECTIVE_PERMISSION_KEYS_FUNCTION_SQL,
  EFFECTIVE_PERMISSION_KEYS_GRANTS_SQL,
  ROLE_WIDE_CATALOGUE_SQL,
  ROLE_WIDE_DOWN_SQL,
  ROLE_WIDE_EXPECTED_CATEGORISED,
  ROLE_WIDE_GUARD_FUNCTION_SQL,
  ROLE_WIDE_GUARD_GRANTS_AND_TRIGGER_SQL,
  ROLE_WIDE_LOCK_TIMEOUT_SQL,
  ROLE_WIDE_ROLE_SQL,
  ROLE_WIDE_STATE_SQL,
} from '../role-wide-categories-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';

/**
 * Owner decision 2026-12-09 (§76a, SQL approved verbatim): role-wide permission categories for the organisation-level
 * system `ceo` role, a re-implementation of the idea behind Twenty's role-wide flags (nothing copied).
 *
 * up(), in ONE transaction:
 *   0. `lock_timeout` 5 s FIRST (ACCESS EXCLUSIVE on core.permission and core.role, which every authenticated request
 *      reads: behind a long transaction the ALTER gives up, 55P03, rolled back, instead of queueing every later request);
 *   1. core.permission.role_wide_category + three CHECKs; settings.view = settings, ai.use / ai.agents.manage = ai.
 *      ai.settings is NOT role-wide (Q3: AI spend is money); the CHECK refuses it and any future AI spend key;
 *   2. core.role.role_wide_categories + two CHECKs (CEO system role only). Existing rows get the DDL default '{}': this
 *      migration changes no existing role (owner rule Q5: flagging existing CEO roles is the per-organisation upgrade
 *      command FlagCeoRoleWideCategories, 0.8.0);
 *   3. core.role_wide_categories_guard() + trigger: new CEO roles get {settings, ai}; only `crewflow` may change the column
 *      (the runtime login, crewflow_app or the owner login crewflow_owner, is refused); +1 permission_version per change;
 *   4. core.effective_permission_keys(uuid): the single definition of effective permissions (SECURITY INVOKER), called by
 *      PermissionsService and the request security snapshot.
 * Then the post-condition (exactly the three approved keys categorised, both functions and the trigger present) and the
 * secure-owner invariants. Functions are created inside withCrewflowCoreCreate (crewflow holds no CREATE on core after
 * Phase 0b) and owned by crewflow.
 *
 * No RLS policy changes: the only permission key any policy or SQL function checks by literal is `manager.manage`, which the
 * CHECK can never categorise (role-wide-categories posture test, T12).
 *
 * down(): the same identity and lock rules; drops the function, trigger and both columns (no loop over roles: dropping the
 * column removes the flags). Roll back the code first.
 */
export class RoleWideCategories1786724250000 implements MigrationInterface {
  name = 'RoleWideCategories1786724250000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.inTransaction(queryRunner, async () => {
      for (const sql of ROLE_WIDE_CATALOGUE_SQL) await queryRunner.query(sql);
      for (const sql of ROLE_WIDE_ROLE_SQL) await queryRunner.query(sql);
      await withCrewflowCoreCreate(queryRunner, async () => {
        await queryRunner.query(ROLE_WIDE_GUARD_FUNCTION_SQL);
        await queryRunner.query(EFFECTIVE_PERMISSION_KEYS_FUNCTION_SQL);
        for (const sql of ROLE_WIDE_GUARD_GRANTS_AND_TRIGGER_SQL) await queryRunner.query(sql);
        for (const sql of EFFECTIVE_PERMISSION_KEYS_GRANTS_SQL) await queryRunner.query(sql);
      });
      const [state] = (await queryRunner.query(ROLE_WIDE_STATE_SQL)) as Array<{
        categorised: string | null;
        has_effective: boolean;
        has_guard: boolean;
        has_trigger: boolean;
      }>;
      if (state?.categorised !== ROLE_WIDE_EXPECTED_CATEGORISED || !state.has_effective || !state.has_guard || !state.has_trigger) {
        throw new Error(`${this.name}: post-condition failed ${JSON.stringify(state)} (rolled back)`);
      }
    });
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.inTransaction(queryRunner, async () => {
      for (const sql of ROLE_WIDE_DOWN_SQL) await queryRunner.query(sql);
    });
  }

  private async inTransaction(queryRunner: QueryRunner, body: () => Promise<void>): Promise<void> {
    const outer = queryRunner.isTransactionActive;
    if (!outer) await queryRunner.query('BEGIN');
    try {
      await queryRunner.query(ROLE_WIDE_LOCK_TIMEOUT_SQL);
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
