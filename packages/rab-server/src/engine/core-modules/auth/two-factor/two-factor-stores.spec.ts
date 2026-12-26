import { EntityManager } from 'typeorm';

import {
  ISSUED_RECOVERY_CODE_CONSUME_SQL,
  ISSUED_RECOVERY_CODE_INSERT_SQL,
  ISSUED_RECOVERY_CODE_PEEK_SQL,
  ISSUED_RECOVERY_CODE_REVOKE_LIVE_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_LOCK_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_READ_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_SHARE_SQL,
  ORGANISATION_REQUIRE_TWO_FACTOR_WRITE_SQL,
} from '../../../../database/typeorm/core/mfa-issued-recovery-code-sql';
import { ISSUED_RECOVERY_CODE_TTL_MS } from '../mfa/recovery-codes';
import { SqlIssuedRecoveryCodeStore, SqlOrganisationTwoFactorRequirementStore } from './two-factor-stores';

/** A fake manager that answers each statement from a script and records the calls (the SQL itself is pinned elsewhere). */
function fakeManager(answers: Array<unknown>) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const manager = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      return answers.shift();
    },
  } as unknown as EntityManager;
  return { manager, calls };
}

describe('SqlOrganisationTwoFactorRequirementStore (TW-2 runtime revision 2)', () => {
  const store = new SqlOrganisationTwoFactorRequirementStore();

  it('reads the bound organisation’s switch', async () => {
    const { manager, calls } = fakeManager([[{ require_two_factor: true }]]);
    expect(await store.read(manager, 'org-1')).toBe(true);
    expect(calls).toEqual([{ sql: ORGANISATION_REQUIRE_TWO_FACTOR_READ_SQL, params: ['org-1'] }]);
  });

  it('FAIL CLOSED (#512 review L4): an invisible organisation THROWS, never reads as "not required"', async () => {
    const { manager } = fakeManager([[]]);
    await expect(store.read(manager, 'org-1')).rejects.toThrow(/not visible/);
  });

  it('H98 E: readForShare runs the share-locked read and fails closed the same way', async () => {
    const on = fakeManager([[{ require_two_factor: true }]]);
    expect(await store.readForShare(on.manager, 'org-1')).toBe(true);
    expect(on.calls).toEqual([{ sql: ORGANISATION_REQUIRE_TWO_FACTOR_SHARE_SQL, params: ['org-1'] }]);
    const off = fakeManager([[{ require_two_factor: false }]]);
    expect(await store.readForShare(off.manager, 'org-1')).toBe(false);
    await expect(store.readForShare(fakeManager([[]]).manager, 'org-1')).rejects.toThrow(/not visible/);
  });

  it('write: locked read of the previous value, then the update; an invisible organisation changes nothing', async () => {
    const ok = fakeManager([[{ require_two_factor: false }], [[], 1]]);
    expect(await store.write(ok.manager, 'org-1', true)).toEqual({ previous: false });
    expect(ok.calls).toEqual([
      { sql: ORGANISATION_REQUIRE_TWO_FACTOR_LOCK_SQL, params: ['org-1'] },
      { sql: ORGANISATION_REQUIRE_TWO_FACTOR_WRITE_SQL, params: ['org-1', true] },
    ]);
    const none = fakeManager([[]]);
    expect(await store.write(none.manager, 'org-x', true)).toBeNull();
    expect(none.calls).toHaveLength(1);
  });
});

describe('SqlIssuedRecoveryCodeStore (TW-5 §5.4 revision 4)', () => {
  const store = new SqlIssuedRecoveryCodeStore();

  it('issue: revokes every live code of the member, then inserts the hash (the database sets the 1-hour deadline)', async () => {
    const { manager, calls } = fakeManager([[[], 1], []]);
    const before = Date.now();
    const { expiresAt } = await store.issue(manager, { userId: 'u', organisationId: 'o', issuedBy: 'ceo', codeHash: 'h', ttlMs: ISSUED_RECOVERY_CODE_TTL_MS });
    expect(calls).toEqual([
      { sql: ISSUED_RECOVERY_CODE_REVOKE_LIVE_SQL, params: ['u'] },
      { sql: ISSUED_RECOVERY_CODE_INSERT_SQL, params: ['u', 'ceo', 'h'] },
    ]);
    // The organisation is never a parameter: every statement uses core.current_org().
    expect(calls.flatMap((c) => c.params)).not.toContain('o');
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + ISSUED_RECOVERY_CODE_TTL_MS);
  });

  it('issue refuses any lifetime but the reviewed hour (nothing is written)', async () => {
    const { manager, calls } = fakeManager([]);
    await expect(store.issue(manager, { userId: 'u', organisationId: 'o', issuedBy: 'ceo', codeHash: 'h', ttlMs: 2 * ISSUED_RECOVERY_CODE_TTL_MS })).rejects.toThrow(/1 hour/);
    expect(calls).toHaveLength(0);
  });

  it('findRedeemable: the locking peek; no row → null', async () => {
    const hit = fakeManager([[{ id: 'c1', issued_by: 'ceo' }]]);
    expect(await store.findRedeemable(hit.manager, 'u', 'h')).toEqual({ id: 'c1', issuedBy: 'ceo' });
    expect(hit.calls).toEqual([{ sql: ISSUED_RECOVERY_CODE_PEEK_SQL, params: ['u', 'h'] }]);
    expect(await store.findRedeemable(fakeManager([[]]).manager, 'u', 'h')).toBeNull();
  });

  it('consume: true only when exactly the peeked row flipped used_at (single use)', async () => {
    const won = fakeManager([[[{ id: 'c1' }], 1]]);
    expect(await store.consume(won.manager, 'c1')).toBe(true);
    expect(won.calls).toEqual([{ sql: ISSUED_RECOVERY_CODE_CONSUME_SQL, params: ['c1'] }]);
    expect(await store.consume(fakeManager([[[], 0]]).manager, 'c1')).toBe(false);
  });

  it('revokeAllForUser: reports how many live codes it revoked', async () => {
    expect(await store.revokeAllForUser(fakeManager([[[], 2]]).manager, 'u')).toBe(2);
    expect(await store.revokeAllForUser(fakeManager([[[], 0]]).manager, 'u')).toBe(0);
  });
});
