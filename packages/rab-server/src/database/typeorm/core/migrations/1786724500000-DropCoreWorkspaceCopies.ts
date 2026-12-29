import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  DROP_COPIES_CORE_STATEMENT_POINTERS_SQL,
  DROP_COPIES_DROP_CHECKPOINT_SQL,
  DROP_COPIES_DROP_CREWFLOW_FUNCTIONS_SQL,
  DROP_COPIES_DROP_SECURE_FUNCTIONS_SQL,
  DROP_COPIES_DROP_TABLES_SQL,
  DROP_COPIES_END_STATE_SQL,
  DROP_COPIES_LOCK_SQL,
  DROP_COPIES_LOCK_TIMEOUT_SQL,
  DROP_COPIES_NO_FORCE_SQL,
  DROP_COPIES_ACTIVATED_SQL,
  DROP_COPIES_NON_EMPTY_SQL,
  DROP_COPIES_UNVERIFIED_ORGS_SQL,
  DROP_COPIES_WOULD_BE_LOST_SQL,
  DropCopiesEndState,
  dropCopiesEndStateProblems,
  PRE_HWS_DATA_REFUSAL,
} from '../drop-core-workspace-copies-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';

/**
 * §84 C5 (owner-approved 2026-12-12; SQL logged as §84a): drops the 23 old core copies of the workspace-scoped staffing
 * tables, the nine 0.7.0 cutover functions that only read or fenced them, and core.hws_backfill_checkpoint. The SQL and its
 * reasoning live in ../drop-core-workspace-copies-sql.ts.
 *
 * Refuses (throws, the whole transaction rolls back, NO FORCE included) when any of the 23 holds a row that a verified 0.7.0
 * cutover did not cover (owner's rule (b), 2026-12-12) — exactly PRE_HWS_DATA_REFUSAL ("this database still holds pre-HWS data; upgrading from 0.6.0 or 0.7.0 is not supported: start from a fresh install", H171) — or while a statement pointer still names a core row (R4). down() refuses unconditionally.
 *
 * Identity: the CF-41 bootstrap identity (the owner login, or a superuser on a disposable cluster), able to act as crewflow
 * and to SET ROLE rab_secure_owner.
 */
export class DropCoreWorkspaceCopies1786724500000 implements MigrationInterface {
  name = 'DropCoreWorkspaceCopies1786724500000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    this.assertInTransaction(queryRunner);
    await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
    await this.preflight(queryRunner);
    await queryRunner.query(DROP_COPIES_LOCK_TIMEOUT_SQL);

    // U1 freeze, U2 let the owner see every row.
    await queryRunner.query(DROP_COPIES_LOCK_SQL);
    for (const sql of DROP_COPIES_NO_FORCE_SQL) await queryRunner.query(sql);

    // U3 (owner's rule (b)): refuse rows a verified cutover did not cover. Rows present without the 0.7.0
    // activation, or any row outside a verified workspace (user_note: outside a fully verified organisation), refuses.
    await queryRunner.query('SET LOCAL ROLE rab_secure_owner');
    const unverifiedOrgs = ((await queryRunner.query(DROP_COPIES_UNVERIFIED_ORGS_SQL)) as Array<{ organisation_id: string }>).map((r) => r.organisation_id);
    await queryRunner.query('RESET ROLE');
    await queryRunner.query('SET LOCAL ROLE crewflow');
    const nonEmpty = (await queryRunner.query(DROP_COPIES_NON_EMPTY_SQL)) as Array<{ tbl: string }>;
    const lost = (await queryRunner.query(DROP_COPIES_WOULD_BE_LOST_SQL, [unverifiedOrgs])) as Array<{ tbl: string; n: string }>;
    const [{ activated }] = (await queryRunner.query(DROP_COPIES_ACTIVATED_SQL)) as Array<{ activated: boolean }>;
    await queryRunner.query('RESET ROLE');
    if ((nonEmpty.length && activated !== true) || lost.length) throw new Error(PRE_HWS_DATA_REFUSAL);

    // U4 (R4) no statement pointer may still name a core source row.
    await queryRunner.query('SET LOCAL ROLE rab_secure_owner');
    const [{ n: corePointers }] = (await queryRunner.query(DROP_COPIES_CORE_STATEMENT_POINTERS_SQL)) as Array<{ n: number }>;
    await queryRunner.query('RESET ROLE');
    if (Number(corePointers) !== 0) {
      throw new Error(`${this.name}: refusing: core.worker_dispatch_pointer holds ${corePointers} statement pointer(s) to core rows. Nothing was dropped.`);
    }

    // U5 the copies, U6 the cutover machinery that only read or fenced them, and the backfill checkpoint.
    await queryRunner.query(DROP_COPIES_DROP_TABLES_SQL);
    for (const sql of DROP_COPIES_DROP_CREWFLOW_FUNCTIONS_SQL) await queryRunner.query(sql);
    await queryRunner.query('SET LOCAL ROLE rab_secure_owner');
    for (const sql of DROP_COPIES_DROP_SECURE_FUNCTIONS_SQL) await queryRunner.query(sql);
    await queryRunner.query('RESET ROLE');
    await queryRunner.query(DROP_COPIES_DROP_CHECKPOINT_SQL);

    // U7 self-check.
    const [state] = (await queryRunner.query(DROP_COPIES_END_STATE_SQL)) as DropCopiesEndState[];
    const problems = dropCopiesEndStateProblems(state);
    if (problems.length) throw new Error(`${this.name}: self-check failed (rolled back):\n  ${problems.join('\n  ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(): Promise<void> {
    throw new Error(
      `${this.name} is irreversible: the 23 core copies and their data are gone. Restore the pre-upgrade backup to go back; the workspace schemas hold the live data.`,
    );
  }

  private assertInTransaction(queryRunner: QueryRunner): void {
    if (!queryRunner.isTransactionActive) throw new Error(`${this.name}: must run inside the migration transaction (transaction: 'each' or 'all').`);
  }

  private async preflight(queryRunner: QueryRunner): Promise<void> {
    const [f] = (await queryRunner.query(BOOTSTRAP_IDENTITY_SQL)) as BootstrapIdentityFacts[];
    const problems = bootstrapIdentityProblems(f);
    if (f && !f.su && !f.can_set_secure) problems.push('cannot SET ROLE rab_secure_owner (owner of core.worker_dispatch_pointer and of the pointer functions)');
    if (problems.length) throw new Error(`${this.name}: refusing to run as ${f?.who ?? 'unknown'}: ${problems.join('; ')}.`);
  }
}
