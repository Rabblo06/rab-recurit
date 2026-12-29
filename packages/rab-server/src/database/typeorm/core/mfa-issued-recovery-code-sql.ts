/**
 * Admin sign-in like Twenty, PR 4 (owner decision H68, 26 Dec 2026): the exact SQL of two migrations, shared by the
 * migrations, the runtime stores and their specs. TypeORM loads every function export of a migration file as a migration
 * class, so the statements live here and each migration file exports its class only (migration-exports.spec.ts).
 *
 *  - OrganisationRequireTwoFactor1786724411000: SQL draft TW-2 (SQL-REVIEW §107). TW-3 is dropped by its own condition:
 *    crewflow_app holds table-level UPDATE on core.organisation (posture golden `table|organisation|crewflow_app|S,I,U,D`),
 *    so no column grant is issued. The migration checks that before it records itself.
 *  - MfaIssuedRecoveryCode1786724412000: SQL draft TW-5 revision 4 (SQL-REVIEW §110), statements in the reviewed order.
 *    Only the three index names carry the repository's suffix (_uidx / _idx), which tools/check-index-migrations.cjs and
 *    core/index-hygiene.ts require (H81, SQL-REVIEW §112: back to the owner, 26 Dec).
 */

// ── TW-2 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
export const ORGANISATION_REQUIRE_TWO_FACTOR_UP_SQL: readonly string[] = Object.freeze([
  `ALTER TABLE core.organisation
  ADD COLUMN require_two_factor boolean NOT NULL DEFAULT false`,
  `COMMENT ON COLUMN core.organisation.require_two_factor IS
  'Owner 2026-12-26 (like Twenty isTwoFactorAuthenticationEnforced): members without a factor must enrol at their next sign-in. Changed only by the CEO (service-checked) or a platform admin; audited.'`,
]);

/** Post-condition (read-only catalog): the column exists as reviewed and the runtime role can read and update it. */
export const ORGANISATION_REQUIRE_TWO_FACTOR_STATE_SQL = `
SELECT a.atttypid = 'pg_catalog.bool'::pg_catalog.regtype AS is_boolean,
       a.attnotnull AS not_null,
       pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expr,
       pg_catalog.has_column_privilege('crewflow_app', 'core.organisation', 'require_two_factor', 'SELECT') AS app_select,
       pg_catalog.has_column_privilege('crewflow_app', 'core.organisation', 'require_two_factor', 'UPDATE') AS app_update,
       c.relrowsecurity AS rls,
       c.relforcerowsecurity AS force
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = 'require_two_factor' AND NOT a.attisdropped
  LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
 WHERE c.oid = 'core.organisation'::pg_catalog.regclass`;

export interface OrganisationRequireTwoFactorState {
  is_boolean: boolean;
  not_null: boolean;
  default_expr: string | null;
  app_select: boolean;
  app_update: boolean;
  rls: boolean;
  force: boolean;
}

export function organisationRequireTwoFactorProblems(row: OrganisationRequireTwoFactorState | undefined): string[] {
  if (!row) return ['core.organisation.require_two_factor: missing'];
  const problems: string[] = [];
  if (row.is_boolean !== true) problems.push('require_two_factor is not boolean');
  if (row.not_null !== true) problems.push('require_two_factor is nullable');
  if (row.default_expr !== 'false') problems.push(`require_two_factor default is ${JSON.stringify(row.default_expr)}, expected false`);
  // TW-3's condition: no grant is issued, so the existing table-level privileges must already cover the column.
  if (row.app_select !== true) problems.push('crewflow_app cannot SELECT require_two_factor (TW-3 would be needed: back to the owner)');
  if (row.app_update !== true) problems.push('crewflow_app cannot UPDATE require_two_factor (TW-3 would be needed: back to the owner)');
  if (row.rls !== true || row.force !== true) problems.push('core.organisation lost ENABLE/FORCE ROW LEVEL SECURITY');
  return problems;
}

/**
 * down() refuses, always. Dropping the column would delete every organisation's own setting, and a migration cannot even
 * count the organisations that switched it on: core.organisation is FORCE ROW LEVEL SECURITY and owned by
 * rab_secure_owner, so every migration identity sees zero rows there (tools/check-migration-tenant-context.cjs).
 */
