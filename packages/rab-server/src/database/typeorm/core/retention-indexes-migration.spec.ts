import { QueryRunner } from 'typeorm';

import { RetentionIndexes1786724550000 } from './migrations/1786724550000-RetentionIndexes';
import { RETENTION_INDEXES, retentionIndexMismatches } from './retention-indexes-sql';

/**
 * RetentionIndexes1786724550000 (SQL-REVIEW §93.0): CONCURRENTLY only, the INVALID-retry handling, a same-named index
 * recognised by its definition (never by name only), the owner post-check and per-table authority. Unit test with a
 * recording QueryRunner (no database); the real build is pinned by retention-indexes.integration.spec.ts.
 */
type Row = Record<string, unknown>;
const approvedRow = (name: string, over: Row = {}): Row => {
  const index = RETENTION_INDEXES.find((i) => i.name === name)!;
  return {
    valid: true,
    ready: true,
    table_name: index.table,
    table_schema: 'core',
    index_owner: index.owner,
    table_owner: index.owner,
    method: 'btree',
    is_unique: false,
    partial: false,
    expression: false,
    columns: [...index.columns],
    ...over,
  };
};

function runner(isTransactionActive: boolean, existing: Record<string, Row> = {}, authority: Record<string, boolean> = {}) {
  const sql: string[] = [];
  const state: Record<string, Row> = { ...existing };
  const query = jest.fn(async (text: string, params: unknown[] = []) => {
    sql.push(text.replace(/\s+/g, ' ').trim());
    if (text.includes('pg_has_role')) return [{ ok: authority[String(params[0])] ?? true }];
    if (text.includes('FROM pg_index')) return state[String(params[0])] ? [state[String(params[0])]] : [];
    const created = /^CREATE INDEX (?:CONCURRENTLY )?IF NOT EXISTS (\w+)/.exec(text);
    if (created) state[created[1]!] = approvedRow(created[1]!);
    const dropped = /^DROP INDEX (?:CONCURRENTLY )?IF EXISTS core\.(\w+)/.exec(text);
    if (dropped) delete state[dropped[1]!];
    return [];
  });
  return { qr: { isTransactionActive, query } as unknown as QueryRunner, sql };
}

describe('RetentionIndexes1786724550000', () => {
  const migration = new RetentionIndexes1786724550000();

  it('is a transaction = false migration with exactly the two §93.0 indexes', () => {
    expect(migration.transaction).toBe(false);
    expect(RETENTION_INDEXES.map((i) => `${i.name} ${i.definition}`)).toEqual([
      'notification_org_created_idx ON core.notification (organisation_id, created_at)',
      'login_history_created_at_idx ON core.login_history (created_at)',
    ]);
  });

  it('up() refuses inside a transaction and sends no statement', async () => {
    const { qr, sql } = runner(true);
    await expect(migration.up(qr)).rejects.toThrow(/must run outside a transaction/);
    expect(sql).toEqual([]);
  });

  it('up() builds both CONCURRENTLY, never in the locking form, under a 60 s lock_timeout', async () => {
    const { qr, sql } = runner(false);
    await migration.up(qr);
    expect(sql.filter((s) => s.startsWith('CREATE INDEX'))).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS notification_org_created_idx ON core.notification (organisation_id, created_at)',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS login_history_created_at_idx ON core.login_history (created_at)',
    ]);
    expect(sql.some((s) => /^CREATE INDEX (?!CONCURRENTLY)/.test(s))).toBe(false);
    expect(sql).toContain("SET lock_timeout = '60s'");
    expect(sql[sql.length - 1]).toBe('RESET lock_timeout');
  });

  it('checks authority against each table owner (crewflow, rab_secure_owner) before any DDL', async () => {
    const { qr, sql } = runner(false, {}, { rab_secure_owner: false });
    await expect(migration.up(qr)).rejects.toThrow(/must run as rab_secure_owner/);
    expect(sql.filter((s) => /^(CREATE|DROP|SET)/.test(s))).toEqual([]);
  });

  it('re-run on the built state sends no CREATE or DROP', async () => {
    const { qr, sql } = runner(false, { notification_org_created_idx: approvedRow('notification_org_created_idx'), login_history_created_at_idx: approvedRow('login_history_created_at_idx') });
    await migration.up(qr);
    expect(sql.filter((s) => /^(CREATE|DROP) INDEX/.test(s))).toEqual([]);
  });

  it('an INVALID approved index from a failed build is dropped CONCURRENTLY and rebuilt', async () => {
    const { qr, sql } = runner(false, { notification_org_created_idx: approvedRow('notification_org_created_idx', { valid: false }) });
    await migration.up(qr);
    expect(sql.filter((s) => /^(CREATE|DROP) INDEX/.test(s)).slice(0, 2)).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS core.notification_org_created_idx',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS notification_org_created_idx ON core.notification (organisation_id, created_at)',
    ]);
  });

  it.each([
    ['another table', { table_name: 'user_session' }],
    ['other columns', { columns: ['created_at', 'organisation_id'] }],
    ['unique', { is_unique: true }],
    ['partial', { partial: true }],
    ['an expression', { expression: true }],
    ['another method', { method: 'brin' }],
  ])('a same-named index on %s is refused before anything is dropped or built (valid or INVALID)', async (_label, over) => {
    for (const valid of [true, false]) {
      const { qr, sql } = runner(false, { notification_org_created_idx: approvedRow('notification_org_created_idx', { ...over, valid }) });
      await expect(migration.up(qr)).rejects.toThrow(/is not the approved index/);
      expect(sql.filter((s) => /^(CREATE|DROP) INDEX/.test(s))).toEqual([]);
    }
  });

  it('refuses an index whose owner is not the table owner', async () => {
    const { qr } = runner(false, { login_history_created_at_idx: approvedRow('login_history_created_at_idx', { index_owner: 'crewflow' }) });
    await expect(migration.up(qr)).rejects.toThrow(/owned by crewflow/);
  });

  it('down(): CONCURRENTLY outside a transaction; inside one the plain DROP, bounded by SET LOCAL lock_timeout 5 s', async () => {
    const outside = runner(false);
    await migration.down(outside.qr);
    expect(outside.sql.filter((s) => s.startsWith('DROP INDEX'))).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS core.login_history_created_at_idx',
      'DROP INDEX CONCURRENTLY IF EXISTS core.notification_org_created_idx',
    ]);
    const inTx = runner(true);
    await migration.down(inTx.qr);
    expect(inTx.sql.filter((s) => s.startsWith('SET LOCAL') || s.startsWith('DROP INDEX'))).toEqual([
      "SET LOCAL lock_timeout = '5s'",
      'DROP INDEX IF EXISTS core.login_history_created_at_idx',
      'DROP INDEX IF EXISTS core.notification_org_created_idx',
    ]);
  });

  it('retentionIndexMismatches is empty only for the approved definition', () => {
    for (const index of RETENTION_INDEXES) expect(retentionIndexMismatches(index, approvedRow(index.name) as never)).toEqual([]);
  });
});
