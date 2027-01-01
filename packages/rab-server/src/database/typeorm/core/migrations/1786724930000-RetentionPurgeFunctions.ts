import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';
import {
  RETENTION_CREWFLOW_FUNCTION_SQL,
  RETENTION_FUNCTION_FACTS_SQL,
  RETENTION_PURGE_DOWN_SQL,
  RETENTION_SECURE_OWNER_FUNCTION_SQL,
  RetentionFunctionFact,
  retentionFunctionProblems,
} from '../retention-purge-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';

/**
 * Phase D-1 retention N1-N4 (owner H15 periods, H49 "as listed" 2026-12-26: SQL-REVIEW §93.1-§93.3 + §102 A1 + A2; not A3).
 * Creates the six purge / count functions in core/retention-purge-sql.ts (frozen with this migration). Nothing is deleted
 * here: the daily retention job calls them. The code default of every mode is OFF (NOTIFICATION_RETENTION_MODE,
 * SESSION_RETENTION_MODE, LOGIN_HISTORY_RETENTION_MODE); production switches N1-N4 on through compose (owner 2027-01-01
 * 03:05 UTC: docker-compose.image.yml commits `purge` on rab-worker).
 *
 * SQL DEVIATION, APPROVED (SQL-REVIEW §120 A / H104 A): `LEAST(` instead of the originally approved `pg_catalog.least(` in
 * the N3 functions (LEAST is SQL syntax, not a function: that spelling fails with 42883 on first call).
 *
 * Ownership: the two notification functions are SECURITY INVOKER and owned by crewflow (the notification table owner), handed
 * over inside withCrewflowCoreCreate (Phase 0b); the four session / login-history functions are SECURITY DEFINER owned by
 * rab_secure_owner, the owner of every table they read or delete (user_session, refresh_token, login_history,
 * audit_ship_pending; login_handoff by cascade), so the R4 frozen list does not grow. PUBLIC has no EXECUTE on any of them;
 * crewflow_app (the Worker inherits it) does. Post-conditions: the facts in RETENTION_FUNCTIONS and the secure-owner invariants.
 */
export class RetentionPurgeFunctions1786724930000 implements MigrationInterface {
  name = 'RetentionPurgeFunctions1786724930000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await pinSearchPath(queryRunner);
    await preflight(queryRunner, this.name);
    const before = await facts(queryRunner);
    if (before.length) throw new Error(`${this.name}: retention functions already exist (${before.map((f) => f.signature).join(', ')}). Refusing.`);

    await withCrewflowCoreCreate(queryRunner, async () => {
      for (const sql of RETENTION_CREWFLOW_FUNCTION_SQL) await queryRunner.query(sql);
    });
    for (const sql of RETENTION_SECURE_OWNER_FUNCTION_SQL) await queryRunner.query(sql);

    const problems = retentionFunctionProblems(await facts(queryRunner));
    if (problems.length) throw new Error(`${this.name}: unexpected state after create (rolled back):\n  ${problems.join('\n  ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await pinSearchPath(queryRunner);
    await preflight(queryRunner, this.name);
    for (const sql of RETENTION_PURGE_DOWN_SQL) await queryRunner.query(sql);
    const left = await facts(queryRunner);
    if (left.length) throw new Error(`${this.name}: retention functions remain after down() (rolled back): ${left.map((f) => f.signature).join(', ')}`);
  }
}

async function facts(queryRunner: QueryRunner): Promise<RetentionFunctionFact[]> {
  return (await queryRunner.query(RETENTION_FUNCTION_FACTS_SQL)) as RetentionFunctionFact[];
}

/** Same as Phase 0b: this session resolves names in pg_catalog only; every object named here is core-qualified. */
async function pinSearchPath(queryRunner: QueryRunner): Promise<void> {
  await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
}

async function preflight(queryRunner: QueryRunner, name: string): Promise<void> {
  const [f] = (await queryRunner.query(BOOTSTRAP_IDENTITY_SQL)) as BootstrapIdentityFacts[];
  const problems = bootstrapIdentityProblems(f);
  if (problems.length) throw new Error(`${name}: refusing to run as ${f?.who ?? 'unknown'}: ${problems.join('; ')}.`);
}