export const ORGANISATION_REQUIRE_TWO_FACTOR_DOWN_REFUSAL =
  'refusing down(): dropping core.organisation.require_two_factor would delete organisations\' "Require two-factor" settings. Nothing was changed.';

// ── TW-5 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
export const MFA_ISSUED_RECOVERY_CODE_INSERT_COLUMNS = Object.freeze(['organisation_id', 'user_id', 'issued_by', 'code_hash', 'expires_at'] as const);
export const MFA_ISSUED_RECOVERY_CODE_UPDATE_COLUMNS = Object.freeze(['used_at', 'revoked_at'] as const);
export const MFA_ISSUED_RECOVERY_CODE_POLICIES = Object.freeze(['mfa_issued_recovery_code_issuer_is_caller', 'mfa_issued_recovery_code_tenant'] as const);
export const MFA_ISSUED_RECOVERY_CODE_PARITY_TRIGGERS = Object.freeze([
  '_mfa_issued_recovery_code_grant_parity_delete',
  '_mfa_issued_recovery_code_grant_parity_truncate',
  '_mfa_issued_recovery_code_grant_parity_update',
] as const);

/** 5.0 precondition (plus: the table must not exist yet). */
export const MFA_ISSUED_RECOVERY_CODE_PRECONDITION_SQL = `SELECT pg_catalog.to_regprocedure('core.owner_login_grant_parity_guard()') IS NOT NULL AS guard,
       pg_catalog.to_regclass('core.mfa_issued_recovery_code') IS NOT NULL AS table_present`;

/** 5.1, before the ownership change. */
export const MFA_ISSUED_RECOVERY_CODE_CREATE_SQL: readonly string[] = Object.freeze([
  `CREATE TABLE core.mfa_issued_recovery_code (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid        NOT NULL REFERENCES core.organisation(id) ON DELETE RESTRICT,
  user_id         uuid        NOT NULL,
  issued_by       uuid        NOT NULL REFERENCES core."user"(id) ON DELETE RESTRICT,
  code_hash       text        NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + interval '1 hour'),
  used_at         timestamptz,
  revoked_at      timestamptz,
  CONSTRAINT mfa_issued_recovery_code_user_fkey
    FOREIGN KEY (user_id, organisation_id) REFERENCES core."user"(id, organisation_id) ON DELETE RESTRICT,
  CONSTRAINT mfa_issued_recovery_code_not_self CHECK (issued_by <> user_id)
)`,
  // index-migration-reviewed: core.mfa_issued_recovery_code is created by the statement above (a new, empty table)
  `CREATE UNIQUE INDEX mfa_issued_recovery_code_one_live_uidx
  ON core.mfa_issued_recovery_code (user_id) WHERE used_at IS NULL AND revoked_at IS NULL`,
  // index-migration-reviewed: core.mfa_issued_recovery_code is created by the statement above (a new, empty table)
  'CREATE INDEX mfa_issued_recovery_code_org_user_idx ON core.mfa_issued_recovery_code (organisation_id, user_id)',
  // index-migration-reviewed: core.mfa_issued_recovery_code is created by the statement above (a new, empty table)
  'CREATE INDEX mfa_issued_recovery_code_issued_by_idx ON core.mfa_issued_recovery_code (issued_by)',
]);

/** 5.1, the ownership change. Run inside withCrewflowCoreCreate (the new owner needs CREATE on core at that moment). */
export const MFA_ISSUED_RECOVERY_CODE_OWNERSHIP_SQL = 'ALTER TABLE core.mfa_issued_recovery_code OWNER TO crewflow';

