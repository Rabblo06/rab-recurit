import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  AUDIT_SHIP_CURSOR_DOWN_SQL,
  AUDIT_SHIP_CURSOR_UP_SQL,
  auditShipCursorProblems,
} from '../audit-ship-cursor-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';

/**
 * Owner decision 3a (2026-12-18): the DURABLE path of the off-host security audit copy. The exact SQL is in
 * ../audit-ship-cursor-sql.ts (shown verbatim for owner approval before merge).
 *
 *   - `core.audit_ship_cursor`: one row per (sink, stream) — the last (created_at, id) the sweep shipped and the safety lag.
 *     No organisation_id: not tenant data. Owner rab_secure_owner, ENABLE + FORCE RLS in this same migration, an owner-only
 *     permissive policy (CURRENT_USER = rab_secure_owner — true only inside the definers) and a RESTRICTIVE deny-all for
 *     crewflow, crewflow_app and crewflow_worker; no table privilege for any login; a grant-parity guard trigger (BEFORE
 *     INSERT / UPDATE / DELETE / TRUNCATE) that lets only the advance definer's UPDATE and a superuser through, so the
 *     owner login (which inherits rab_secure_owner) cannot TRUNCATE or write it on a normal code path either.
 *   - `core.audit_ship_cursor_lock / _advance / core.audit_ship_login_failures`: SECURITY DEFINER, pinned search_path,
 *     EXECUTE crewflow_app only (the Worker's role; crewflow_worker inherits it). advance moves forward only and never past
 *     now() - lag. login_failures returns only pre-authentication failures (organisation_id IS NULL AND success = false)
 *     after the cursor, oldest first, at most 500.
 * `core.audit_log` is untouched: no column, no UPDATE, no new policy. Its rows are read by the Worker per organisation under
 * that organisation's tenant context, as the live consumer already does.
 *
 * SECURITY TRADE-OFF (owner-only policy, no tenant-scoped policy): the sweep must see every sink cursor; a row holds two
 * timestamps and an id. Versus NOT FORCE: same owner visibility, FORCE stays on, no allowlist entry. Residual: whoever can
 * act as rab_secure_owner (the migration identity; injected SQL under the owner login, BC-07) can move or reset a cursor —
 * the effect is a re-ship (duplicates) or skipped re-ships of rows the live copy may already have shipped, never a change
 * to audit_log.
 *
 * Preconditions (fail closed): the CF-41 / Phase 0b bootstrap identity (a superuser, or a login that can act as both
 * rab_secure_owner and crewflow). Self-check before commit: exact table / policy / trigger / function / ACL state, the
 * effective privileges of the three runtime roles, and secureOwnerInvariantViolations() empty.
 *
 * down(): drops the three functions, the table (its triggers with it) and the guard. Nothing else depends on them; the live
 * copy keeps working.
 */
export class AuditShipCursor1786724400000 implements MigrationInterface {
  name = 'AuditShipCursor1786724400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await pinSearchPath(queryRunner);
    await preflight(queryRunner, this.name);
    const [exists] = (await queryRunner.query(`SELECT pg_catalog.to_regclass('core.audit_ship_cursor') IS NOT NULL AS present`)) as Array<{ present: boolean }>;
    if (exists?.present) throw new Error(`${this.name}: core.audit_ship_cursor already exists. Refusing.`);

    for (const sql of AUDIT_SHIP_CURSOR_UP_SQL) await queryRunner.query(sql);

    const problems = await auditShipCursorProblems((sql) => queryRunner.query(sql));
    if (problems.length) throw new Error(`${this.name}: unexpected state after create (rolled back):\n  ${problems.join('\n  ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await pinSearchPath(queryRunner);
    await preflight(queryRunner, this.name);
    for (const sql of AUDIT_SHIP_CURSOR_DOWN_SQL) await queryRunner.query(sql);
    const [gone] = (await queryRunner.query(
      `SELECT pg_catalog.to_regclass('core.audit_ship_cursor') IS NULL
              AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'core'::regnamespace
                                 AND p.proname IN ('audit_ship_cursor_lock', 'audit_ship_cursor_advance', 'audit_ship_login_failures', 'audit_ship_cursor_guard')) AS gone`,
    )) as Array<{ gone: boolean }>;
    if (gone?.gone !== true) throw new Error(`${this.name}: audit ship cursor objects remain after down() (rolled back).`);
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
