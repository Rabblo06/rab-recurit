import { QueryRunner } from 'typeorm';

import { RefreshTokenLiveFamilyIndex1786724340000 } from './migrations/1786724340000-RefreshTokenLiveFamilyIndex';

/**
 * RefreshTokenLiveFamilyIndex1786724340000 builds its partial index CONCURRENTLY only. Inside a forced transaction a plain
 * CREATE INDEX would hold a SHARE lock on core.refresh_token for the whole build and block every login and refresh, so
 * up() must refuse there before it sends a single statement; down() keeps the plain DROP for migration:revert. Unit test
 * with a recording QueryRunner (no database).
 */
function runner(isTransactionActive: boolean, indexState: 'ABSENT' | 'VALID' = 'ABSENT', owner = true) {
  const sql: string[] = [];
  const built = new Set<string>();
  const query = jest.fn(async (text: string, params: unknown[] = []) => {
    sql.push(text.replace(/\s+/g, ' ').trim());
    if (text.includes('pg_has_role')) return [{ ok: owner }];
    if (text.includes('FROM pg_index')) return indexState === 'VALID' || built.has(String(params[0])) ? [{ valid: true, ready: true }] : [];
    const created = /^CREATE INDEX (?:CONCURRENTLY )?IF NOT EXISTS (\w+)/.exec(text);
    if (created) built.add(created[1]!);
    return [];
  });
  return { qr: { isTransactionActive, query } as unknown as QueryRunner, sql };
}

describe('RefreshTokenLiveFamilyIndex1786724340000', () => {
  const migration = new RefreshTokenLiveFamilyIndex1786724340000();

  it('is a transaction = false migration', () => {
    expect(migration.transaction).toBe(false);
  });

  it('up() refuses inside a transaction and sends no statement (no plain CREATE INDEX on core.refresh_token)', async () => {
    const { qr, sql } = runner(true);
    await expect(migration.up(qr)).rejects.toThrow(/must run outside a transaction/);
    expect(sql).toEqual([]);
  });

  it('up() refuses when the caller cannot act as the table owner', async () => {
    const { qr, sql } = runner(false, 'ABSENT', false);
    await expect(migration.up(qr)).rejects.toThrow(/must run as rab_secure_owner/);
    expect(sql.some((s) => s.startsWith('CREATE INDEX'))).toBe(false);
  });

  it('up() builds exactly one partial index on the live rows of a family, CONCURRENTLY, and never in the locking form', async () => {
    const { qr, sql } = runner(false);
    await migration.up(qr);
    expect(sql.filter((s) => s.startsWith('CREATE INDEX'))).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS refresh_token_live_family_idx ON core.refresh_token (family_id) WHERE revoked_at IS NULL',
    ]);
    expect(sql.some((s) => /^CREATE INDEX (?!CONCURRENTLY)/.test(s))).toBe(false);
    expect(sql).toContain("SET lock_timeout = '60s'");
    expect(sql[sql.length - 1]).toBe('RESET lock_timeout');
  });

  it('up() drops an INVALID leftover of a failed concurrent build (CONCURRENTLY) and rebuilds it', async () => {
    const sql: string[] = [];
    let state: 'INVALID' | 'ABSENT' | 'VALID' = 'INVALID';
    const query = jest.fn(async (text: string) => {
      sql.push(text.replace(/\s+/g, ' ').trim());
      if (text.includes('pg_has_role')) return [{ ok: true }];
      if (text.includes('FROM pg_index')) return state === 'ABSENT' ? [] : [{ valid: state === 'VALID', ready: state === 'VALID' }];
      if (/^DROP INDEX /.test(text)) state = 'ABSENT';
      if (/^CREATE INDEX /.test(text)) state = 'VALID';
      return [];
    });
    await migration.up({ isTransactionActive: false, query } as unknown as QueryRunner);
    expect(sql.filter((s) => /^(CREATE|DROP) INDEX/.test(s))).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS core.refresh_token_live_family_idx',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS refresh_token_live_family_idx ON core.refresh_token (family_id) WHERE revoked_at IS NULL',
    ]);
  });

  it('up() is a no-op when the index already exists and is valid (re-run safe)', async () => {
    const { qr, sql } = runner(false, 'VALID');
    await migration.up(qr);
    expect(sql.some((s) => s.startsWith('CREATE INDEX') || s.startsWith('DROP INDEX'))).toBe(false);
  });

  it('down() inside a forced transaction (migration:revert) drops with the plain form; outside, CONCURRENTLY', async () => {
    const inTx = runner(true, 'VALID');
    await migration.down(inTx.qr);
    expect(inTx.sql.filter((s) => s.startsWith('DROP INDEX'))).toEqual(['DROP INDEX IF EXISTS core.refresh_token_live_family_idx']);
    const outside = runner(false, 'VALID');
    await migration.down(outside.qr);
    expect(outside.sql.filter((s) => s.startsWith('DROP INDEX'))).toEqual(['DROP INDEX CONCURRENTLY IF EXISTS core.refresh_token_live_family_idx']);
  });
});
