import {
  ISSUED_RECOVERY_CODE_CONSUME_SQL,
  ISSUED_RECOVERY_CODE_INSERT_SQL,
  ISSUED_RECOVERY_CODE_PEEK_SQL,
  ISSUED_RECOVERY_CODE_REVOKE_LIVE_SQL,
  MFA_ISSUED_RECOVERY_CODE_CREATE_SQL,
  MFA_ISSUED_RECOVERY_CODE_FOREIGN_KEYS,
  MFA_ISSUED_RECOVERY_CODE_INSERT_COLUMNS,
  MFA_ISSUED_RECOVERY_CODE_OWNERSHIP_SQL,
  MFA_ISSUED_RECOVERY_CODE_PARITY_TRIGGERS,
  MFA_ISSUED_RECOVERY_CODE_POLICIES,
  MFA_ISSUED_RECOVERY_CODE_SECURITY_SQL,
  MFA_ISSUED_RECOVERY_CODE_UPDATE_COLUMNS,
  MfaIssuedRecoveryCodeState,
  ORGANISATION_REQUIRE_TWO_FACTOR_LOCK_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_READ_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_SHARE_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_UP_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_WRITE_SQL,
  mfaIssuedRecoveryCodeStateProblems,
  organisationRequireTwoFactorProblems,
} from './mfa-issued-recovery-code-sql';

/**
 * Pins the text of the owner-approved SQL (H68: TW-2 in SQL-REVIEW §107, TW-5 revision 4 and the runtime statements in
 * §110; index names H81 / §112). A change to any statement here is a change to approved SQL and goes back to the owner.
 * The database behaviour is proven in two-factor-requirement-and-issued-codes.integration.spec.ts.
 */
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('TW-2: core.organisation.require_two_factor', () => {
  it('is exactly the reviewed column and comment, and grants nothing (TW-3 dropped by its condition)', () => {
    expect(ORGANISATION_REQUIRE_TWO_FACTOR_UP_SQL.map(flat)).toEqual([
      'ALTER TABLE core.organisation ADD COLUMN require_two_factor boolean NOT NULL DEFAULT false',
      "COMMENT ON COLUMN core.organisation.require_two_factor IS 'Owner 2026-12-26 (like Twenty isTwoFactorAuthenticationEnforced): members without a factor must enrol at their next sign-in. Changed only by the CEO (service-checked) or a platform admin; audited.'",
    ]);
    expect(ORGANISATION_REQUIRE_TWO_FACTOR_UP_SQL.join(' ')).not.toMatch(/\bGRANT\b|\bPUBLIC\b|\bPOLICY\b/);
  });

  it('runtime statements (revision 2): read, locked read, update', () => {
    expect(ORGANISATION_REQUIRE_TWO_FACTOR_READ_SQL).toBe('SELECT require_two_factor FROM core.organisation WHERE id = $1');
    expect(ORGANISATION_REQUIRE_TWO_FACTOR_LOCK_SQL).toBe('SELECT require_two_factor FROM core.organisation WHERE id = $1 FOR NO KEY UPDATE');
    expect(ORGANISATION_REQUIRE_TWO_FACTOR_WRITE_SQL).toBe('UPDATE core.organisation SET require_two_factor = $2, updated_at = now() WHERE id = $1');
  });

  it('H98 E (approved exactly as written): the share-locked read inside the factor-disable transaction', () => {
    expect(ORGANISATION_REQUIRE_TWO_FACTOR_SHARE_SQL).toBe('SELECT require_two_factor FROM core.organisation WHERE id = $1 FOR SHARE');
  });

  it('the post-condition refuses a missing grant (which would need TW-3) and lost FORCE', () => {
    const good = { is_boolean: true, not_null: true, default_expr: 'false', app_select: true, app_update: true, rls: true, force: true };
    expect(organisationRequireTwoFactorProblems(good)).toEqual([]);
    expect(organisationRequireTwoFactorProblems({ ...good, app_update: false }).join()).toMatch(/TW-3/);
    expect(organisationRequireTwoFactorProblems({ ...good, force: false }).join()).toMatch(/FORCE/);
    expect(organisationRequireTwoFactorProblems(undefined)).toEqual(['core.organisation.require_two_factor: missing']);
  });
});

