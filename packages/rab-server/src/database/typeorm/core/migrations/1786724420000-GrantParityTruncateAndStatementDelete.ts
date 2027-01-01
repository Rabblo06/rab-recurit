import { MigrationInterface, QueryRunner } from 'typeorm';

import { GRANT_PARITY_FACTS_SQL, GRANT_PARITY_ORDER_SQL, GrantParityFacts } from '../grant-parity-guard-sql';
import {
  BUG023_CHECKED_TRIGGERS,
  BUG023_DOWN_SQL,
  BUG023_SELF_CHECK_SQL,
  BUG023_TRUNCATE_TABLES,
  Bug023TriggerRow,
  bug023SelfCheckProblems,
  bug023UpSql,
} from '../grant-parity-truncate-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';

/**
 * BUG-023 (SQL-REVIEW §106; owner answer A6 / H60, 2026-12-26: Parts A + B + C approved; THREAT-MODEL "BUG-023"):
 *
 * - Part A: core.report_export's grant-parity DELETE guard becomes FOR EACH STATEMENT (same name), plus a TRUNCATE guard.
 *   Under FORCE RLS a row-level BEFORE DELETE trigger fires only for rows the policies show, and report_export has no DELETE
 *   policy: the owner login's DELETE "succeeded" on 0 rows where crewflow_app got 42501. Per statement it is 42501 too.
 * - Part B: TRUNCATE guards on 13 generator tables (their DELETE guards are already per statement).
 * - Part C: TRUNCATE guards on the 15 AI tables (reverses AI-1's accepted "Not covered: TRUNCATE").
 *
 * RLS never filters TRUNCATE: before this, one TRUNCATE by the owner login emptied a table for every tenant. Every trigger
 * calls the existing core.owner_login_grant_parity_guard() (crewflow, rab_secure_owner and a superuser pass; any other role
 * 42501). No new function, grant, policy or RLS change; no runtime code path TRUNCATEs or DELETEs these tables as the owner
 * login. Exact SQL: grant-parity-truncate-sql.ts (pinned by grant-parity-truncate-sql.spec.ts).
 *
 * up(): pin search_path; CF-41 bootstrap identity; the guard function exists; the facts (read-only) build the DDL, which
 * refuses before anything runs when a table no longer matches the reviewed list; the DDL; the self-check (every trigger
 * exactly once, enabled, statement level, the guard, no args); GRANT_PARITY_ORDER_SQL returns no row; the secure-owner
 * invariants hold. Any failure throws and the migration's transaction rolls back.
 *
 * down(): exactly ReportExport1786723410000's state again: the 29 TRUNCATE guards dropped, report_export's DELETE guard back to
 * FOR EACH ROW.
 *
 * Locks: DROP / CREATE TRIGGER take ACCESS EXCLUSIVE / SHARE ROW EXCLUSIVE on each table for the length of this one
 * transaction; the tables are small.
 */
export class GrantParityTruncateAndStatementDelete1786724420000 implements MigrationInterface {
  name = 'GrantParityTruncateAndStatementDelete1786724420000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await pinSearchPath(queryRunner);
    await this.preflight(queryRunner);
    const [{ guard }] = (await queryRunner.query(`SELECT pg_catalog.to_regprocedure('core.owner_login_grant_parity_guard()') IS NOT NULL AS guard`)) as Array<{ guard: boolean }>;
    if (!guard) throw new Error(`${this.name}: core.owner_login_grant_parity_guard() is missing (nothing changed)`);
    const facts = (await queryRunner.query(GRANT_PARITY_FACTS_SQL, [[...BUG023_TRUNCATE_TABLES]])) as GrantParityFacts[];
    let ddl: string[];
    try {
      ddl = bug023UpSql(facts);
    } catch (error) {
      throw new Error(`${this.name}: ${(error as Error).message} (nothing changed)`);
    }
    for (const sql of ddl) await queryRunner.query(sql);

    const rows = (await queryRunner.query(BUG023_SELF_CHECK_SQL, [[...BUG023_CHECKED_TRIGGERS]])) as Bug023TriggerRow[];
    const problems = bug023SelfCheckProblems(rows);
    if (problems.length) throw new Error(`${this.name}: self-check failed (rolled back):\n  ${problems.join('\n  ')}`);
    const earlier = (await queryRunner.query(GRANT_PARITY_ORDER_SQL)) as Array<{ tbl: string; guard: string; earlier: string }>;
    if (earlier.length) {
      const lines = earlier.map((e) => `core.${e.tbl}: ${e.earlier} fires before ${e.guard}`);
      throw new Error(`${this.name}: a BEFORE UPDATE row trigger fires before the grant-parity guard (rolled back):\n  ${lines.join('\n  ')}`);
    }
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await pinSearchPath(queryRunner);
    await this.preflight(queryRunner);
    for (const sql of BUG023_DOWN_SQL) await queryRunner.query(sql);
  }

  private async preflight(queryRunner: QueryRunner): Promise<void> {
    const [f] = (await queryRunner.query(BOOTSTRAP_IDENTITY_SQL)) as BootstrapIdentityFacts[];
    const problems = bootstrapIdentityProblems(f);
    if (problems.length) throw new Error(`${this.name}: refusing to run as ${f?.who ?? 'unknown'}: ${problems.join('; ')}.`);
  }
}

/** Same as Phase 0b: this session resolves names in pg_catalog only; every object named here is core-qualified. */
async function pinSearchPath(queryRunner: QueryRunner): Promise<void> {
  await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
}
