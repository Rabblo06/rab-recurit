import { createHash } from 'node:crypto';

import { ADMIN_LIST_AUDIT_EVENTS_SMTP_SQL } from './migrations/1786723600000-AdminAuditSmtpActions';
import {
  ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_RESULT,
  ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_SQL,
  ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_RESULT,
  ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_SQL,
  AdminListPlatformAdminsCanImpersonate1786724730000,
} from './migrations/1786724730000-AdminListPlatformAdminsCanImpersonate';
import {
  ADMIN_LIST_AUDIT_EVENTS_ACCESS_CHANGED_SQL,
  ADMIN_LIST_AUDIT_EVENTS_SMTP_PREVIOUS_SQL,
  AdminAuditAccessChangedAction1786724740000,
} from './migrations/1786724740000-AdminAuditAccessChangedAction';

/**
 * #573 follow-ups, owner-approved 27 Dec 22:40: H126 (SQL-REVIEW §128) and H130 (§133 §2). The function texts are frozen
 * literals; these checks prove the semantic-posture body hashes the migrations (and the PG16/17/18 goldens) expect, that
 * each change is exactly the approved one, and that the self-checks refuse before / roll back after. The real catalog
 * behaviour runs in CI (admin-panel-sql-functions.integration.spec.ts and the posture-drift job).
 */
const bodyMd5 = (sql: string): string => {
  const m = /AS \$fn\$([\s\S]*?)\$fn\$/.exec(sql);
  if (!m) throw new Error('no $fn$ body');
  return createHash('md5').update(`${m[1]}|`).digest('hex');
};

describe('AdminAuditAccessChangedAction1786724740000 (H126, §128)', () => {
  it('down() restores the 1786723600000 function byte for byte, and up() appends exactly the two #573 actions', () => {
    expect(ADMIN_LIST_AUDIT_EVENTS_SMTP_PREVIOUS_SQL).toBe(ADMIN_LIST_AUDIT_EVENTS_SMTP_SQL);
    const old = "'platform_config.smtp_tested', 'platform_config.smtp_stored_password_refused']::text[];";
    const added = "'platform_config.smtp_tested', 'platform_config.smtp_stored_password_refused', 'platform.admin.access_changed', 'admin.inspect_refused']::text[];";
    expect(ADMIN_LIST_AUDIT_EVENTS_ACCESS_CHANGED_SQL).toBe(ADMIN_LIST_AUDIT_EVENTS_SMTP_SQL.replace(old, added));
    expect(ADMIN_LIST_AUDIT_EVENTS_ACCESS_CHANGED_SQL).not.toBe(ADMIN_LIST_AUDIT_EVENTS_SMTP_SQL);
  });

  it('body hashes: before dae5fd09… (the 1786723600000 / golden value), after f7dfbc47…', () => {
    expect(bodyMd5(ADMIN_LIST_AUDIT_EVENTS_SMTP_PREVIOUS_SQL)).toBe('dae5fd09e3bccf4a107a2e8cb42358a8');
    expect(bodyMd5(ADMIN_LIST_AUDIT_EVENTS_ACCESS_CHANGED_SQL)).toBe('f7dfbc479b5dcc9c866febbbe1a7dcf0');
  });

  it('refuses before any change when the current body is not the 1786723600000 one', async () => {
    const queries: string[] = [];
    const runner = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('pg_has_role')) return [{ ok: true }];
        if (sql.includes('FROM pg_catalog.pg_proc')) return [{ owner: 'rab_secure_owner', definer: true, config: 'search_path=pg_catalog, pg_temp', acl: 'x', public_exec: false, body: 'other' }];
        return [];
      },
    };
    await expect(new AdminAuditAccessChangedAction1786724740000().up(runner as never)).rejects.toThrow(/nothing changed/);
    expect(queries).not.toContain(ADMIN_LIST_AUDIT_EVENTS_ACCESS_CHANGED_SQL);
  });
});

