import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  assertMeasuredFingerprints,
  DISPOSABLE_TEST_DATABASE_MARKER_SQL,
  PLACEHOLDER_FINGERPRINT_PATTERN,
  placeholderFingerprints,
} from './placeholder-fingerprints';
import { structuralCommands } from '../../../engine/core-modules/upgrade/workspace-structure-level';

/** Review C-1c: a structural migration refuses placeholder fingerprints by name, except on a marked disposable test database. */
describe('placeholder workspace fingerprints (review C-1c)', () => {
  const placeholder = '0000000000000000000000000000000000000000000000000000000000000046';
  const measured = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

  it('names a placeholder by its 32 leading zeros; a measured digest is not one', () => {
    expect(PLACEHOLDER_FINGERPRINT_PATTERN.test(placeholder)).toBe(true);
    expect(PLACEHOLDER_FINGERPRINT_PATTERN.test(measured)).toBe(false);
    expect(placeholderFingerprints({ 16: placeholder, 17: measured })).toEqual([`PostgreSQL 16 (${placeholder})`]);
    expect(placeholderFingerprints({ 16: measured, 17: measured, 18: measured })).toEqual([]);
  });

  /**
   * MERGE GATE (review round 3, step 7): main's required checks (ci-security / ci-server / ci-worker / ci-e2e / ci-pdf-equality
   * gate) build only disposable databases, where the migrations allow placeholders so CI can measure them; no required check
   * would otherwise notice one. This unit test runs in the required ci-server gate (rab-server unit suite) and FAILS while any
   * declared workspace fingerprint of any level and major matches ^0{32}: by design it stays red on this chain until the
   * measured [lNN-fp] values are committed. Do not skip or relax it to merge.
   */
  it('MERGE GATE: no declared workspace structure fingerprint is a placeholder (^0{32}), any level, any major', () => {
    const placeholders = structuralCommands().flatMap((s) => placeholderFingerprints(s.structure.fingerprints).map((p) => `level ${s.structure.level}: ${p}`));
    expect(placeholders).toEqual([]);
  });

  it('refuses with every placeholder named, after one catalog-only marker read, on a database without the marker', async () => {
    const queries: string[] = [];
    const query = async (sql: string) => {
      queries.push(sql);
      return [{ disposable: false }];
    };
    await expect(assertMeasuredFingerprints(query, 'WorkspacePayrollRunTransitionGuard1786723510000', 27, { 16: placeholder, 17: measured })).rejects.toThrow(
      `WorkspacePayrollRunTransitionGuard1786723510000: refusing to run up(): the level-27 fingerprints are PLACEHOLDERS, not measured values: PostgreSQL 16 (${placeholder}).`,
    );
    expect(queries).toEqual([DISPOSABLE_TEST_DATABASE_MARKER_SQL]);
    // an unreadable or missing marker row fails closed too
    await expect(assertMeasuredFingerprints(async () => [], 'M', 28, { 16: placeholder })).rejects.toThrow(/PLACEHOLDERS/);
    await expect(assertMeasuredFingerprints(async () => [{ disposable: null }], 'M', 28, { 16: placeholder })).rejects.toThrow(/PLACEHOLDERS/);
  });

  it('measured values never query; a marked disposable test database is allowed (with a warning)', async () => {
    const none = jest.fn();
    await expect(assertMeasuredFingerprints(none, 'M', 28, { 16: measured })).resolves.toBeUndefined();
    expect(none).not.toHaveBeenCalled();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(assertMeasuredFingerprints(async () => [{ disposable: true }], 'M', 28, { 16: placeholder })).resolves.toBeUndefined();
      expect(String(warn.mock.calls[0]![0])).toMatch(/placeholder fingerprints .* disposable test database only/);
    } finally {
      warn.mockRestore();
    }
  });

  it('the marker is the DATABASE-level setting from the catalog (never a session SET), read-only', () => {
    expect(DISPOSABLE_TEST_DATABASE_MARKER_SQL).toMatch(/pg_catalog\.pg_db_role_setting/);
    expect(DISPOSABLE_TEST_DATABASE_MARKER_SQL).toMatch(/s\.setrole = 0/);
    expect(DISPOSABLE_TEST_DATABASE_MARKER_SQL).not.toMatch(/current_setting/);
    expect(DISPOSABLE_TEST_DATABASE_MARKER_SQL.replace(/'[^']*'/g, "''")).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|GRANT|SET)\b/i);
  });

  it.each([
    ['1786722130000-WorkspaceAttendanceCorrectionInsertOnly.ts'],
    ['1786723510000-WorkspacePayrollRunTransitionGuard.ts'],
  ])('%s checks it in up() before the provision function is replaced', (file) => {
    const src = readFileSync(join(__dirname, '..', 'core', 'migrations', file), 'utf8');
    const up = src.slice(src.indexOf('public async up('), src.indexOf('public async down('));
    const check = up.indexOf('await assertMeasuredFingerprints((sql, params) => queryRunner.query(sql, params), this.name, LEVEL, structure.fingerprints);');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(up.indexOf('provisionWorkspaceFunctionLevelSql('));
    expect(check).toBeLessThan(up.indexOf('this.inTransaction('));
  });
});
