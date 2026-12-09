import { MigrationInterface, QueryRunner } from 'typeorm';

import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { UPGRADE_SCOPE_SETTING } from '../upgrade-migration-ledger-sql';
import {
  ORGANISATION_STEP_DOWN_SQL,
  ORGANISATION_STEP_EXPECTED_STATE,
  ORGANISATION_STEP_GONE_SQL,
  ORGANISATION_STEP_PREFLIGHT_SQL,
  ORGANISATION_STEP_ROWS_SQL,
  ORGANISATION_STEP_STATE_SQL,
  ORGANISATION_STEP_UP_SQL,
} from '../upgrade-organisation-step-sql';

/**
 * §75 extension (owner decision 2026-12-09; DRAFT, owner SQL review FIRST): `core.upgrade_organisation_step`, the
 * per-organisation state of the upgrade runner's organisation commands, so one organisation's failure is held back on its
 * own and retried alone by the next start. The exact SQL and its reasoning live in ../upgrade-organisation-step-sql.ts.
 *
 * RLS in this same migration: organisation_id NOT NULL (FK to core.organisation), ENABLE + FORCE ROW LEVEL SECURITY, a
 * SELECT and an INSERT policy (the insert bound to the organisation, the upgrade scope and the migration lock) and a
 * RESTRICTIVE deny for crewflow / crewflow_app. Append-only like core.upgrade_migration.
 *
 * Self-check before commit: the exact owner / RLS / ACL / column / constraint / index / policy state, and
 * secureOwnerInvariantViolations() empty; anything else raises and rolls back. down() refuses while the table holds a row.
 */
export class UpgradeOrganisationStep1786724210000 implements MigrationInterface {
  name = 'UpgradeOrganisationStep1786724210000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.pinSearchPath(queryRunner);
    await this.preflight(queryRunner, 'up');
    for (const sql of ORGANISATION_STEP_UP_SQL) await queryRunner.query(sql);

    const [state] = (await queryRunner.query(ORGANISATION_STEP_STATE_SQL)) as Array<Record<string, unknown>>;
    const problems = Object.entries(ORGANISATION_STEP_EXPECTED_STATE)
      .filter(([key, expected]) => state?.[key] !== expected)
      .map(([key, expected]) => `${key}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(state?.[key])}`);
    if (problems.length) throw new Error(`${this.name}: unexpected state after create (rolled back):\n  ${problems.join('\n  ')}`);

    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.pinSearchPath(queryRunner);
    await this.preflight(queryRunner, 'down');
    // Retention: the per-organisation history has no delete path, so down() never drops it. The count runs through the
    // 'upgrade' read policy with no organisation bound (every row), then the scope is cleared again.
    await queryRunner.query(`SELECT pg_catalog.set_config('${UPGRADE_SCOPE_SETTING}', 'upgrade', true)`);
    const [{ n }] = (await queryRunner.query(ORGANISATION_STEP_ROWS_SQL)) as Array<{ n: number }>;
    await queryRunner.query(`SELECT pg_catalog.set_config('${UPGRADE_SCOPE_SETTING}', '', true)`);
    if (Number(n) !== 0) {
      throw new Error(`${this.name}: refusing down(): core.upgrade_organisation_step holds ${n} row(s), and the upgrade history is kept (no delete path). Nothing was dropped.`);
    }
    for (const sql of ORGANISATION_STEP_DOWN_SQL) await queryRunner.query(sql);
    const [row] = (await queryRunner.query(ORGANISATION_STEP_GONE_SQL)) as Array<{ gone: boolean }>;
    if (row?.gone !== true) throw new Error(`${this.name}: the table remains after down() (rolled back).`);
  }

  /** This transaction resolves names in pg_catalog only; every object named here is schema-qualified. */
  private async pinSearchPath(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
  }

  private async preflight(queryRunner: QueryRunner, direction: 'up' | 'down'): Promise<void> {
    const [f] = (await queryRunner.query(ORGANISATION_STEP_PREFLIGHT_SQL)) as Array<{
      who: string;
      su: boolean;
      can_act: boolean;
      secure_bad: boolean | null;
      legacy_roles: number;
      organisation: string | null;
      current_org: boolean;
      ledger: boolean;
      exists_already: boolean;
    }>;
    const problems: string[] = [];
    if (!f) problems.push('cannot read the connecting identity');
    else {
      if (!f.su && !f.can_act) problems.push('it cannot act as rab_secure_owner (migration identity required)');
      if (f.secure_bad !== false) problems.push('rab_secure_owner must exist and be NOLOGIN, NOSUPERUSER, NOBYPASSRLS');
      if (Number(f.legacy_roles) !== 2) problems.push('the roles crewflow and crewflow_app must exist');
      if (f.organisation !== 'rab_secure_owner:true') problems.push('core.organisation must exist, owned by rab_secure_owner with FORCE ROW LEVEL SECURITY');
      if (!f.current_org) problems.push('core.current_org() must exist');
      if (!f.ledger) problems.push('core.upgrade_migration must exist (UpgradeMigrationLedger1786721470000 first)');
      if (direction === 'up' && f.exists_already) problems.push('core.upgrade_organisation_step already exists');
      if (direction === 'down' && !f.exists_already) problems.push('core.upgrade_organisation_step does not exist');
    }
    if (problems.length) throw new Error(`${this.name}: refusing to run ${direction} as ${f?.who ?? 'unknown'}: ${problems.join('; ')}.`);
  }
}