describe('AdminListPlatformAdminsCanImpersonate1786724730000 (H130, §133 §2)', () => {
  const identity = { who: 'crewflow_owner', su: false, can_act: true, can_set_secure: true, secure_bad: false, core_owner: 'rab_secure_owner' };
  const state = (over: Record<string, unknown>) => ({
    owner: 'rab_secure_owner',
    definer: true,
    volatility: 's',
    config: 'search_path=pg_catalog, pg_temp',
    acl: '{rab_secure_owner=X/rab_secure_owner,crewflow_app=X/rab_secure_owner}',
    public_exec: false,
    result: ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_RESULT,
    body: 'e8fc2439f772b38d8eea309135c9f957',
    ...over,
  });

  it('the only change is one output column (last) and one select item, and the hashes are the §133 ones', () => {
    expect(bodyMd5(ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_SQL)).toBe('e8fc2439f772b38d8eea309135c9f957');
    expect(bodyMd5(ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_SQL)).toBe('40fdd7bba46b321c9ba75c5a9a3a7403');
    expect(ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_SQL).toBe(
      ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_SQL.replace('"grantedByFirstName" text, "grantedByLastName" text\n', '"grantedByFirstName" text, "grantedByLastName" text,\n        "canImpersonate" boolean\n').replace(
        'g.first_name, g.last_name\n',
        'g.first_name, g.last_name,\n                 pa.can_impersonate\n',
      ),
    );
    expect(ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_RESULT).toBe(`${ADMIN_LIST_PLATFORM_ADMINS_PREVIOUS_RESULT.slice(0, -1)}, "canImpersonate" boolean)`);
    expect(ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_SQL).not.toMatch(/PUBLIC|BYPASSRLS|CASCADE|IF EXISTS/i);
  });

  const runner = (states: Array<Record<string, unknown>>, facts: Record<string, unknown> = identity) => {
    const queries: string[] = [];
    let n = 0;
    return {
      queries,
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('AS can_set_secure')) return [facts];
        if (sql.includes('FROM pg_catalog.pg_proc')) return [states[Math.min(n++, states.length - 1)]];
        return [];
      },
    };
  };

  it('refuses a migrator that cannot SET ROLE rab_secure_owner, before anything changes', async () => {
    const r = runner([state({})], { ...identity, can_set_secure: false, can_act: false });
    await expect(new AdminListPlatformAdminsCanImpersonate1786724730000().up(r as never)).rejects.toThrow(/refusing to run as/);
    expect(r.queries.some((q) => q.startsWith('DROP FUNCTION'))).toBe(false);
  });

  it.each([
    ['another body', { body: 'other' }],
    ['another result type', { result: 'TABLE(x int)' }],
    ['PUBLIC may execute', { public_exec: true }],
    ['not STABLE', { volatility: 'v' }],
  ])('refuses before any change on %s', async (_label, over) => {
    const r = runner([state(over)]);
    await expect(new AdminListPlatformAdminsCanImpersonate1786724730000().up(r as never)).rejects.toThrow(/nothing changed/);
    expect(r.queries.some((q) => q.startsWith('DROP FUNCTION'))).toBe(false);
  });

  it('rolls back when the ACL after differs from the ACL before (grants re-applied, never widened)', async () => {
    const after = state({ result: ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_RESULT, body: '40fdd7bba46b321c9ba75c5a9a3a7403', acl: '{rab_secure_owner=X/rab_secure_owner,crewflow_app=X/rab_secure_owner,crewflow=X/rab_secure_owner}' });
    const r = runner([state({}), after]);
    await expect(new AdminListPlatformAdminsCanImpersonate1786724730000().up(r as never)).rejects.toThrow(/rolled back.*ACL/);
    // RESET ROLE always ran after the owner-acting block.
    expect(r.queries.indexOf('RESET ROLE')).toBeGreaterThan(r.queries.indexOf('SET LOCAL ROLE rab_secure_owner'));
  });

  it('runs the approved statements in the approved order', async () => {
    const after = state({ result: ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_RESULT, body: '40fdd7bba46b321c9ba75c5a9a3a7403' });
    const r = runner([state({}), after, after]);
    await new AdminListPlatformAdminsCanImpersonate1786724730000().up(r as never).catch(() => undefined); // the invariant query is mocked empty
    const at = (q: string) => r.queries.indexOf(q);
    expect(at('SET LOCAL ROLE rab_secure_owner')).toBeGreaterThan(-1);
    expect(at('DROP FUNCTION core.admin_list_platform_admins()')).toBe(at('SET LOCAL ROLE rab_secure_owner') + 1);
    expect(at(ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_SQL)).toBe(at('DROP FUNCTION core.admin_list_platform_admins()') + 1);
    expect(at('REVOKE ALL ON FUNCTION core.admin_list_platform_admins() FROM PUBLIC')).toBe(at(ADMIN_LIST_PLATFORM_ADMINS_CAN_IMPERSONATE_SQL) + 1);
    expect(at('GRANT EXECUTE ON FUNCTION core.admin_list_platform_admins() TO crewflow_app')).toBe(at('REVOKE ALL ON FUNCTION core.admin_list_platform_admins() FROM PUBLIC') + 1);
    expect(at('RESET ROLE')).toBe(at('GRANT EXECUTE ON FUNCTION core.admin_list_platform_admins() TO crewflow_app') + 1);
    expect(at('ALTER FUNCTION core.admin_list_platform_admins() OWNER TO rab_secure_owner')).toBe(at('RESET ROLE') + 1);
  });
});
