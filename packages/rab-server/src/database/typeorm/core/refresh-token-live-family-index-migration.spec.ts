import { QueryRunner } from 'typeorm';

import { RefreshTokenLiveFamilyIndex1786724340000 } from './migrations/1786724340000-RefreshTokenLiveFamilyIndex';
import { LiveFamilyIndexRow, liveFamilyIndexMismatches, REFRESH_TOKEN_LIVE_FAMILY_INDEX } from './refresh-token-live-family-index-sql';

/**
 * RefreshTokenLiveFamilyIndex1786724340000 builds its partial index CONCURRENTLY only. Inside a forced transaction a plain
 * CREATE INDEX would hold a SHARE lock on core.refresh_token for the whole build and block every login and refresh, so
 * up() must refuse there before it sends a single statement; down() keeps the plain DROP for migration:revert, bounded by
 * SET LOCAL lock_timeout (owner decision A2). Every probe verifies the existing index's definition, not only its name, and
 * refuses a same-named index that differs (owner decision A1). Unit test with a recording QueryRunner (no database); the
 * real catalog text on PostgreSQL 16/17/18 is pinned by refresh-token-live-family-index.integration.spec.ts.
 */
type Row = LiveFamilyIndexRow;
/** The catalog row of the approved index, as the probe reads it. */
const APPROVED: Row = {
  valid: true,
  ready: true,
  on_table: true,
  is_unique: false,
  column_count: 1,
  first_column: 'family_id',
  predicate: '(revoked_at IS NULL)',
  indexdef: 'CREATE INDEX refresh_token_live_family_idx ON core.refresh_token USING btree (family_id) WHERE (revoked_at IS NULL)',
};

/** Same-named indexes that are NOT the approved one: each must be refused. */
const WRONG: ReadonlyArray<[string, Row]> = [
  [
    'another column',
    { ...APPROVED, first_column: 'user_id', indexdef: 'CREATE INDEX refresh_token_live_family_idx ON core.refresh_token USING btree (user_id) WHERE (revoked_at IS NULL)' },
  ],
  ['no predicate (not partial)', { ...APPROVED, predicate: null, indexdef: 'CREATE INDEX refresh_token_live_family_idx ON core.refresh_token USING btree (family_id)' }],
  [
    'another predicate',
    { ...APPROVED, predicate: '(revoked_at IS NOT NULL)', indexdef: 'CREATE INDEX refresh_token_live_family_idx ON core.refresh_token USING btree (family_id) WHERE (revoked_at IS NOT NULL)' },
  ],
  [
    'unique',
    { ...APPROVED, is_unique: true, indexdef: 'CREATE UNIQUE INDEX refresh_token_live_family_idx ON core.refresh_token USING btree (family_id) WHERE (revoked_at IS NULL)' },
  ],
  [
    'another table',
    { ...APPROVED, on_table: false, indexdef: 'CREATE INDEX refresh_token_live_family_idx ON core.user_session USING btree (family_id) WHERE (revoked_at IS NULL)' },
  ],
  [
    'an extra column',
    { ...APPROVED, column_count: 2, indexdef: 'CREATE INDEX refresh_token_live_family_idx ON core.refresh_token USING btree (family_id, user_id) WHERE (revoked_at IS NULL)' },
  ],
  ['another access method', { ...APPROVED, indexdef: 'CREATE INDEX refresh_token_live_family_idx ON core.refresh_token USING hash (family_id) WHERE (revoked_at IS NULL)' }],
  [
    'a descending key (only the full definition shows it)',
    { ...APPROVED, indexdef: 'CREATE INDEX refresh_token_live_family_idx ON core.refresh_token USING btree (family_id DESC) WHERE (revoked_at IS NULL)' },
  ],
];

