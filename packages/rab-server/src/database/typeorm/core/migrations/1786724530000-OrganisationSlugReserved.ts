import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  ORGANISATION_SLUG_RESERVED_AUTHORITY_SQL,
  ORGANISATION_SLUG_TAKEN_BEFORE_SQL,
  ORGANISATION_SLUG_TAKEN_RESERVED_SQL,
  ORGANISATION_SLUG_TAKEN_SIGNATURE_SQL,
} from '../organisation-slug-reserved-sql';

/**
 * BUG-016 (P3, rises with BUG-002; SQL approved by the owner as H39 B, SQL-REVIEW §97 B): `core.organisation_slug_taken`
 * also refuses reserved host labels, so a new or changed organisation slug can never be `api`, `www`, `platform` or any
 * label with a reserved prefix. The SQL is the frozen module organisation-slug-reserved-sql.ts (read its header).
 *
 * One DDL statement (CREATE OR REPLACE FUNCTION, no table lock; transactional). Authority first: the function is owned by
 * rab_secure_owner, so the migration refuses unless the session can act as it. The owner / DEFINER / search_path / ACL
 * signature is read before and after; the migration refuses (and its transaction rolls back) unless it is unchanged.
 * No ALTER OWNER, GRANT or REVOKE: CREATE OR REPLACE keeps them. No data is touched and no slug is renamed.
 *
 * down(): the HostLabelNamespace1786719820000 body, exactly, re-created the same way with the same checks.
 */
export class OrganisationSlugReserved1786724530000 implements MigrationInterface {
  name = 'OrganisationSlugReserved1786724530000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.replace(queryRunner, ORGANISATION_SLUG_TAKEN_RESERVED_SQL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.replace(queryRunner, ORGANISATION_SLUG_TAKEN_BEFORE_SQL);
  }

  private async replace(queryRunner: QueryRunner, definition: string): Promise<void> {
    await queryRunner.query(ORGANISATION_SLUG_RESERVED_AUTHORITY_SQL);
    const before = await this.signature(queryRunner);
    if (before === null) throw new Error(`${this.name}: core.organisation_slug_taken(citext, uuid) does not exist (HostLabelNamespace1786719820000 first)`);
    await queryRunner.query(definition);
    const after = await this.signature(queryRunner);
    if (after !== before) {
      throw new Error(`${this.name}: core.organisation_slug_taken's owner/ACL changed; refusing (before=${before} after=${after})`);
    }
  }

  private async signature(queryRunner: QueryRunner): Promise<string | null> {
    const rows: Array<{ sig: string }> = await queryRunner.query(ORGANISATION_SLUG_TAKEN_SIGNATURE_SQL);
    return rows[0]?.sig ?? null;
  }
}
