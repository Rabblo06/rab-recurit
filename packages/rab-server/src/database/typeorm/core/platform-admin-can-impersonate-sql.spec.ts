import { PlatformAdminCanImpersonate1786724720000 } from './migrations/1786724720000-PlatformAdminCanImpersonate';
import {
  PLATFORM_ADMIN_CAN_IMPERSONATE_READ_SQL,
  PLATFORM_ADMIN_CAN_IMPERSONATE_UP_SQL,
  PLATFORM_ADMIN_CAN_IMPERSONATE_WRITE_SQL,
  platformAdminCanImpersonateProblems,
} from './platform-admin-can-impersonate-sql';

/** AS-12 (SQL-REVIEW §121 TW-4 rev 3, owner-approved H105): the migration's post-condition and refusals. */
describe('PlatformAdminCanImpersonate1786724720000', () => {
  const ok = { column_ok: true, app_select: true, app_update: true, rls_force: true };

  it('passes only the exact end state (column, both grants, RLS + FORCE, no active admin left without the right)', () => {
    expect(platformAdminCanImpersonateProblems(ok, 0)).toEqual([]);
    expect(platformAdminCanImpersonateProblems(undefined, 0)).toHaveLength(1);
    expect(platformAdminCanImpersonateProblems({ ...ok, column_ok: false }, 0)).toHaveLength(1);
    expect(platformAdminCanImpersonateProblems({ ...ok, app_select: null }, 0)).toHaveLength(1);
    expect(platformAdminCanImpersonateProblems({ ...ok, app_update: false }, 0)).toHaveLength(1);
    expect(platformAdminCanImpersonateProblems({ ...ok, rls_force: false }, 0)).toHaveLength(1);
    expect(platformAdminCanImpersonateProblems(ok, 1)).toHaveLength(1);
    expect(platformAdminCanImpersonateProblems(ok, undefined)).toHaveLength(1);
  });

  it('down() refuses (dropping the column deletes who may use Admin Inspect)', async () => {
    await expect(new PlatformAdminCanImpersonate1786724720000().down()).rejects.toThrow(/refuses/);
  });

  it('up() refuses before any change for a session that cannot SET ROLE rab_secure_owner', async () => {
    const queries: string[] = [];
    const runner = {
      query: async (sql: string) => {
        queries.push(sql);
        return [{ who: 'crewflow', su: false, can_act: false, can_set_secure: false, secure_bad: false, core_owner: 'rab_secure_owner' }];
      },
    };
    await expect(new PlatformAdminCanImpersonate1786724720000().up(runner as never)).rejects.toThrow(/refusing to run as crewflow/);
    expect(queries).toHaveLength(1);
    expect(queries).not.toContain(PLATFORM_ADMIN_CAN_IMPERSONATE_UP_SQL);
  });

  it('the grant is column-level to crewflow_app only; nothing to PUBLIC; the runtime statements touch only the caller-named active row', () => {
    expect(PLATFORM_ADMIN_CAN_IMPERSONATE_UP_SQL).toContain('GRANT SELECT (can_impersonate), UPDATE (can_impersonate) ON core.platform_admin TO crewflow_app;');
    expect(PLATFORM_ADMIN_CAN_IMPERSONATE_UP_SQL).not.toMatch(/PUBLIC|BYPASSRLS|SECURITY DEFINER|DISABLE ROW LEVEL/i);
    expect(PLATFORM_ADMIN_CAN_IMPERSONATE_READ_SQL).toMatch(/WHERE user_id = \$1 AND revoked_at IS NULL$/);
    expect(PLATFORM_ADMIN_CAN_IMPERSONATE_WRITE_SQL).toMatch(/WHERE user_id = \$1 AND revoked_at IS NULL$/);
  });
});
