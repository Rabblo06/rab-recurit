import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { collectSizeReport, createSizeReportClient, formatSizeReport } from '../../database/typeorm/scripts/size-report';

/**
 * Idle-quiet E — the read-only size report against real PostgreSQL. The session comes from the report's own factory call
 * (default_transaction_read_only=on). It is opened here with the SUPERUSER fixture URL on purpose: even an identity that
 * may write anything cannot write through this session, so the report is read-only by construction, not by grants.
 */
// Review 3c: never skipped. The gate validates the TEST database pair and THROWS when it is missing or invalid (it never
// returns false), so this file either runs against a real database or fails; there is no describe.skip path.
integrationTestDatabaseReady();
jest.setTimeout(60_000);

describe('size report (read-only)', () => {
  let client: Client;

  beforeAll(async () => {
    client = createSizeReportClient(resolveIntegrationTestDatabase(process.env).adminUrl);
    await client.connect();
  });
  afterAll(async () => {
    await client?.end();
  });

  it('reports the database size, the largest tables and indexes and dead tuples, without printing the URL', async () => {
    const report = await collectSizeReport(client, 10);
    expect(report.databaseBytes).toBeGreaterThan(0);
    expect(report.tables.length).toBeGreaterThan(0);
    expect(report.tables.length).toBeLessThanOrEqual(10);
    expect(report.indexes.length).toBeGreaterThan(0);
    expect(report.tables.map((t) => `${t.schema}.${t.name}`)).not.toContain('pg_catalog.pg_class');
    const text = formatSizeReport(report).join('\n');
    const url = new URL(resolveIntegrationTestDatabase(process.env).adminUrl);
    expect(text).not.toContain(url.host);
    if (url.password) expect(text).not.toContain(decodeURIComponent(url.password));
    if (url.username) expect(text).not.toContain(`${decodeURIComponent(url.username)}@`);
  });

  it('a write through the report session fails (25006), outside and inside a transaction, and leaves nothing behind', async () => {
    expect((await client.query(`SHOW default_transaction_read_only`)).rows[0].default_transaction_read_only).toBe('on');
    await expect(client.query(`CREATE TABLE public.size_report_write_probe (id int)`)).rejects.toMatchObject({ code: '25006' });
    await expect(client.query(`CREATE TEMP TABLE size_report_write_probe (id int)`)).rejects.toMatchObject({ code: '25006' });
    await client.query('BEGIN');
    try {
      await expect(client.query(`INSERT INTO core.audit_log SELECT * FROM core.audit_log WHERE false`)).rejects.toMatchObject({ code: '25006' });
    } finally {
      await client.query('ROLLBACK');
    }
    expect((await client.query(`SELECT to_regclass('public.size_report_write_probe') AS t`)).rows[0].t).toBeNull();
  });
});
