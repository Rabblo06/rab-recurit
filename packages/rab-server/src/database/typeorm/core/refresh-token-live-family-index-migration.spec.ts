import { QueryRunner } from 'typeorm';

import { RefreshTokenLiveFamilyIndex1786724340000 } from './migrations/1786724340000-RefreshTokenLiveFamilyIndex';

/**
 * RefreshTokenLiveFamilyIndex1786724340000 builds its index CONCURRENTLY only. Inside a forced transaction (a CLI run with
 * `-t all`) a plain CREATE INDEX would hold a SHARE lock on core.refresh_token for the whole build and block every login,
 * refresh and logout, so up() must refuse there before it sends a single statement; down() keeps the plain DROP for
 * migration:revert. An INVALID leftover of a failed concurrent build is dropped and rebuilt. Unit test with a recording
 * QueryRunner (no database); the real build and the plans are refresh-token-live-family-index.integration.spec.ts.
 */
const APPROVED_CREATE = 'CREATE INDEX CONCURRENTLY IF NOT EXISTS refresh_token_live_family_idx ON core.refresh_token (family_id) WHERE revoked_at IS NULL';

function runner(isTransactionActive: boolean, indexState: 'ABSENT' | 'VALID' | 'INVALID' = 'ABSENT', authorised = true) {
  const sql: string[] = [];
  let state = indexState;
  const query = jest.fn(async (text: string) => {
    sql.push(text.replace(/\s+/g, ' ').trim());
    if (text.includes('pg_has_role')) return [{ ok: authorised }];
    if (text.includes('FROM pg_index')) {
      if (state === 'ABSENT') return [];
      return [{ valid: state === 'VALID', ready: state === 'VALID' }];
    }
    if (/^DROP INDEX /.test(text)) state = 'ABSENT';
    if (/^CREATE INDEX /.test(text)) state = 'VALID';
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

  it('up() outside a transaction builds exactly the owner-approved statement, CONCURRENTLY, never the locking form', async () => {
    const { qr, sql } = runner(false);
    await migration.up(qr);
    expect(sql.filter((s) => s.startsWith('CREATE INDEX'))).toEqual([APPROVED_CREATE]);
    expect(sql.some((s) => /^CREATE INDEX (?!CONCURRENTLY)/.test(s))).toBe(false);
    expect(sql.filter((s) => s.startsWith('DROP INDEX'))).toEqual([]);
    expect(sql).toContain("SET lock_timeout = '60s'");
    expect(sql[sql.length - 1]).toBe('RESET lock_timeout');
  });

  it('up() drops an INVALID leftover of a failed concurrent build (CONCURRENTLY) and rebuilds it', async () => {
    const { qr, sql } = runner(false, 'INVALID');
    await migration.up(qr);
    expect(sql.filter((s) => /^(CREATE|DROP) INDEX/.test(s))).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS core.refresh_token_live_family_idx',
      APPROVED_CREATE,
    ]);
  });

  it('up() on an already VALID index sends no DDL (re-run is a no-op)', async () => {
    const { qr, sql } = runner(false, 'VALID');
    await migration.up(qr);
    expect(sql.filter((s) => /^(CREATE|DROP) INDEX/.test(s))).toEqual([]);
  });

  it('up() refuses a login that is not the table owner (rab_secure_owner) or a member of it, before any DDL', async () => {
    const { qr, sql } = runner(false, 'ABSENT', false);
    await expect(migration.up(qr)).rejects.toThrow(/must run as rab_secure_owner/);
    expect(sql.filter((s) => /^(CREATE|DROP) INDEX|^SET /.test(s))).toEqual([]);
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
