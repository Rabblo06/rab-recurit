import { EntityManager } from 'typeorm';

import { AdminInspectService } from './admin-inspect.service';

/**
 * #573 security review L-2: `endAllForAdminTx` ends the admin's open inspect sessions under THAT admin's organisation
 * (the rows' own, RLS-scoped), then restores the caller's binding, also when the update fails. Only existing statements.
 */
function fakeManager(opts: { membership: string | null; previous: string | null; updateFails?: boolean; abortAfterFailure?: boolean; ended?: number }) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  let aborted = false;
  const manager = {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (aborted) throw new Error('current transaction is aborted, commands ignored until end of transaction block');
      if (sql.includes('resolve_membership_for_user')) return opts.membership ? [{ organisation_id: opts.membership }] : [];
      if (sql.includes('current_setting')) return [{ previous: opts.previous }];
      if (sql.startsWith('UPDATE core.admin_inspect_session')) {
        if (opts.updateFails) {
          if (opts.abortAfterFailure) aborted = true;
          throw new Error('update failed');
        }
        return [[], opts.ended ?? 0];
      }
      return [];
    }),
  } as unknown as EntityManager;
  return { manager, calls };
}

const service = () => new AdminInspectService({} as never, {} as never, {} as never);
const ADMIN = '11111111-1111-4111-8111-111111111111';

describe('AdminInspectService.endAllForAdminTx (#573 review L-2)', () => {
  it("binds the target admin's organisation for the update, then restores the caller's", async () => {
    const { manager, calls } = fakeManager({ membership: 'org-of-target', previous: 'org-of-actor', ended: 1 });
    await expect(service().endAllForAdminTx(manager, ADMIN)).resolves.toBe(1);
    expect(calls.map((c) => [c.sql.replace(/\s+/g, ' ').trim(), c.params])).toEqual([
      ['SELECT organisation_id FROM core.resolve_membership_for_user($1)', [ADMIN]],
      ["SELECT current_setting('rab.organisation_id', true) AS previous", undefined],
      ["SELECT set_config('rab.organisation_id', $1, true)", ['org-of-target']],
      ['UPDATE core.admin_inspect_session SET ended_at = now() WHERE admin_user_id = $1 AND ended_at IS NULL', [ADMIN]],
      ["SELECT set_config('rab.organisation_id', $1, true)", ['org-of-actor']],
    ]);
  });

  it("restores the caller's binding when the update fails, and rethrows (the caller's transaction rolls back)", async () => {
    const { manager, calls } = fakeManager({ membership: 'org-of-target', previous: null, updateFails: true });
    await expect(service().endAllForAdminTx(manager, ADMIN)).rejects.toThrow('update failed');
    expect(calls[calls.length - 1]).toEqual({ sql: "SELECT set_config('rab.organisation_id', $1, true)", params: [''] });
  });

  it('#573 delta L-4: when the update fails and the transaction is aborted, the ORIGINAL error comes out (the failed restore is swallowed)', async () => {
    const { manager, calls } = fakeManager({ membership: 'org-of-target', previous: 'org-of-actor', updateFails: true, abortAfterFailure: true });
    await expect(service().endAllForAdminTx(manager, ADMIN)).rejects.toThrow('update failed');
    // The restore was still attempted once (and failed with 25P02-like text, which never surfaces).
    expect(calls[calls.length - 1]).toEqual({ sql: "SELECT set_config('rab.organisation_id', $1, true)", params: ['org-of-actor'] });
  });

  it('an unknown user has no sessions: nothing is rebound or updated', async () => {
    const { manager, calls } = fakeManager({ membership: null, previous: 'org-of-actor' });
    await expect(service().endAllForAdminTx(manager, ADMIN)).resolves.toBe(0);
    expect(calls).toHaveLength(1);
  });
});
