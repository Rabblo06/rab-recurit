import { MigrationInterface, QueryRunner } from 'typeorm';

import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';

/**
 * Admin sign-in like Twenty, #573 follow-up (owner H130, approved 27 Dec 22:40; SQL-REVIEW §133 §2, built exactly as
 * written): `core.admin_list_platform_admins()` also returns `"canImpersonate"` (core.platform_admin.can_impersonate), so
 * the Admin panel's Inspect switch can show whether each admin has the right. Read-only, still only for an active platform
 * admin (42501 otherwise), and the value is one those admins can already change (#573 PATCH).
 *
 * One output column is added, so PostgreSQL refuses CREATE OR REPLACE: the function is dropped and re-created, acting as
 * its owner (`SET LOCAL ROLE rab_secure_owner`, `RESET ROLE` in a finally), then EXECUTE is re-applied exactly as before
 * (REVOKE FROM PUBLIC, GRANT to crewflow_app only) and the owner is stated. The new column goes LAST and the body changes by
 * one select item; everything else is the AdminPanelReadFunctions1786720100000 text. `DROP` has no IF EXISTS and no
 * CASCADE: a missing function or a dependent object fails the migration (fail closed).
 *
 * Self-checks, in the migration's one transaction (any failure rolls back everything): the identity preflight of
 * 1786724720000; before, owner / SECURITY DEFINER / STABLE / proconfig / no PUBLIC EXECUTE / result type / body hash are
 * the 1786720100000 ones; after, the same with the new result type and body hash, and the ACL text exactly equal to
 * before; the secure-owner invariants hold. down() is the same in reverse (the 1786720100000 text byte for byte).
 *
 * No table, column, row, policy or table grant changes; RLS untouched. Posture: the semantic goldens' body hash of this one
 * function changes (PG16/17/18); grants and ownership do not.
 */
const STATE_SQL = `SELECT pg_catalog.pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS definer, p.provolatile::text AS volatility,
       pg_catalog.array_to_string(p.proconfig, ',') AS config, p.proacl::text AS acl,
       (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS public_exec,
       pg_catalog.pg_get_function_result(p.oid) AS result,
       pg_catalog.md5(coalesce(p.prosrc, '') || '|' || coalesce(pg_catalog.pg_get_function_sqlbody(p.oid), '')) AS body
  FROM pg_catalog.pg_proc p
 WHERE p.oid = 'core.admin_list_platform_admins()'::pg_catalog.regprocedure`;

/** md5(prosrc || '|' || sqlbody) of the 1786720100000 function and of this one. */
const PREVIOUS_BODY_MD5 = 'e8fc2439f772b38d8eea309135c9f957';
const CAN_IMPERSONATE_BODY_MD5 = '40fdd7bba46b321c9ba75c5a9a3a7403';

/** pg_get_function_result(), PostgreSQL's own rendering, before and after. */
export const ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_RESULT =
  'TABLE("userId" uuid, "firstName" text, "lastName" text, email text, "organisationId" uuid, "organisationName" text, "totpEnabled" boolean, "grantedAt" timestamp with time zone, "grantedBy" uuid, "grantedByFirstName" text, "grantedByLastName" text)';
export const ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_RESULT =
  'TABLE("userId" uuid, "firstName" text, "lastName" text, email text, "organisationId" uuid, "organisationName" text, "totpEnabled" boolean, "grantedAt" timestamp with time zone, "grantedBy" uuid, "grantedByFirstName" text, "grantedByLastName" text, "canImpersonate" boolean)';

export const ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_SQL = `
      CREATE FUNCTION core.admin_list_platform_admins()
      RETURNS TABLE (
        "userId" uuid, "firstName" text, "lastName" text, "email" text,
        "organisationId" uuid, "organisationName" text, "totpEnabled" boolean,
        "grantedAt" timestamptz, "grantedBy" uuid, "grantedByFirstName" text, "grantedByLastName" text,
        "canImpersonate" boolean
      )
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
      AS $fn$
      BEGIN
        IF core.current_uid() IS NULL OR NOT core.is_active_platform_admin(core.current_uid()) THEN
          RAISE EXCEPTION 'admin_list_platform_admins: an active platform administrator is required' USING ERRCODE = '42501';
        END IF;
        RETURN QUERY
          SELECT pa.user_id, u.first_name, u.last_name, u.email::text, u.organisation_id, o.name,
                 coalesce(u.totp_enabled, false), pa.granted_at, pa.granted_by, g.first_name, g.last_name,
                 pa.can_impersonate
            FROM core.platform_admin pa
            JOIN core."user" u ON u.id = pa.user_id
            LEFT JOIN core.organisation o ON o.id = u.organisation_id
            LEFT JOIN core."user" g ON g.id = pa.granted_by
           WHERE pa.revoked_at IS NULL
           -- The caller's own row first (so "you" is always present), then the most recently granted; ≤50 rows. The
           -- panel shows "N of M" from admin_platform_overview when there are more.
           ORDER BY (pa.user_id = core.current_uid()) DESC, pa.granted_at DESC, pa.user_id
           LIMIT 50;
      END;
      $fn$;
    `;