describe('TW-5: core.mfa_issued_recovery_code', () => {
  it('the table and indexes, in the reviewed order (index names with the repository suffix)', () => {
    const [table, ...indexes] = MFA_ISSUED_RECOVERY_CODE_CREATE_SQL.map(flat);
    expect(table).toBe(
      flat(`CREATE TABLE core.mfa_issued_recovery_code (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organisation_id uuid NOT NULL REFERENCES core.organisation(id) ON DELETE RESTRICT,
        user_id uuid NOT NULL,
        issued_by uuid NOT NULL REFERENCES core."user"(id) ON DELETE RESTRICT,
        code_hash text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + interval '1 hour'),
        used_at timestamptz,
        revoked_at timestamptz,
        CONSTRAINT mfa_issued_recovery_code_user_fkey FOREIGN KEY (user_id, organisation_id) REFERENCES core."user"(id, organisation_id) ON DELETE RESTRICT,
        CONSTRAINT mfa_issued_recovery_code_not_self CHECK (issued_by <> user_id)
      )`),
    );
    expect(table).not.toMatch(/CASCADE|SET NULL/);
    expect(indexes).toEqual([
      'CREATE UNIQUE INDEX mfa_issued_recovery_code_one_live_uidx ON core.mfa_issued_recovery_code (user_id) WHERE used_at IS NULL AND revoked_at IS NULL',
      'CREATE INDEX mfa_issued_recovery_code_org_user_idx ON core.mfa_issued_recovery_code (organisation_id, user_id)',
      'CREATE INDEX mfa_issued_recovery_code_issued_by_idx ON core.mfa_issued_recovery_code (issued_by)',
    ]);
    expect(MFA_ISSUED_RECOVERY_CODE_OWNERSHIP_SQL).toBe('ALTER TABLE core.mfa_issued_recovery_code OWNER TO crewflow');
  });

  it('RLS + FORCE, the two policies, the column grants (no DELETE / TRUNCATE, nothing to PUBLIC) and the parity triggers, in order', () => {
    expect(MFA_ISSUED_RECOVERY_CODE_SECURITY_SQL.map(flat)).toEqual([
      'ALTER TABLE core.mfa_issued_recovery_code ENABLE ROW LEVEL SECURITY',
      'ALTER TABLE core.mfa_issued_recovery_code FORCE ROW LEVEL SECURITY',
      'REVOKE ALL ON core.mfa_issued_recovery_code FROM PUBLIC',
      'REVOKE ALL ON core.mfa_issued_recovery_code FROM crewflow_app',
      'CREATE POLICY mfa_issued_recovery_code_tenant ON core.mfa_issued_recovery_code FOR ALL USING (organisation_id = core.current_org()) WITH CHECK (organisation_id = core.current_org())',
      'CREATE POLICY mfa_issued_recovery_code_issuer_is_caller ON core.mfa_issued_recovery_code AS RESTRICTIVE FOR INSERT WITH CHECK (issued_by = core.current_uid())',
      'GRANT SELECT ON core.mfa_issued_recovery_code TO crewflow_app',
      'GRANT INSERT (organisation_id, user_id, issued_by, code_hash, expires_at) ON core.mfa_issued_recovery_code TO crewflow_app',
      'GRANT UPDATE (used_at, revoked_at) ON core.mfa_issued_recovery_code TO crewflow_app',
      "CREATE TRIGGER _mfa_issued_recovery_code_grant_parity_update BEFORE UPDATE ON core.mfa_issued_recovery_code FOR EACH ROW EXECUTE FUNCTION core.owner_login_grant_parity_guard('used_at', 'revoked_at')",
      'CREATE TRIGGER _mfa_issued_recovery_code_grant_parity_delete BEFORE DELETE ON core.mfa_issued_recovery_code FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()',
      'CREATE TRIGGER _mfa_issued_recovery_code_grant_parity_truncate BEFORE TRUNCATE ON core.mfa_issued_recovery_code FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()',
    ]);
    for (const sql of MFA_ISSUED_RECOVERY_CODE_SECURITY_SQL) {
      expect(sql).not.toMatch(/^GRANT .*(DELETE|TRUNCATE)|TO PUBLIC|BYPASSRLS|SECURITY DEFINER/);
    }
  });

  it('runtime statements (§5.4 revision 4): every one pinned to the bound organisation', () => {
    expect(flat(ISSUED_RECOVERY_CODE_REVOKE_LIVE_SQL)).toBe(
      'UPDATE core.mfa_issued_recovery_code SET revoked_at = now() WHERE organisation_id = core.current_org() AND user_id = $1 AND used_at IS NULL AND revoked_at IS NULL',
    );
    expect(flat(ISSUED_RECOVERY_CODE_INSERT_SQL)).toBe(
      "INSERT INTO core.mfa_issued_recovery_code (organisation_id, user_id, issued_by, code_hash, expires_at) VALUES (core.current_org(), $1, $2, $3, now() + interval '1 hour')",
    );
    expect(flat(ISSUED_RECOVERY_CODE_PEEK_SQL)).toBe(
      'SELECT id, issued_by FROM core.mfa_issued_recovery_code WHERE organisation_id = core.current_org() AND user_id = $1 AND code_hash = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now() FOR NO KEY UPDATE',
    );
    expect(flat(ISSUED_RECOVERY_CODE_CONSUME_SQL)).toBe(
      'UPDATE core.mfa_issued_recovery_code SET used_at = now() WHERE organisation_id = core.current_org() AND id = $1 AND used_at IS NULL RETURNING id',
    );
  });

  it('the post-condition accepts exactly the reviewed state and names every drift', () => {
    const good: MfaIssuedRecoveryCodeState = {
      owner: 'crewflow',
      rls: true,
      force: true,
      policies: [...MFA_ISSUED_RECOVERY_CODE_POLICIES].sort(),
      tenant_policy_ok: true,
      issuer_policy_ok: true,
      parity_triggers: [...MFA_ISSUED_RECOVERY_CODE_PARITY_TRIGGERS].sort(),
      trigger_count: 3,
      app_select: true,
      app_insert_columns: [...MFA_ISSUED_RECOVERY_CODE_INSERT_COLUMNS].sort(),
      app_update_columns: [...MFA_ISSUED_RECOVERY_CODE_UPDATE_COLUMNS].sort(),
      app_table_insert: false,
      app_table_update: false,
      app_delete: false,
      app_truncate: false,
      public_grant: false,
      foreign_keys: [...MFA_ISSUED_RECOVERY_CODE_FOREIGN_KEYS].sort(),
      user_fkey_columns: ['user_id', 'organisation_id'],
      user_fkey_target: true,
    };
    expect(mfaIssuedRecoveryCodeStateProblems(good)).toEqual([]);
    expect(mfaIssuedRecoveryCodeStateProblems({ ...good, force: false })).toHaveLength(1);
    expect(mfaIssuedRecoveryCodeStateProblems({ ...good, app_delete: true }).join()).toMatch(/DELETE/);
    expect(mfaIssuedRecoveryCodeStateProblems({ ...good, public_grant: true }).join()).toMatch(/PUBLIC/);
    expect(mfaIssuedRecoveryCodeStateProblems({ ...good, foreign_keys: ['mfa_issued_recovery_code_issued_by_fkey:c', ...good.foreign_keys!.slice(1)] }).join()).toMatch(/RESTRICT/);
    expect(mfaIssuedRecoveryCodeStateProblems({ ...good, trigger_count: 2 }).join()).toMatch(/expected 3/);
    expect(mfaIssuedRecoveryCodeStateProblems(undefined)).toEqual(['core.mfa_issued_recovery_code: missing']);
  });
});
