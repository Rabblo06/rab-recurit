import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Decision 105 (owner, 2026-12-09: "remove the code, then drop", one change): `core.platform_config.smtp_password_encrypted`
 * is dropped, together with its RAB2 envelope CHECK (`platform_config_smtp_password_envelope_check`, added by
 * EncryptedColumnEnvelopeChecks1786719960000).
 *
 * Nothing uses the stored SMTP password. Real sends use EMAIL_SMTP_* from the environment, and the admin SMTP test takes
 * the password typed in its own request (SMTP-TLS-01: it never read or decrypted the stored one). The same change removes
 * every remaining reader and writer:
 *   - `password` is gone from UpdateSmtpConfigDto, so a body carrying it is a 400 under forbidNonWhitelisted;
 *   - AdminPanelService no longer derives `hasPassword`, keeps a stored password, or refuses a target change for it;
 *   - the `smtp_password` target is gone from SecretRotationService and `secret:rotate`;
 *   - the PlatformConfig entity has no such column.
 *
 * OPERATOR: the owner takes a backup BEFORE this runs. up() destroys every stored SMTP ciphertext, and down() cannot bring
 * it back: it re-creates the column and its CHECK, empty.
 *
 * Statements: a CHECK on a dropped column goes with it, but the constraint is dropped by name first so the intent is
 * explicit (IF EXISTS: a database that never ran 1786719960000's CHECK still converges). The column drop has no IF
 * EXISTS: a database without the column has drifted, and the migration refuses rather than record a drop it did not do.
 * No table, row, policy, grant or function other than this column and its CHECK changes; RLS on core.platform_config
 * (ENABLE + FORCE, platform_config_tenant) is untouched. Identity: the table owner (crewflow), as for every core DDL.
 * Posture: grants and ownership (security-posture.golden.txt) and the semantic goldens do not record columns or this
 * CHECK, so neither changes.
 *
 * The SQL is frozen here as literals. It is never derived from encrypted-column-envelope.ts: that list stays frozen with
 * 1786719960000, which still creates this CHECK on a fresh install before this migration drops it.
 */
export class DropSmtpPasswordEncrypted1786723800000 implements MigrationInterface {
  name = 'DropSmtpPasswordEncrypted1786723800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE core.platform_config DROP CONSTRAINT IF EXISTS platform_config_smtp_password_envelope_check`);
    await queryRunner.query(`ALTER TABLE core.platform_config DROP COLUMN smtp_password_encrypted`);

    // Self-check, in the migration's transaction (a failure rolls back): the column and its CHECK are gone.
    const [{ columns, checks }] = await queryRunner.query(
      `SELECT
         (SELECT count(*)::int FROM pg_attribute
           WHERE attrelid = 'core.platform_config'::regclass AND attname = 'smtp_password_encrypted' AND NOT attisdropped) AS columns,
         (SELECT count(*)::int FROM pg_constraint
           WHERE conrelid = 'core.platform_config'::regclass AND conname = 'platform_config_smtp_password_envelope_check') AS checks`,
    );
    if (Number(columns) !== 0 || Number(checks) !== 0) {
      throw new Error(`${this.name}: core.platform_config.smtp_password_encrypted or its envelope CHECK still exists after the drop`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // The column comes back EMPTY (every value was destroyed by up()); restore from the pre-migration backup if needed.
    await queryRunner.query(`ALTER TABLE core.platform_config ADD COLUMN smtp_password_encrypted bytea`);
    await queryRunner.query(
      `ALTER TABLE core.platform_config ADD CONSTRAINT platform_config_smtp_password_envelope_check CHECK (` +
        `smtp_password_encrypted IS NULL OR CASE WHEN length(smtp_password_encrypted) < 34 THEN false ` +
        `ELSE substring(smtp_password_encrypted FROM 1 FOR 4) = '\\x52414232'::bytea AND get_byte(smtp_password_encrypted, 4) >= 1 ` +
        `AND length(smtp_password_encrypted) >= 33 + get_byte(smtp_password_encrypted, 4) END)`,
    );
  }
}