/** The function AdminPanelReadFunctions1786720100000 created (its GATE expanded), for down(). */
export const ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_SQL = `
      CREATE FUNCTION core.admin_list_platform_admins()
      RETURNS TABLE (
        "userId" uuid, "firstName" text, "lastName" text, "email" text,
        "organisationId" uuid, "organisationName" text, "totpEnabled" boolean,
        "grantedAt" timestamptz, "grantedBy" uuid, "grantedByFirstName" text, "grantedByLastName" text
      )
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
      AS $fn$
      BEGIN
        IF core.current_uid() IS NULL OR NOT core.is_active_platform_admin(core.current_uid()) THEN
          RAISE EXCEPTION 'admin_list_platform_admins: an active platform administrator is required' USING ERRCODE = '42501';
        END IF;
        RETURN QUERY
          SELECT pa.user_id, u.first_name, u.last_name, u.email::text, u.organisation_id, o.name,
                 coalesce(u.totp_enabled, false), pa.granted_at, pa.granted_by, g.first_name, g.last_name
            FROM core.platform_admin pa
            JOIN core."user" u ON u.id = pa.user_id
            LEFT JOIN core.organisation o ON o.id = u.organisation_id
            LEFT JOIN core."user" g ON g.id = pa.granted_by
           WHERE pa.revoked_at IS NULL
           -- The caller's own row first (so "you" is always present), then the most recently granted; ≤50 rows. The
           -- panel shows "N of M" from admin_platform_overview when there are more.
           ORDER BY (pa.user_id = core.current_uid()) DESC, pa.granted_at DESC, pa.user_id
           LIMIT 50;
      END;
      $fn$;
    `;

interface FunctionState {
  owner: string;
  definer: boolean;
  volatility: string;
  config: string | null;
  acl: string | null;
  public_exec: boolean;
  result: string;
  body: string;
}

interface Expected {
  result: string;
  body: string;
}

export class AdminListPlatformAdminsCanImpersonate1786724730000 implements MigrationInterface {
  name = 'AdminListPlatformAdminsCanImpersonate1786724730000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.replace(
      queryRunner,
      ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_SQL,
      { result: ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_RESULT, body: PREVIOUS_BODY_MD5 },
      { result: ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_RESULT, body: CAN_IMPERSONATE_BODY_MD5 },
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.replace(
      queryRunner,
      ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_SQL,
      { result: ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_RESULT, body: CAN_IMPERSONATE_BODY_MD5 },
      { result: ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_RESULT, body: PREVIOUS_BODY_MD5 },
    );
  }

  private async replace(queryRunner: QueryRunner, create: string, before: Expected, after: Expected): Promise<void> {
    await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
    await this.preflight(queryRunner);
    const [start] = (await queryRunner.query(STATE_SQL)) as FunctionState[];
    const startProblems = this.problems(start, before);
    if (startProblems.length) {
      throw new Error(`${this.name}: unexpected state of core.admin_list_platform_admins() before the change (nothing changed): ${startProblems.join('; ')}`);
    }
    await queryRunner.query('SET LOCAL ROLE rab_secure_owner');
    try {
      await queryRunner.query('DROP FUNCTION core.admin_list_platform_admins()');
      await queryRunner.query(create);
      await queryRunner.query('REVOKE ALL ON FUNCTION core.admin_list_platform_admins() FROM PUBLIC');
      await queryRunner.query('GRANT EXECUTE ON FUNCTION core.admin_list_platform_admins() TO crewflow_app');
    } finally {
      await queryRunner.query('RESET ROLE');
    }
    // migration-object-ownership: the owner stated for the object this migration creates (already rab_secure_owner).
    await queryRunner.query('ALTER FUNCTION core.admin_list_platform_admins() OWNER TO rab_secure_owner');
    const [end] = (await queryRunner.query(STATE_SQL)) as FunctionState[];
    const endProblems = this.problems(end, after);
    if (end && start && end.acl !== start.acl) endProblems.push(`ACL ${end.acl ?? 'none'}, expected ${start.acl ?? 'none'}`);
    if (endProblems.length) throw new Error(`${this.name}: self-check of core.admin_list_platform_admins() failed (rolled back): ${endProblems.join('; ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  private async preflight(queryRunner: QueryRunner): Promise<void> {
    const [f] = (await queryRunner.query(BOOTSTRAP_IDENTITY_SQL)) as BootstrapIdentityFacts[];
    const problems = bootstrapIdentityProblems(f);
    if (f && !f.su && !f.can_set_secure) problems.push('cannot SET ROLE rab_secure_owner (owner of core.admin_list_platform_admins(); the replacement runs as it)');
    if (problems.length) throw new Error(`${this.name}: refusing to run as ${f?.who ?? 'unknown'}: ${problems.join('; ')}.`);
  }

  private problems(state: FunctionState | undefined, expected: Expected): string[] {
    if (!state) return ['absent'];
    const problems: string[] = [];
    if (state.owner !== 'rab_secure_owner') problems.push(`owner ${state.owner}`);
    if (state.definer !== true) problems.push('not SECURITY DEFINER');
    if (state.volatility !== 's') problems.push(`volatility ${state.volatility}`);
    if (state.config !== 'search_path=pg_catalog, pg_temp') problems.push(`proconfig ${state.config ?? 'none'}`);
    if (state.public_exec) problems.push('PUBLIC may execute');
    if (state.result !== expected.result) problems.push(`result ${state.result}, expected ${expected.result}`);
    if (state.body !== expected.body) problems.push(`body hash ${state.body}, expected ${expected.body}`);
    return problems;
  }
}