function runner(isTransactionActive: boolean, indexState: 'ABSENT' | 'VALID' = 'ABSENT', owner = true, existing: Row = APPROVED) {
  const sql: string[] = [];
  const built = new Set<string>();
  const query = jest.fn(async (text: string, params: unknown[] = []) => {
    sql.push(text.replace(/\s+/g, ' ').trim());
    if (text.includes('pg_has_role')) return [{ ok: owner }];
    if (text.includes('FROM pg_index')) return indexState === 'VALID' ? [existing] : built.has(String(params[0])) ? [APPROVED] : [];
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
      if (text.includes('FROM pg_index')) return state === 'ABSENT' ? [] : [{ ...APPROVED, valid: state === 'VALID', ready: state === 'VALID' }];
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

  it('down() inside a forced transaction (migration:revert) bounds the plain DROP with SET LOCAL lock_timeout; outside, DROP CONCURRENTLY under the up() lock_timeout', async () => {
    const inTx = runner(true, 'VALID');
    await migration.down(inTx.qr);
    expect(inTx.sql.filter((s) => !s.includes('pg_has_role'))).toEqual([
      "SET LOCAL lock_timeout = '5s'",
      'DROP INDEX IF EXISTS core.refresh_token_live_family_idx',
    ]);
    const outside = runner(false, 'VALID');
    await migration.down(outside.qr);
    expect(outside.sql.filter((s) => !s.includes('pg_has_role'))).toEqual([
      "SET lock_timeout = '60s'",
      'DROP INDEX CONCURRENTLY IF EXISTS core.refresh_token_live_family_idx',
      'RESET lock_timeout',
    ]);
  });

  it('down() outside a transaction resets lock_timeout even when the drop fails', async () => {
    const sql: string[] = [];
    const query = jest.fn(async (text: string) => {
      sql.push(text.replace(/\s+/g, ' ').trim());
      if (text.includes('pg_has_role')) return [{ ok: true }];
      if (/^DROP INDEX /.test(text)) throw new Error('canceling statement due to lock timeout');
      return [];
    });
    await expect(migration.down({ isTransactionActive: false, query } as unknown as QueryRunner)).rejects.toThrow(/lock timeout/);
    expect(sql[sql.length - 1]).toBe('RESET lock_timeout');
  });

  it('down() refuses when the caller cannot act as the table owner, before any statement that changes anything', async () => {
    const { qr, sql } = runner(true, 'VALID', false);
    await expect(migration.down(qr)).rejects.toThrow(/must run as rab_secure_owner/);
    expect(sql.some((s) => s.startsWith('DROP INDEX') || s.includes('lock_timeout'))).toBe(false);
  });

  describe('A1: the existing index is verified by definition, not by name', () => {
    it('the approved catalog row has no mismatch, and the expected constants are the owner-approved definition', () => {
      expect(liveFamilyIndexMismatches(APPROVED)).toEqual([]);
      expect(REFRESH_TOKEN_LIVE_FAMILY_INDEX.indexdef).toBe(APPROVED.indexdef);
      expect(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${REFRESH_TOKEN_LIVE_FAMILY_INDEX.name} ${REFRESH_TOKEN_LIVE_FAMILY_INDEX.definition}`).toBe(
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS refresh_token_live_family_idx ON core.refresh_token (family_id) WHERE revoked_at IS NULL',
      );
    });

    it('the probe is read-only: one SELECT on the catalog with the name bound as $1', async () => {
      const { qr, sql } = runner(false, 'VALID');
      await migration.up(qr);
      const probes = sql.filter((s) => s.includes('FROM pg_index'));
      expect(probes.length).toBeGreaterThan(0);
      for (const p of probes) {
        expect(p).toMatch(/^SELECT /);
        expect(p).not.toMatch(/\b(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|GRANT|REVOKE|SET)\b/);
        expect(p).toContain('pg_get_indexdef(i.indexrelid)');
        expect(p).toContain("to_regclass('core.refresh_token')");
        expect(p).toContain('pg_get_expr(i.indpred, i.indrelid)');
        expect(p).toContain('i.indisunique');
        expect(p).toContain("n.nspname = 'core' AND c.relname = $1");
      }
    });

    it.each(WRONG)('up() refuses a VALID same-named index with %s, and drops, builds and records nothing', async (_label, row) => {
      expect(liveFamilyIndexMismatches(row).length).toBeGreaterThan(0);
      const { qr, sql } = runner(false, 'VALID', true, row);
      await expect(migration.up(qr)).rejects.toThrow(/already exists but is not the approved index/);
      expect(sql.some((s) => s.startsWith('CREATE INDEX') || s.startsWith('DROP INDEX'))).toBe(false);
      expect(sql[sql.length - 1]).toBe('RESET lock_timeout');
    });

    it.each(WRONG)('up() refuses an INVALID same-named index with %s instead of dropping it', async (_label, row) => {
      const { qr, sql } = runner(false, 'VALID', true, { ...row, valid: false });
      await expect(migration.up(qr)).rejects.toThrow(/already exists but is not the approved index/);
      expect(sql.some((s) => s.startsWith('CREATE INDEX') || s.startsWith('DROP INDEX'))).toBe(false);
    });

    it('up() refuses when a different same-named index appears between the probe and the build (IF NOT EXISTS skipped it)', async () => {
      const sql: string[] = [];
      let probes = 0;
      const query = jest.fn(async (text: string) => {
        sql.push(text.replace(/\s+/g, ' ').trim());
        if (text.includes('pg_has_role')) return [{ ok: true }];
        if (text.includes('FROM pg_index')) return (probes += 1) <= 2 ? [] : [WRONG[0]![1]];
        return [];
      });
      await expect(migration.up({ isTransactionActive: false, query } as unknown as QueryRunner)).rejects.toThrow(/column: expected family_id, found user_id/);
    });

    it('a missing core.refresh_token (on_table NULL) is a mismatch, never a match', () => {
      expect(liveFamilyIndexMismatches({ ...APPROVED, on_table: null })).toEqual(['table: not on core.refresh_token']);
    });
  });
});