/** 5.1, after the ownership change, in the reviewed order. */
export const MFA_ISSUED_RECOVERY_CODE_SECURITY_SQL: readonly string[] = Object.freeze([
  'ALTER TABLE core.mfa_issued_recovery_code ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE core.mfa_issued_recovery_code FORCE ROW LEVEL SECURITY',
  'REVOKE ALL ON core.mfa_issued_recovery_code FROM PUBLIC',
  'REVOKE ALL ON core.mfa_issued_recovery_code FROM crewflow_app',
  `CREATE POLICY mfa_issued_recovery_code_tenant ON core.mfa_issued_recovery_code
  FOR ALL USING (organisation_id = core.current_org()) WITH CHECK (organisation_id = core.current_org())`,
  `CREATE POLICY mfa_issued_recovery_code_issuer_is_caller ON core.mfa_issued_recovery_code
  AS RESTRICTIVE FOR INSERT WITH CHECK (issued_by = core.current_uid())`,
  'GRANT SELECT ON core.mfa_issued_recovery_code TO crewflow_app',
  'GRANT INSERT (organisation_id, user_id, issued_by, code_hash, expires_at) ON core.mfa_issued_recovery_code TO crewflow_app',
  'GRANT UPDATE (used_at, revoked_at) ON core.mfa_issued_recovery_code TO crewflow_app',
  `CREATE TRIGGER _mfa_issued_recovery_code_grant_parity_update BEFORE UPDATE ON core.mfa_issued_recovery_code
  FOR EACH ROW EXECUTE FUNCTION core.owner_login_grant_parity_guard('used_at', 'revoked_at')`,
  `CREATE TRIGGER _mfa_issued_recovery_code_grant_parity_delete BEFORE DELETE ON core.mfa_issued_recovery_code
  FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _mfa_issued_recovery_code_grant_parity_truncate BEFORE TRUNCATE ON core.mfa_issued_recovery_code
  FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
]);

/** 5.2 post-condition (read-only catalog). */
export const MFA_ISSUED_RECOVERY_CODE_STATE_SQL = `
SELECT pg_catalog.pg_get_userbyid(c.relowner)::text AS owner,
       c.relrowsecurity AS rls,
       c.relforcerowsecurity AS force,
       (SELECT pg_catalog.array_agg(p.polname::text ORDER BY p.polname::text) FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid) AS policies,
       (SELECT p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL AND p.polcmd = '*' AND p.polpermissive
          FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'mfa_issued_recovery_code_tenant') AS tenant_policy_ok,
       (SELECT p.polqual IS NULL AND p.polwithcheck IS NOT NULL AND p.polcmd = 'a' AND NOT p.polpermissive
          FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'mfa_issued_recovery_code_issuer_is_caller') AS issuer_policy_ok,
       (SELECT pg_catalog.array_agg(t.tgname::text ORDER BY t.tgname::text) FROM pg_catalog.pg_trigger t
         WHERE t.tgrelid = c.oid AND NOT t.tgisinternal AND t.tgenabled = 'O'
           AND t.tgfoid = 'core.owner_login_grant_parity_guard()'::pg_catalog.regprocedure) AS parity_triggers,
       (SELECT pg_catalog.count(*)::int FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AS trigger_count,
       pg_catalog.has_table_privilege('crewflow_app', c.oid, 'SELECT') AS app_select,
       (SELECT pg_catalog.array_agg(col.column_name::text ORDER BY col.column_name::text) FROM information_schema.column_privileges col
         WHERE col.grantee = 'crewflow_app' AND col.table_schema = 'core' AND col.table_name = 'mfa_issued_recovery_code'
           AND col.privilege_type = 'INSERT') AS app_insert_columns,
       (SELECT pg_catalog.array_agg(col.column_name::text ORDER BY col.column_name::text) FROM information_schema.column_privileges col
         WHERE col.grantee = 'crewflow_app' AND col.table_schema = 'core' AND col.table_name = 'mfa_issued_recovery_code'
           AND col.privilege_type = 'UPDATE') AS app_update_columns,
       pg_catalog.has_table_privilege('crewflow_app', c.oid, 'INSERT') AS app_table_insert,
       pg_catalog.has_table_privilege('crewflow_app', c.oid, 'UPDATE') AS app_table_update,
       pg_catalog.has_table_privilege('crewflow_app', c.oid, 'DELETE') AS app_delete,
       pg_catalog.has_table_privilege('crewflow_app', c.oid, 'TRUNCATE') AS app_truncate,
       EXISTS (SELECT 1 FROM pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a WHERE a.grantee = 0) AS public_grant,
       (SELECT pg_catalog.array_agg(k.conname::text || ':' || k.confdeltype::text ORDER BY k.conname::text) FROM pg_catalog.pg_constraint k
         WHERE k.conrelid = c.oid AND k.contype = 'f') AS foreign_keys,
       (SELECT pg_catalog.array_agg(a.attname::text ORDER BY pos.n) FROM pg_catalog.pg_constraint k
          CROSS JOIN LATERAL pg_catalog.unnest(k.conkey) WITH ORDINALITY AS pos(attnum, n)
          JOIN pg_catalog.pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = pos.attnum
         WHERE k.conrelid = c.oid AND k.conname = 'mfa_issued_recovery_code_user_fkey') AS user_fkey_columns,
       (SELECT k.confrelid = 'core."user"'::pg_catalog.regclass FROM pg_catalog.pg_constraint k
         WHERE k.conrelid = c.oid AND k.conname = 'mfa_issued_recovery_code_user_fkey') AS user_fkey_target
  FROM pg_catalog.pg_class c
 WHERE c.oid = pg_catalog.to_regclass('core.mfa_issued_recovery_code')`;

export interface MfaIssuedRecoveryCodeState {
  owner: string;
  rls: boolean;
  force: boolean;
  policies: string[] | null;
  tenant_policy_ok: boolean | null;
  issuer_policy_ok: boolean | null;
  parity_triggers: string[] | null;
  trigger_count: number;
  app_select: boolean;
  app_insert_columns: string[] | null;
  app_update_columns: string[] | null;
  app_table_insert: boolean;
  app_table_update: boolean;
  app_delete: boolean;
  app_truncate: boolean;
  public_grant: boolean;
  foreign_keys: string[] | null;
  user_fkey_columns: string[] | null;
  user_fkey_target: boolean | null;
}

export const MFA_ISSUED_RECOVERY_CODE_FOREIGN_KEYS = Object.freeze([
  'mfa_issued_recovery_code_issued_by_fkey:r',
  'mfa_issued_recovery_code_organisation_id_fkey:r',
  'mfa_issued_recovery_code_user_fkey:r',
] as const);

const sameList = (found: readonly string[] | null | undefined, expected: readonly string[]) =>
  JSON.stringify(found ?? []) === JSON.stringify([...expected].sort());

/** Every difference between the catalog and the reviewed TW-5 state (empty = as reviewed). */
export function mfaIssuedRecoveryCodeStateProblems(row: MfaIssuedRecoveryCodeState | undefined): string[] {
  if (!row) return ['core.mfa_issued_recovery_code: missing'];
  const p: string[] = [];
  if (row.owner !== 'crewflow') p.push(`owner is ${row.owner}, expected crewflow`);
  if (row.rls !== true || row.force !== true) p.push('ENABLE + FORCE ROW LEVEL SECURITY not both set');
  if (!sameList(row.policies, MFA_ISSUED_RECOVERY_CODE_POLICIES)) p.push(`policies ${JSON.stringify(row.policies)}`);
  if (row.tenant_policy_ok !== true) p.push('mfa_issued_recovery_code_tenant is not a permissive FOR ALL policy with USING and WITH CHECK');
  if (row.issuer_policy_ok !== true) p.push('mfa_issued_recovery_code_issuer_is_caller is not a restrictive FOR INSERT WITH CHECK policy');
  if (!sameList(row.parity_triggers, MFA_ISSUED_RECOVERY_CODE_PARITY_TRIGGERS)) p.push(`parity triggers ${JSON.stringify(row.parity_triggers)}`);
  if (Number(row.trigger_count) !== 3) p.push(`${row.trigger_count} non-internal triggers, expected 3`);
  if (row.app_select !== true) p.push('crewflow_app lacks SELECT');
  if (!sameList(row.app_insert_columns, MFA_ISSUED_RECOVERY_CODE_INSERT_COLUMNS)) p.push(`crewflow_app INSERT columns ${JSON.stringify(row.app_insert_columns)}`);
  if (!sameList(row.app_update_columns, MFA_ISSUED_RECOVERY_CODE_UPDATE_COLUMNS)) p.push(`crewflow_app UPDATE columns ${JSON.stringify(row.app_update_columns)}`);
  if (row.app_table_insert !== false || row.app_table_update !== false) p.push('crewflow_app holds a table-level INSERT or UPDATE');
  if (row.app_delete !== false || row.app_truncate !== false) p.push('crewflow_app holds DELETE or TRUNCATE');
  if (row.public_grant !== false) p.push('PUBLIC holds a privilege');
  if (!sameList(row.foreign_keys, MFA_ISSUED_RECOVERY_CODE_FOREIGN_KEYS)) p.push(`foreign keys ${JSON.stringify(row.foreign_keys)} (every key must be RESTRICT)`);
  if (JSON.stringify(row.user_fkey_columns) !== JSON.stringify(['user_id', 'organisation_id']) || row.user_fkey_target !== true) {
    p.push('mfa_issued_recovery_code_user_fkey is not (user_id, organisation_id) -> core."user"(id, organisation_id)');
  }
  return p;
}

/** down(): retention — refuses while any row exists (counted after NO FORCE in down()'s own transaction). */
export const MFA_ISSUED_RECOVERY_CODE_DOWN_UNFORCE_SQL = 'ALTER TABLE core.mfa_issued_recovery_code NO FORCE ROW LEVEL SECURITY';
export const MFA_ISSUED_RECOVERY_CODE_ROWS_SQL = 'SELECT pg_catalog.count(*)::int AS n FROM core.mfa_issued_recovery_code';
export const MFA_ISSUED_RECOVERY_CODE_DOWN_SQL = 'DROP TABLE core.mfa_issued_recovery_code';

// ── Runtime statements (TW-2 runtime revision 2, TW-5 §5.4 revision 4), used by the SQL stores ──────────────────────
export const ORGANISATION_REQUIRE_TWO_FACTOR_READ_SQL = 'SELECT require_two_factor FROM core.organisation WHERE id = $1';
export const ORGANISATION_REQUIRE_TWO_FACTOR_LOCK_SQL = 'SELECT require_two_factor FROM core.organisation WHERE id = $1 FOR NO KEY UPDATE';
/**
 * H98 E (owner, 26 Dec, approved exactly as written): the switch read INSIDE the factor-disable transaction with a share
 * lock, so a concurrent switch-on (which takes FOR NO KEY UPDATE on the same row) waits for the disable to commit, or the
 * disable sees the switch on and refuses. crewflow_app holds UPDATE on core.organisation and the bound organisation
 * passes `organisation_self`, so the row lock is permitted; any other organisation is invisible (no row).
 */
export const ORGANISATION_REQUIRE_TWO_FACTOR_SHARE_SQL = 'SELECT require_two_factor FROM core.organisation WHERE id = $1 FOR SHARE';
export const ORGANISATION_REQUIRE_TWO_FACTOR_WRITE_SQL = 'UPDATE core.organisation SET require_two_factor = $2, updated_at = now() WHERE id = $1';

export const ISSUED_RECOVERY_CODE_REVOKE_LIVE_SQL = `UPDATE core.mfa_issued_recovery_code SET revoked_at = now()
 WHERE organisation_id = core.current_org() AND user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`;
export const ISSUED_RECOVERY_CODE_INSERT_SQL = `INSERT INTO core.mfa_issued_recovery_code (organisation_id, user_id, issued_by, code_hash, expires_at)
     VALUES (core.current_org(), $1, $2, $3, now() + interval '1 hour')`;
export const ISSUED_RECOVERY_CODE_PEEK_SQL = `SELECT id, issued_by FROM core.mfa_issued_recovery_code
 WHERE organisation_id = core.current_org() AND user_id = $1 AND code_hash = $2
   AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
   FOR NO KEY UPDATE`;
export const ISSUED_RECOVERY_CODE_CONSUME_SQL = `UPDATE core.mfa_issued_recovery_code SET used_at = now()
 WHERE organisation_id = core.current_org() AND id = $1 AND used_at IS NULL RETURNING id`;
