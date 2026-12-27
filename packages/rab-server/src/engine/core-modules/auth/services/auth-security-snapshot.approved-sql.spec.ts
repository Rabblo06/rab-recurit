import type { EntityManager } from 'typeorm';

import { AuthSecuritySnapshotService } from './auth-security-snapshot.service';
import { SessionValidityService } from './session-validity.service';
import type { EnvironmentService } from '../../environment/environment.service';

/**
 * Recruit §7 PR B: the SQL the owner approved (H47, SQL-REVIEW §100 = plan-docs/s6-SQL-DRAFT.md) must be what runs,
 * byte-for-byte, as PostgreSQL receives it (the rendered text, `LAST_SEEN_BUMP_THRESHOLD` interpolated). Any edit to either
 * statement fails here and goes back to the lead and the owner first.
 */
const S6_1_APPROVED = `WITH user_row AS (
         -- Owner 0g: a soft-deleted account has no security row (status NULL → 401 below), whatever its status column says.
         SELECT status, must_reset_password FROM core."user" WHERE id = $1 AND deleted_at IS NULL LIMIT 1
       ),
       role_keys AS (
         SELECT array_agg(DISTINCT r.key) AS keys
           FROM core.user_role ur
           JOIN core.role r ON r.id = ur.role_id
          WHERE ur.user_id = $1
       ),
       platform_admin AS (
         SELECT core.is_active_platform_admin($1) AS is_admin
       ),
       maintenance AS (
         SELECT maintenance_mode_enabled FROM core.platform_config WHERE organisation_id = $2
       ),
       org_suspension AS (
         SELECT suspended_at FROM core.organisation WHERE id = $2
       ),
       effective AS (
         -- §76a: THE single definition (core.effective_permission_keys, SECURITY INVOKER: this transaction's RLS applies):
         -- role grants visible under RLS (G5) plus the CEO role's role-wide category keys, minus revokes (a revoke in a
         -- category also switches that category's role-wide expansion off), plus grants.
         SELECT array_agg(k) AS keys FROM core.effective_permission_keys($1) AS k
       ),
       live AS (
         SELECT 1 FROM core.refresh_token
          WHERE family_id = $3
            AND user_id = $1
            AND organisation_id = $2
            AND revoked_at IS NULL
            AND family_expires_at > now()
          LIMIT 1
       ),
       session_row AS (
         SELECT revoked_at, idle_expires_at, last_seen_at, web_session_token_hash, absolute_expires_at FROM core.user_session WHERE id = $3 LIMIT 1
       )
       SELECT
         (SELECT status FROM user_row) AS status,
         COALESCE((SELECT must_reset_password FROM user_row), false) AS must_reset_password,
         (SELECT keys FROM role_keys) AS roles,
         COALESCE((SELECT is_admin FROM platform_admin), false) AS is_platform_admin,
         COALESCE((SELECT maintenance_mode_enabled FROM maintenance), false) AS maintenance_enabled,
         (SELECT suspended_at FROM org_suspension) IS NOT NULL AS organisation_suspended,
         (SELECT keys FROM effective) AS effective_permissions,
         EXISTS (SELECT 1 FROM live) AS live,
         EXISTS (SELECT 1 FROM session_row) AS session_exists,
         EXISTS (SELECT 1 FROM session_row WHERE revoked_at IS NOT NULL) AS session_revoked,
         EXISTS (SELECT 1 FROM session_row WHERE idle_expires_at IS NOT NULL AND idle_expires_at <= now()) AS idle_expired,
         ($4::text IS NOT NULL AND NOT EXISTS (SELECT 1 FROM session_row WHERE web_session_token_hash = $4::text)) AS credential_mismatch,
         EXISTS (SELECT 1 FROM session_row WHERE revoked_at IS NULL AND last_seen_at < now() - interval '5 minutes') AS bump_due,
         now() AS db_now,
         (SELECT idle_expires_at FROM session_row) AS idle_expires_at,
         (SELECT absolute_expires_at FROM session_row) AS absolute_expires_at`;

const S6_2_APPROVED = `WITH live AS (
         SELECT 1 FROM core.refresh_token
          WHERE family_id = $1 AND user_id = $2 AND organisation_id = $3
            AND revoked_at IS NULL AND family_expires_at > now()
          LIMIT 1
       ),
       session_row AS (SELECT 1 FROM core.user_session WHERE id = $1 LIMIT 1),
       session_revoked AS (SELECT 1 FROM core.user_session WHERE id = $1 AND revoked_at IS NOT NULL LIMIT 1),
       session_idle_expired AS (
         SELECT 1 FROM core.user_session WHERE id = $1 AND idle_expires_at IS NOT NULL AND idle_expires_at <= now() LIMIT 1
       )
       SELECT
         EXISTS (SELECT 1 FROM live) AS live,
         EXISTS (SELECT 1 FROM session_row) AS session_exists,
         EXISTS (SELECT 1 FROM session_revoked) AS session_revoked,
         EXISTS (SELECT 1 FROM session_idle_expired) AS idle_expired`;

function recordingManager(row: Record<string, unknown>) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const manager = {
    query: jest.fn(async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return [row];
    }),
  } as unknown as EntityManager;
  return { manager, calls };
}

describe('S6-1 / S6-2: the statements are exactly the approved text', () => {
  it('S6-1: loadSecurityAndLivenessRow sends the approved statement with the same four parameters', async () => {
    const service = new AuthSecuritySnapshotService({} as never, {} as never, {} as never, {} as never, {} as never);
    const { manager, calls } = recordingManager({ status: 'ACTIVE' });
    await (service as unknown as { loadSecurityAndLivenessRow: (...a: unknown[]) => Promise<unknown> }).loadSecurityAndLivenessRow(
      manager,
      'u-1',
      'o-1',
      's-1',
      null,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toBe(S6_1_APPROVED);
    expect(calls[0]!.params).toEqual(['u-1', 'o-1', 's-1', null]);
  });

  it('S6-2: assertActiveReadOnly (the re-check after a fill) is the approved, unchanged text', async () => {
    const env = { get: () => false } as unknown as EnvironmentService;
    const service = new SessionValidityService(env);
    const { manager, calls } = recordingManager({ live: true, session_exists: true, session_revoked: false, idle_expired: false });
    await service.assertActiveReadOnly(manager, { sid: 's-1', userId: 'u-1', organisationId: 'o-1' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toBe(S6_2_APPROVED);
    expect(calls[0]!.params).toEqual(['s-1', 'u-1', 'o-1']);
  });
});
