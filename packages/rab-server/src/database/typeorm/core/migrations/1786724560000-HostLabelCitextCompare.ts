import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  HOST_LABEL_CITEXT_COMPARE_AUTHORITY_SQL,
  ORGANISATION_SLUG_TAKEN_BUG016_SQL,
  ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL,
  ORGANISATION_SLUG_TAKEN_CITEXT_SQL,
  ORGANISATION_SLUG_TAKEN_HAS_BUG016_SQL,
  WORKSPACE_SUBDOMAIN_TAKEN_BEFORE_SQL,
  WORKSPACE_SUBDOMAIN_TAKEN_CITEXT_SQL,
  WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL,
} from '../host-label-citext-compare-sql';

/**
 * BUG-039 (Low, latent; SQL approved by the owner 2026-12-27 22:40 UTC, SQL-REVIEW §132): the two host-label availability
 * functions compare their citext columns with citext's own `OPERATOR(public.=)`, so the answer is case-insensitive and
 * can use the unique index. The SQL is the frozen module host-label-citext-compare-sql.ts (read its header).
 *
 * Two DDL statements (CREATE OR REPLACE FUNCTION, no table lock; transactional). Authority first: the functions are owned
 * by rab_secure_owner, so the migration refuses unless the session can act as it. Order guard: the live
 * organisation_slug_taken body must be #550's (BUG-016, `core.host_label_is_reserved(v)`), so this can never silently drop
 * the reserved-label check. Each function's owner / DEFINER / search_path / ACL signature is read before and after; the
 * migration refuses (and its transaction rolls back) unless it is unchanged. No ALTER OWNER, GRANT or REVOKE: CREATE OR
 * REPLACE keeps them. No data is touched and no slug is renamed.
 *
 * up(): §132 4a, then 4b. down(): §132 3a (HostLabelNamespace1786719820000), then 3b (#550's body), with the same checks.
 */
export class HostLabelCitextCompare1786724560000 implements MigrationInterface {
  name = 'HostLabelCitextCompare1786724560000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.replaceBoth(queryRunner, WORKSPACE_SUBDOMAIN_TAKEN_CITEXT_SQL, ORGANISATION_SLUG_TAKEN_CITEXT_SQL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.replaceBoth(queryRunner, WORKSPACE_SUBDOMAIN_TAKEN_BEFORE_SQL, ORGANISATION_SLUG_TAKEN_BUG016_SQL);
  }

  private async replaceBoth(queryRunner: QueryRunner, workspaceDefinition: string, organisationDefinition: string): Promise<void> {
    await queryRunner.query(HOST_LABEL_CITEXT_COMPARE_AUTHORITY_SQL);
    const guard: Array<{ has_bug016: boolean | null }> = await queryRunner.query(ORGANISATION_SLUG_TAKEN_HAS_BUG016_SQL);
    if (guard[0]?.has_bug016 !== true) {
      throw new Error(
        `${this.name}: the live core.organisation_slug_taken body is not BUG-016's (OrganisationSlugReserved1786724530000, #550, must run first); refusing so the reserved-label check is never dropped`,
      );
    }
    await this.replace(queryRunner, 'core.workspace_subdomain_taken(citext, uuid)', WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL, workspaceDefinition);
    await this.replace(queryRunner, 'core.organisation_slug_taken(citext, uuid)', ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL, organisationDefinition);
  }

  private async replace(queryRunner: QueryRunner, fn: string, signatureSql: string, definition: string): Promise<void> {
    const before = await this.signature(queryRunner, signatureSql);
    if (before === null) throw new Error(`${this.name}: ${fn} does not exist (HostLabelNamespace1786719820000 first)`);
    await queryRunner.query(definition);
    const after = await this.signature(queryRunner, signatureSql);
    if (after !== before) {
      throw new Error(`${this.name}: ${fn}'s signature changed (owner / DEFINER / search_path / ACL); refusing (before=${before} after=${after})`);
    }
  }

  private async signature(queryRunner: QueryRunner, signatureSql: string): Promise<string | null> {
    const rows: Array<{ sig: string }> = await queryRunner.query(signatureSql);
    return rows[0]?.sig ?? null;
  }
}
