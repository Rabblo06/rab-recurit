import { collectSizeReport, formatSizeReport, safeErrorText, SIZE_REPORT_SQL, topFromArgv } from './size-report';

/** Idle-quiet E — the size report's pure parts and its read-only refusal (the real-database proof is size-report.integration.spec.ts). */
describe('size report', () => {
  const fakeClient = (readOnly: string) => {
    const calls: string[] = [];
    const query = jest.fn(async (sql: string) => {
      calls.push(sql.trim().split(/\s+/).slice(0, 2).join(' '));
      if (sql === SIZE_REPORT_SQL.readOnlyCheck) return { rows: [{ default_transaction_read_only: readOnly }] };
      if (sql === SIZE_REPORT_SQL.databaseSize) return { rows: [{ bytes: String(3 * 1024 ** 3) }] };
      if (sql === SIZE_REPORT_SQL.statsReset) return { rows: [{ reset: '2026-12-01' }] };
      if (sql === SIZE_REPORT_SQL.largestTables) return { rows: [{ schema: 'core', name: 'email_outbox', total_bytes: '2097152', table_bytes: '1048576', index_bytes: '524288', row_estimate: '-1' }] };
      if (sql === SIZE_REPORT_SQL.largestIndexes) return { rows: [{ schema: 'core', table: 'email_outbox', name: 'email_outbox_pkey', bytes: '8192' }] };
      if (sql === SIZE_REPORT_SQL.deadTuples) return { rows: [{ schema: 'core', name: 'worker_due_work', live: '10', dead: '90', last_vacuum: 'never', last_analyze: 'never' }] };
      return { rows: [] };
    });
    return { client: { query } as never, query, calls };
  };

  it('refuses a session that is not read-only, before any other statement', async () => {
    const { client, calls } = fakeClient('off');
    await expect(collectSizeReport(client)).rejects.toThrow(/not read-only/);
    expect(calls).toEqual(['SHOW default_transaction_read_only']);
  });

  it('runs every query inside one BEGIN READ ONLY … COMMIT, bounding --top', async () => {
    const { client, calls, query } = fakeClient('on');
    const report = await collectSizeReport(client, 100_000);
    expect(calls[0]).toBe('SHOW default_transaction_read_only');
    expect(calls[1]).toBe('BEGIN READ');
    expect(calls[calls.length - 1]).toBe('COMMIT');
    for (const [sql, params] of query.mock.calls as unknown as Array<[string, unknown[] | undefined]>) if (params) expect([sql.trim().slice(0, 6), params]).toEqual(['SELECT', [500]]);
    expect(report.tables[0]).toMatchObject({ name: 'email_outbox', rowEstimate: -1 });
    expect(formatSizeReport(report)).toEqual(
      expect.arrayContaining([
        'database size: 3.00 GB',
        '  core.email_outbox  total=2.0 MB  heap=1.0 MB  indexes=512 kB  rows=unknown (never analysed)',
        '  core.email_outbox.email_outbox_pkey  size=8 kB',
        '  core.worker_due_work  dead=90  live=10  last vacuum=never  last analyse=never',
      ]),
    );
  });

  it('every report statement is a catalogue read (SHOW / SELECT), never a write', () => {
    for (const sql of Object.values(SIZE_REPORT_SQL)) {
      expect(sql.trim()).toMatch(/^(SHOW|SELECT)\b/);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|VACUUM|ANALYZE)\b/i);
    }
  });

  it('--top is bounded; errors never echo connection details', () => {
    expect(topFromArgv([])).toBe(20);
    expect(topFromArgv(['--top', '50'])).toBe(50);
    expect(() => topFromArgv(['--top', '0'])).toThrow(/1 to 500/);
    expect(() => topFromArgv(['--top', 'x'])).toThrow(/1 to 500/);
    expect(safeErrorText({ code: '25006', message: 'cannot execute CREATE TABLE in a read-only transaction' })).toBe('SQLSTATE 25006');
    expect(safeErrorText(new Error('connect ECONNREFUSED db.example.test:5432 user=alice password=hunter2'))).toBe('Error');
    expect(safeErrorText(new Error('SIZE_REPORT_DATABASE_URL is required. There is no fallback.'))).toMatch(/^SIZE_REPORT_DATABASE_URL is required/);
  });
});
