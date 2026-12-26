import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import {
  SHIFT_PARTY_STAFF_ROLE_DOWN_SQL,
  SHIFT_PARTY_STAFF_ROLE_DOWN_UNFORCE_SQL,
  SHIFT_PARTY_STAFF_ROLE_OWNERSHIP_SQL,
  SHIFT_PARTY_STAFF_ROLE_PREFLIGHT_SQL,
  SHIFT_PARTY_STAFF_ROLE_ROWS_SQL,
  SHIFT_PARTY_STAFF_ROLE_SECURITY_SQL,
  SHIFT_PARTY_STAFF_ROLE_STATE_SQL,
  SHIFT_PARTY_STAFF_ROLE_TABLE_SQL,
  ShiftPartyStaffRoleTableState,
  shiftPartyStaffRoleStateProblems,
} from '../shift-party-staff-role-sql';

/**
 * DRAFT — NEW SQL, owner SQL review FIRST; run only on throwaway databases until approved. Venue Manager staffing requests
 * (owner handoff 2026-12-03): core.shift_party (a request's party name) and core.shift_staff_role (a requested person's own
 * job role when it differs from the shift's), each with ENABLE + FORCE ROW LEVEL SECURITY, its tenant policies (INSERT also
 * created_by = the caller), grants and owner-login guard triggers in THIS migration (CLAUDE.md). Exact SQL and reasoning,
 * including why these are core tables and not workspace columns (no workspace structure level): ../shift-party-staff-role-sql.ts.
 *
 * Supersedes the owner's local-only RequestPartyAndAssignmentRoles1786730000000 (three core columns, never merged). It
 * deliberately does NOT reuse that name: a database that already recorded it would skip this migration and run without
 * these tables. Such a local database first reverts 1786730000000 with the checkout that has it (its down() drops the three
 * columns), then applies this; until then the schema-compatibility gate keeps refusing to start (fail closed).
 *
 * Neither table is read before authentication, so neither takes the NOT-FORCE exception. tools/check-rls-coverage.ts finds
 * both through organisation_id. Self-check before commit (rolled back on any difference): owner, RLS, ACL, column ACL,
 * policies and triggers, then secureOwnerInvariantViolations() empty. down() refuses while either table holds a row.
 */
export class ShiftPartyAndStaffRole1786722410000 implements MigrationInterface {
  name = 'ShiftPartyAndStaffRole1786722410000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    this.assertInTransaction(queryRunner, 'up');
    await this.pinSearchPath(queryRunner);
    await this.preflight(queryRunner, 'up');
    for (const sql of SHIFT_PARTY_STAFF_ROLE_TABLE_SQL) await queryRunner.query(sql);
    for (const sql of SHIFT_PARTY_STAFF_ROLE_SECURITY_SQL) await queryRunner.query(sql);
    await withCrewflowCoreCreate(queryRunner, async () => {
      for (const sql of SHIFT_PARTY_STAFF_ROLE_OWNERSHIP_SQL) await queryRunner.query(sql);
    });

    const state = (await queryRunner.query(SHIFT_PARTY_STAFF_ROLE_STATE_SQL)) as ShiftPartyStaffRoleTableState[];
    const problems = shiftPartyStaffRoleStateProblems(state);
    if (problems.length) throw new Error(`${this.name}: unexpected state after create (rolled back):\n  ${problems.join('\n  ')}`);

    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    this.assertInTransaction(queryRunner, 'down');
    await this.pinSearchPath(queryRunner);
    await this.preflight(queryRunner, 'down');
    // Retention: never drop a recorded party name or role. The count needs NO FORCE (a migration binds no tenant); a refusal
    // rolls back, FORCE included.
    for (const sql of SHIFT_PARTY_STAFF_ROLE_DOWN_UNFORCE_SQL) await queryRunner.query(sql);
    const [{ n }] = (await queryRunner.query(SHIFT_PARTY_STAFF_ROLE_ROWS_SQL)) as Array<{ n: number }>;
    if (Number(n) !== 0) {
      throw new Error(`${this.name}: refusing down(): core.shift_party / core.shift_staff_role hold ${n} row(s). Nothing was dropped.`);
    }
    for (const sql of SHIFT_PARTY_STAFF_ROLE_DOWN_SQL) await queryRunner.query(sql);
  }

  /** Every statement (the set_config(..., true) pin, NO FORCE in down(), the post-condition) relies on ONE transaction. */
  private assertInTransaction(queryRunner: QueryRunner, direction: 'up' | 'down'): void {
    if (!queryRunner.isTransactionActive) {
      throw new Error(`${this.name}: refusing to run ${direction} outside a transaction (transaction = false is never allowed here).`);
    }
  }

  /** Same as Phase 0b: this transaction resolves names in pg_catalog only; every object named here is schema-qualified. */
  private async pinSearchPath(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
  }

  private async preflight(queryRunner: QueryRunner, direction: 'up' | 'down'): Promise<void> {
    const [f] = (await queryRunner.query(SHIFT_PARTY_STAFF_ROLE_PREFLIGHT_SQL)) as Array<{
      tables_present: number;
      parity_guard: boolean;
      tenant_functions: boolean;
      workspace_key: boolean;
      roles: number;
    }>;
    const problems: string[] = [];
    if (!f) problems.push('cannot read the catalog');
    else {
      if (Number(f.roles) !== 2) problems.push('the roles crewflow and crewflow_app must exist');
      if (!f.parity_guard) problems.push('core.owner_login_grant_parity_guard() must exist (OwnerLoginGrantParityGuards1786721420000 first)');
      if (!f.tenant_functions) problems.push('core.current_org(), core.current_workspace() and core.current_uid() must exist');
      if (!f.workspace_key) problems.push('core.manager_workspace must have a UNIQUE (id, organisation_id) key (the tenant FK target)');
      if (direction === 'up' && Number(f.tables_present) !== 0) problems.push('core.shift_party or core.shift_staff_role already exists');
      if (direction === 'down' && Number(f.tables_present) !== 2) problems.push('core.shift_party and core.shift_staff_role must both exist');
    }
    if (problems.length) throw new Error(`${this.name}: refusing to run ${direction}: ${problems.join('; ')}.`);
  }
}
