import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { AuditLogOrganisationRestrict1786724410000 } from '../../database/typeorm/core/migrations/1786724410000-AuditLogOrganisationRestrict';
import { refusalOf } from './helpers/workspace-fixtures';

/**
 * BUG-009: `core.audit_log.organisation_id → core.organisation` is ON DELETE RESTRICT (AuditLogOrganisationRestrict1786724410000),
 * so a hard delete of an organisation can never remove its 6-year audit trail (A11; audit_log is insert-only).
 *  - the deployed constraint is the validated RESTRICT foreign key, same name, same column and key;
 *  - deleting an organisation that has audit rows is refused and every audit row stays; with the privilege walls that block
 *    every organisation delete today removed (rolled back), the refusal is 23503 (23001 on PostgreSQL 18) on that constraint, and under down()'s
 *    CASCADE the same delete erases the trail (the regression);
 *  - an organisation with no audit row is still deleted (only the audit_log link changed);
 *  - the migration is re-runnable (a no-op on the deployed state) and its down() / up() round trip restores RESTRICT.
 * Fixtures and DDL as the disposable cluster's superuser; every DDL is inside a transaction that is rolled back.
 */
jest.setTimeout(120_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const CONSTRAINT = 'audit_log_organisation_id_fkey';

const STATE_SQL = `SELECT c.confdeltype AS action, c.convalidated AS validated, pg_get_constraintdef(c.oid) AS definition
                     FROM pg_catalog.pg_constraint c
                    WHERE c.conrelid = 'core.audit_log'::regclass AND c.conname = $1 AND c.contype = 'f'`;

describeIfDb('BUG-009: audit_log rows block an organisation hard delete (ON DELETE RESTRICT)', () => {
  let admin: Client;

  const newOrganisation = async (label: string): Promise<string> =>
    (await admin.query(`INSERT INTO core.organisation (name, slug) VALUES ($1, $2) RETURNING id`, [`b009-${label}-${SFX}`, `b009-${label}-${SFX}`])).rows[0].id as string;
  const auditRows = async (org: string): Promise<number> =>
    (await admin.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE organisation_id = $1`, [org])).rows[0].n as number;
  const organisationRows = async (org: string): Promise<number> =>
    (await admin.query(`SELECT count(*)::int AS n FROM core.organisation WHERE id = $1`, [org])).rows[0].n as number;
  const addAuditRows = async (org: string): Promise<void> => {
    await admin.query(`INSERT INTO core.audit_log (organisation_id, action, metadata) VALUES ($1, 'test.bug009', '{}'::jsonb), ($1, 'test.bug009', '{}'::jsonb)`, [org]);
    expect(await auditRows(org)).toBe(2);
  };
  const state = async () => (await admin.query(STATE_SQL, [CONSTRAINT])).rows;

  /**
   * Referential actions and checks run as the referencing table's owner. Today two owners lack privileges on their own
   * insert-only tables: crewflow has no DELETE or UPDATE on core.audit_log (the RESTRICT check's `SELECT ... FOR KEY SHARE`
   * needs UPDATE; a CASCADE needs DELETE) and rab_secure_owner has no DELETE on core.report_export_file. So every
   * organisation delete already fails with 42501, with or without this migration. Granting those back, only inside the
   * test's own rolled-back transaction, shows the RESTRICT foreign key holds on its own rather than through a privilege
   * accident.
   */
  const removePrivilegeWalls = async (): Promise<void> => {
    await admin.query('GRANT DELETE, UPDATE ON core.audit_log TO crewflow');
    await admin.query('GRANT DELETE ON core.report_export_file TO rab_secure_owner');
  };

  /** A QueryRunner over the admin client, as the migrate child drives a `transaction = false` migration. */
  const runner = (sent: string[], isTransactionActive: boolean) => ({
    isTransactionActive,
    query: async (sql: string, params?: unknown[]) => {
      sent.push(sql.replace(/\s+/g, ' ').trim());
      return (await admin.query(sql, params)).rows;
    },
  });

  beforeAll(async () => {
    admin = new Client({ connectionString: integrationTestDatabase().adminUrl });
    await admin.connect();
  });

  afterAll(async () => {
    await admin?.query('ROLLBACK').catch(() => undefined);
    await admin?.end().catch(() => undefined);
  });

  it('the deployed constraint is the validated ON DELETE RESTRICT foreign key, same name, column and key', async () => {
    expect(await state()).toEqual([
      { action: 'r', validated: true, definition: 'FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE RESTRICT' },
    ]);
  });

  it('with the deployed privileges an organisation hard delete is refused and every audit row remains', async () => {
    const org = await newOrganisation('audited-asis');
    await addAuditRows(org);
    const refusal = await refusalOf(admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]));
    // Refused either by the RESTRICT check (23503 / 23001) or, first, by a cascade into an owner without DELETE (42501).
    expect(['23503', '23001', '42501']).toContain(refusal.code);
    expect(await auditRows(org)).toBe(2);
    expect(await organisationRows(org)).toBe(1);
  });

  it('deleting an organisation that has audit_log rows fails with a foreign-key violation (23503; 23001 on PG18) even with every privilege wall removed, and every audit row remains', async () => {
    const org = await newOrganisation('audited');
    await addAuditRows(org);
    await admin.query('BEGIN');
    try {
      await removePrivilegeWalls();
      await admin.query('SAVEPOINT b009');
      // PostgreSQL 18 reports an ON DELETE RESTRICT violation as restrict_violation (23001); 16 and 17 as 23503.
      const major = Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num) / 10000;
      await expect(refusalOf(admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]))).resolves.toEqual({
        code: major >= 18 ? '23001' : '23503',
        constraint: CONSTRAINT,
      });
      await admin.query('ROLLBACK TO SAVEPOINT b009');
      expect(await auditRows(org)).toBe(2);
      expect(await organisationRows(org)).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await auditRows(org)).toBe(2);
  });

  it('regression: with ON DELETE CASCADE (down()) and the privilege walls removed, the same delete erases the audit trail', async () => {
    const org = await newOrganisation('audited-cascade');
    await addAuditRows(org);
    await admin.query('BEGIN');
    try {
      await new AuditLogOrganisationRestrict1786724410000().down(runner([], true) as never);
      await removePrivilegeWalls();
      await admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]);
      expect(await auditRows(org)).toBe(0);
      expect(await organisationRows(org)).toBe(0);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await auditRows(org)).toBe(2);
    expect(await state()).toEqual([expect.objectContaining({ action: 'r', validated: true })]);
  });

  it('control: an organisation with no audit_log row is still deleted once the privilege walls are removed (only the audit_log link changed)', async () => {
    const org = await newOrganisation('unaudited');
    await admin.query('BEGIN');
    try {
      await removePrivilegeWalls();
      await admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]);
      expect(await organisationRows(org)).toBe(0);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('the migration is re-runnable: up() on the deployed state sends no ALTER TABLE', async () => {
    const sent: string[] = [];
    await new AuditLogOrganisationRestrict1786724410000().up(runner(sent, false) as never);
    expect(sent.some((q) => q.startsWith('ALTER TABLE'))).toBe(false);
    expect(sent).toContain('BEGIN');
    expect(sent).toContain('COMMIT');
    expect(await state()).toEqual([expect.objectContaining({ action: 'r', validated: true })]);
  });

  it('down() restores ON DELETE CASCADE and up() then restores the validated RESTRICT (inside a rolled-back transaction)', async () => {
    const sent: string[] = [];
    const migration = new AuditLogOrganisationRestrict1786724410000();
    await admin.query('BEGIN');
    try {
      await migration.down(runner(sent, true) as never);
      expect(await state()).toEqual([
        { action: 'c', validated: true, definition: 'FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE CASCADE' },
      ]);
      await migration.up(runner(sent, true) as never);
      expect(await state()).toEqual([
        { action: 'r', validated: true, definition: 'FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE RESTRICT' },
      ]);
      // Inside a caller's transaction the migration never opens or ends one of its own.
      expect(sent.filter((q) => q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK')).toEqual([]);
      expect(sent.filter((q) => q.startsWith('ALTER TABLE core.audit_log'))).toEqual([
        'ALTER TABLE core.audit_log DROP CONSTRAINT IF EXISTS audit_log_organisation_id_fkey, ADD CONSTRAINT audit_log_organisation_id_fkey FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE CASCADE NOT VALID',
        'ALTER TABLE core.audit_log VALIDATE CONSTRAINT audit_log_organisation_id_fkey',
        'ALTER TABLE core.audit_log DROP CONSTRAINT IF EXISTS audit_log_organisation_id_fkey, ADD CONSTRAINT audit_log_organisation_id_fkey FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE RESTRICT NOT VALID',
        'ALTER TABLE core.audit_log VALIDATE CONSTRAINT audit_log_organisation_id_fkey',
      ]);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await state()).toEqual([expect.objectContaining({ action: 'r', validated: true })]);
  });

  it('refuses to run without authority over core.audit_log (the runtime login is not crewflow)', async () => {
    const sent: string[] = [];
    const denied = {
      isTransactionActive: false,
      query: async (sql: string) => {
        sent.push(sql);
        return sql.includes('pg_has_role') ? [{ ok: false }] : [];
      },
    };
    await expect(new AuditLogOrganisationRestrict1786724410000().up(denied as never)).rejects.toThrow(/must run as crewflow/);
    expect(sent).toHaveLength(1);
  });
});
