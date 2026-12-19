import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  AUDIT_SHIP_OUTBOX_DOWN_SQL,
  AUDIT_SHIP_OUTBOX_UP_SQL,
  auditShipOutboxProblems,
  PENDING_TOTAL_SQL,
} from '../audit-ship-outbox-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';

/**
 * APPROVED by the owner 2026-12-19 (SQL-REVIEW §85.9). REPLACES the unmerged 1786724400000-AuditShipCursor.ts at the same
 * timestamp; renumbered with C5's later 1786724500000 after C5 merges (owner decision X16).
 *
 * Owner decisions W1 (A) / W2 / W3 (2026-12-19): the durable path of the off-host security audit copy as a TRANSACTIONAL
 * OUTBOX. The exact SQL is in ../audit-ship-outbox-sql.ts.
 *
 *   - `core.audit_ship_pending`: one row per committed security audit row (stream audit_row) and per pre-authentication
 *     failed login (stream login_failed) not yet accepted by the destination. organisation_id (NULL only for login_failed).
 *     Owner rab_secure_owner, ENABLE + FORCE RLS in this same migration, a definer-only permissive policy and a RESTRICTIVE
 *     deny-all for crewflow / crewflow_app / crewflow_worker, no table privilege for any login, a guard trigger refusing
 *     TRUNCATE and any UPDATE other than the defer definer's attempt count.
 *   - AFTER INSERT triggers on core.audit_log and core.login_history (SECURITY DEFINER, one INSERT each): the pending row
 *     commits or rolls back WITH its audit row. An error in the trigger fails the audited statement (fail closed).
 *   - Six SECURITY DEFINER functions for the sweep (claim x2, ack, defer, status, purge). No GRANT: crewflow_owner reaches
 *     them through rab_secure_owner ownership (W2); the cursor draft's crewflow_app grant is gone.
 * `core.audit_log` is untouched: no column, no UPDATE, no DELETE, no new policy.
 *
 * SECURITY TRADE-OFF (definer-only policy, no tenant-scoped policy): the sweep must claim rows of every organisation; a
 * pending row holds two ids, an action name and three timestamps, no audit content (the sweep reads the audit row itself
 * under that organisation's tenant context). Residual: whoever can act as rab_secure_owner (the migration identity; SQL
 * injected under the owner login, BC-07) can delete pending rows (an event then has only its live copy) or insert junk ones
 * (the sweep defers them as row_not_found and alerts). Neither can change core.audit_log.
 *
 * Boundary: CREATE TRIGGER waits for every open transaction that already inserted into audit_log / login_history (lock
 * conflict), so every audit row inserted after this migration commits has a pending row; rows before it had the live copy
 * only (no backfill, as the approved cursor seed). lock_timeout 5 s: never queue all audited actions behind a long one.
 *
 * Preconditions (fail closed): the CF-41 / Phase 0b bootstrap identity. Self-check before commit: exact table / policy /
 * trigger / function / ACL state, the W2 effective privileges, and secureOwnerInvariantViolations() empty (needs the one new
 * REVIEWED_SECURE_TRIGGER_ATTACHMENTS entry for core.audit_ship_enqueue_audit_row() on audit_log).
 *
 * down(): refused while any row is pending (unshipped events would lose their durable retry). Emergency (the trigger itself
 * failing audited actions): the owner runs only the two DROP TRIGGER statements of AUDIT_SHIP_OUTBOX_DOWN_SQL; the table
 * and the pending rows stay and the sweep keeps draining them.
 */
export class AuditShipOutbox1786724400000 implements MigrationInterface {
  name = 'AuditShipOutbox1786724400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await pinSearchPath(queryRunner);
    await preflight(queryRunner, this.name);
    const [exists] = (await queryRunner.query(`SELECT pg_catalog.to_regclass('core.audit_ship_pending') IS NOT NULL AS present`)) as Array<{ present: boolean }>;
    if (exists?.present) throw new Error(`${this.name}: core.audit_ship_pending already exists. Refusing.`);

    for (const sql of AUDIT_SHIP_OUTBOX_UP_SQL) await queryRunner.query(sql);

    const problems = await auditShipOutboxProblems((sql) => queryRunner.query(sql));
    if (problems.length) throw new Error(`${this.name}: unexpected state after create (rolled back):\n  ${problems.join('\n  ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await pinSearchPath(queryRunner);
    await preflight(queryRunner, this.name);
    const [pending] = (await queryRunner.query(PENDING_TOTAL_SQL)) as Array<{ n: string | number }>;
    if (Number(pending?.n ?? 0) !== 0) {
      throw new Error(`${this.name}: ${pending?.n} audit event(s) are still pending shipment. Refusing down(); drain them first.`);
    }
    for (const sql of AUDIT_SHIP_OUTBOX_DOWN_SQL) await queryRunner.query(sql);
    const [gone] = (await queryRunner.query(
      `SELECT pg_catalog.to_regclass('core.audit_ship_pending') IS NULL
              AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'core'::regnamespace AND p.proname LIKE 'audit\\_ship\\_%')
              AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgname IN ('audit_log_ship_enqueue', 'login_history_ship_enqueue')) AS gone`,
    )) as Array<{ gone: boolean }>;
    if (gone?.gone !== true) throw new Error(`${this.name}: audit ship outbox objects remain after down() (rolled back).`);
  }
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
