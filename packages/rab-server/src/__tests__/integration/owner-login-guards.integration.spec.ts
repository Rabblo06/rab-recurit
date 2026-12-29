import { Client, Pool } from 'pg';

import { ownerLoginObjectPostureProblems, ownerLoginRolePostureProblems } from '../../database/boot-checks/owner-login-posture';
import { installSessionRoleResetOnAcquire } from '../../database/postgres/session-role-reset';
import { readSemanticPosture, semanticDriftFromSnapshot } from '../../database/posture-drift/semantic-posture';
import { GRANT_PARITY_ORDER_SQL, GRANT_PARITY_TARGETS } from '../../database/typeorm/core/grant-parity-guard-sql';
import { BUG023_PARITY_TRIGGERS_ADDED, BUG023_TRUNCATE_TABLES } from '../../database/typeorm/core/grant-parity-truncate-sql';
import { PAYROLL_ADJUSTMENT_PARITY_TRIGGERS } from '../../database/typeorm/core/payroll-adjustment-sql';
import { MFA_ISSUED_RECOVERY_CODE_PARITY_TRIGGERS } from '../../database/typeorm/core/mfa-issued-recovery-code-sql';
import { HOLIDAY_PAY_PARITY_TRIGGERS } from '../../database/typeorm/core/payroll-holiday-pay-sql';
import { PREAUTH_FORCE_TABLES } from '../../database/typeorm/core/preauth-force-sql';
import { STAFF_TIME_OFF_PARITY_TRIGGERS } from '../../database/typeorm/core/staff-time-off-sql';
import { STAFF_ROLE_RATE_PARITY_TRIGGERS } from '../../database/typeorm/core/staff-role-rate-sql';
import { SHIFT_RESOLVED_RATE_PARITY_TRIGGERS } from '../../database/typeorm/core/shift-resolved-rate-sql';
import { CORE_WORKSPACE_COPY_TABLES, DROPPED_OTHER_TABLES, GRANT_PARITY_TRIGGERS_DROPPED_WITH_COPIES } from '../../database/typeorm/core/drop-core-workspace-copies-sql';
import { integrationTestDatabase } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * §84 C5 (DropCoreWorkspaceCopies) runs after BUG-023 (1786724420000) and drops two of its 29 tables, so their TRUNCATE
 * guards go with them. The BUG-023 cases below run on the 27 that remain; the two dropped ones are pinned by name here and
 * checked in the case 'no row-level grant-parity DELETE guard remains ...'.
 */
const C5_DROPPED_TABLES: ReadonlySet<string> = new Set<string>([...CORE_WORKSPACE_COPY_TABLES, ...DROPPED_OTHER_TABLES]);
const BUG023_TABLES_DROPPED_BY_C5: readonly string[] = BUG023_TRUNCATE_TABLES.filter((t) => C5_DROPPED_TABLES.has(t));
const BUG023_TABLES_KEPT: readonly string[] = BUG023_TRUNCATE_TABLES.filter((t) => !C5_DROPPED_TABLES.has(t));

/** core.report_export's parity triggers (ReportExport1786723410000, which exports no trigger-name list of its own). */
const REPORT_EXPORT_PARITY_TRIGGERS = ['_report_export_grant_parity_delete', '_report_export_grant_parity_update'] as const;

/**
 * Owner-login guards on REAL PostgreSQL (disposable PG16 / PG18 built with the owner-login bootstrap), as crewflow_owner:
 *   - the in-place guard rules hold on the healthy database and refuse planted backdoors (G-12 / G-04);
 *   - M-T1: the 16 pre-auth tables are FORCE with their definer policy; the owner login sees zero rows without context;
 *     the definers still see every row (rab_secure_owner);
 *   - M-T2 + grant parity (PAY-1): the owner login itself is refused (42501) where crewflow_app was; crewflow passes;
 *   - pool safety: a session-level SET ROLE on connection N does not reach the next checkout;
 *   - the semantic posture monitor sees the four planted backdoors (ALTER POLICY USING (true), a trojaned definer, an
 *     extra LOGIN member, a disabled MFA trigger);
 *   - injection payloads executed as BOUND values change nothing.
 * Every planted change is inside a transaction that is ROLLED BACK. Skipped (NOT a pass) unless TEST_DATABASE_URL is the
 * owner login.
 */
// DEAD-07: the validated TEST pair (throws on an invalid pair, never a silent skip); the opt-in is the app login itself.
const env = integrationTestDatabase();
const OWNER = env.app.login === 'crewflow_owner';
const suite = OWNER ? describe : describe.skip;
if (!OWNER) console.warn('[owner-login guards] SKIPPED: TEST_DATABASE_URL is not the owner login crewflow_owner (NOT a pass).'); // eslint-disable-line no-console

type Rows = Array<Record<string, unknown>>;

suite('owner-login guards (real PostgreSQL, as crewflow_owner)', () => {
  let owner: Client;
  let admin: Client;
  const q = (c: Client) => async (sql: string, params?: unknown[]): Promise<Rows> => (await c.query(sql, params as unknown[] | undefined)).rows;
  const tx = async <T>(c: Client, fn: () => Promise<T>): Promise<T> => {
    await c.query('BEGIN');
    try {
      return await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  };
  const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');

  beforeAll(async () => {
    owner = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    admin = new Client({ connectionString: env!.adminUrl });
    await owner.connect();
    await admin.connect();
  });
  afterAll(async () => {
    await owner?.end();
    await admin?.end();
  });

  describe('in-place guard rules', () => {
    it('the healthy owner-login database passes the role and object posture', async () => {
      expect(await ownerLoginRolePostureProblems(q(owner))).toEqual([]);
      expect(await ownerLoginObjectPostureProblems(q(owner))).toEqual([]);
    });

    it('refuses planted backdoors: a LOGIN member of rab_secure_owner, an ADMIN-only grant, an owner role turned LOGIN, a member of crewflow_worker', async () => {
      await tx(owner, async () => {
        await owner.query('CREATE ROLE g_backdoor LOGIN');
        await owner.query('GRANT rab_secure_owner TO g_backdoor');
        await owner.query('CREATE ROLE g_admin_only NOLOGIN');
        await owner.query('GRANT crewflow TO g_admin_only WITH ADMIN TRUE, INHERIT FALSE, SET FALSE');
        await owner.query('ALTER ROLE rab_owner LOGIN');
        const out = (await ownerLoginRolePostureProblems(q(owner))).join('; ');
        expect(out).toMatch(/"g_backdoor" is a member of owner role "rab_secure_owner"/);
        expect(out).toMatch(/"g_admin_only" is a member of owner role "crewflow" \(admin=true inherit=false set=false\)/);
        expect(out).toMatch(/owner role "rab_owner" is LOGIN/);
      });
      // B3 (rolemaker bootstrap): the owner login holds no ADMIN on crewflow_worker, so it cannot even add itself.
      expect(await tx(owner, () => code(owner.query('GRANT crewflow_worker TO crewflow_owner')))).toBe('42501');
      // Planted by the superuser instead: the inventory refuses it.
      await tx(admin, async () => {
        await admin.query('GRANT crewflow_worker TO crewflow_owner WITH INHERIT FALSE, SET FALSE');
        const out = await ownerLoginRolePostureProblems(async (sql, params) =>
          (await admin.query(sql.replace(/session_user/g, `'crewflow_owner'::name`).replace(/current_user/g, `'crewflow_owner'::name`), params as unknown[] | undefined)).rows,
        );
        expect(out.join('; ')).toMatch(/crewflow_owner is a member of "crewflow_worker"/);
      });
    });

    it('the reachability walk refuses a reachable BYPASSRLS / predefined role (planted by the superuser; the login cannot create one)', async () => {
      await tx(admin, async () => {
        await admin.query('CREATE ROLE g_bypass NOLOGIN BYPASSRLS');
        await admin.query('GRANT g_bypass TO rab_app WITH INHERIT FALSE, SET FALSE');
        await admin.query('GRANT pg_read_all_data TO rab_owner WITH INHERIT FALSE, SET FALSE');
        const out = (await ownerLoginRolePostureProblems(async (sql, params) => {
          // Evaluate as the owner login's session_user inside the superuser's transaction (catalog reads only).
          await admin.query(`SET LOCAL ROLE crewflow_owner`);
          try {
            return (await admin.query(sql.replace(/session_user/g, `'crewflow_owner'::name`), params as unknown[] | undefined)).rows;
          } finally {
            await admin.query('RESET ROLE');
          }
        })).join('; ');
        expect(out).toMatch(/"g_bypass" has BYPASSRLS and is reachable from crewflow_owner \(crewflow_owner>rab_app>g_bypass\)/);
        expect(out).toMatch(/predefined role "pg_read_all_data" is reachable/);
      });
    });

    // Agent 5's negative controls NEG-1..NEG-5 (twenty-refusals.integration.spec.ts, same setup SQL), run through the
    // REAL in-place gate rules (the function the boot gate, assertRuntimeDbRole and check-rls-coverage call).
    it.each([
      ['NEG-1', ['CREATE ROLE twa_t7_fake_bypass NOLOGIN BYPASSRLS', 'GRANT twa_t7_fake_bypass TO crewflow_owner WITH INHERIT FALSE, SET TRUE'], /"twa_t7_fake_bypass" has BYPASSRLS/],
      ['NEG-2', ['CREATE ROLE twa_t7_fake_super NOLOGIN SUPERUSER', 'GRANT twa_t7_fake_super TO crewflow WITH ADMIN TRUE, INHERIT FALSE, SET FALSE'], /"twa_t7_fake_super" has SUPERUSER and is reachable from crewflow_owner \(crewflow_owner>crewflow>twa_t7_fake_super\)/],
      ['NEG-3', ['GRANT pg_read_all_data TO crewflow_owner WITH ADMIN TRUE, INHERIT FALSE, SET FALSE'], /predefined role "pg_read_all_data"/],
      ['NEG-4', ['CREATE ROLE neon_superuser NOLOGIN CREATEROLE', 'GRANT neon_superuser TO crewflow_owner'], /provider administrator role "neon_superuser"/],
      ['NEG-5', ['GRANT pg_execute_server_program TO rab_secure_owner'], /predefined role "pg_execute_server_program" is reachable from crewflow_owner \(crewflow_owner>rab_secure_owner>pg_execute_server_program\)/],
    ] as const)('%s: the boot-gate role rules refuse the planted path', async (_id, setup, pattern) => {
      await tx(admin, async () => {
        for (const sql of setup) await admin.query(sql);
        // Evaluated for the owner login inside the superuser's open transaction (it sees the uncommitted grants).
        const out = await ownerLoginRolePostureProblems(async (sql, params) =>
          (await admin.query(sql.replace(/session_user/g, `'crewflow_owner'::name`).replace(/current_user/g, `'crewflow_owner'::name`), params as unknown[] | undefined)).rows,
        );
        expect(out.join('; ')).toMatch(pattern);
      });
      expect(await ownerLoginRolePostureProblems(q(owner))).toEqual([]);
    });

    it('the object posture refuses NO FORCE on a pre-auth table, a dropped definer policy and an object owned by the login', async () => {
      await tx(owner, async () => {
        await owner.query(`ALTER TABLE core.user_session NO FORCE ROW LEVEL SECURITY`);
        await owner.query(`DROP POLICY member_invitation_secure_owner_definer ON core.member_invitation`);
        // The provider grant gives the login CREATE on the database (not on public): a schema it creates is unexpected.
        await owner.query(`CREATE SCHEMA g_owned_schema`);
        const out = (await ownerLoginObjectPostureProblems(q(owner))).join('; ');
        expect(out).toMatch(/not-forced\|core\.user_session/);
        expect(out).toMatch(/core\.member_invitation: owner-only definer policy member_invitation_secure_owner_definer is missing/);
        expect(out).toMatch(/unexpected-schema\|g_owned_schema\|crewflow_owner/);
      });
    });
  });

  describe('M-T1 (pre-auth tables)', () => {
    it('all 16 are ENABLE + FORCE with their definer policy', async () => {
      const rows = await q(owner)(
        `SELECT c.relname AS t, c.relrowsecurity AS e, c.relforcerowsecurity AS f,
                EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = c.relname || '_secure_owner_definer') AS p
           FROM pg_class c WHERE c.relnamespace = 'core'::regnamespace AND c.relname = ANY($1::text[]) ORDER BY 1`,
        [[...PREAUTH_FORCE_TABLES]],
      );
      expect(rows).toHaveLength(16);
      expect(rows.filter((r) => !(r.e && r.f && r.p))).toEqual([]);
    });

    it('without tenant context the owner login sees zero rows in every pre-auth table; as rab_secure_owner (a definer) it sees them all', async () => {
      for (const t of PREAUTH_FORCE_TABLES) {
        const [{ n }] = await q(owner)(`SELECT count(*)::int AS n FROM core."${t}"`);
        expect({ t, n }).toEqual({ t, n: 0 });
      }
      const all = await q(admin)(`SELECT count(*)::int AS n FROM core.organisation`);
      const viaDefinerRole = await tx(owner, async () => {
        await owner.query('SET LOCAL ROLE rab_secure_owner');
        return q(owner)(`SELECT count(*)::int AS n FROM core.organisation`);
      });
      expect(viaDefinerRole).toEqual(all);
    });

    it('the pre-auth definers still work as the owner login (a session lookup by an unknown hash returns nothing, without error)', async () => {
      await expect(q(owner)(`SELECT * FROM core.auth_find_session_by_web_token_hash($1)`, ['0'.repeat(64)])).resolves.toEqual([]);
    });
  });

  describe('M-T2 and grant parity (PAY-1)', () => {
    // §84 C5: the payroll copies in core (payroll_record, payroll_run_line, payslip, payslip_document) are dropped; the core
    // payroll tables that remain carry the same guards.
    it.each(['payroll_adjustment', 'payroll_calendar', 'payroll_calendar_period', 'payroll_record_holiday_pay', 'payroll_run_event'])('%s: TRUNCATE by the owner login itself is refused with 42501', async (table) => {
      // Statement-level TRUNCATE fires even on an empty table (CASCADE so a referencing table is not the first error).
      expect(await tx(owner, () => code(owner.query(`TRUNCATE core.${table} CASCADE`)))).toBe('42501');
    });

    it.each(['payroll_record_holiday_pay', 'payroll_run_event'])('%s: the same TRUNCATE passes after SET LOCAL ROLE crewflow (the migrator / provisioner path)', async (table) => {
      expect(await tx(owner, async () => {
        await owner.query('SET LOCAL ROLE crewflow');
        return code(owner.query(`TRUNCATE core.${table}`));
      })).toBe('ok');
    });

    it('row-level UPDATE / DELETE guards: a planted payroll_record_holiday_pay row cannot be changed or deleted by the owner login (PAY-1)', async () => {
      // Plant through the superuser (bypasses RLS and triggers' role check), then act as the owner login with the row's tenant bound.
      const [row] = await q(admin)(`SELECT id, organisation_id FROM core.payroll_record_holiday_pay LIMIT 1`);
      if (!row) {
        // No payroll fixtures on a migrations-only database: prove the trigger wiring instead (UPDATE / DELETE on every row).
        const [t] = await q(owner)(
          `SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = 'core.payroll_record_holiday_pay'::regclass AND tgname IN ('_payroll_record_holiday_pay_grant_parity_update', '_payroll_record_holiday_pay_grant_parity_delete')`,
        );
        expect(t!.n).toBe(2);
        return;
      }
      const result = await tx(owner, async () => {
        await owner.query(`SELECT set_config('rab.organisation_id', $1, true)`, [row.organisation_id]);
        return code(owner.query(`UPDATE core.payroll_record_holiday_pay SET created_at = created_at WHERE id = $1`, [row.id]));
      });
      expect(result).toBe('42501');
    });

    it('every reviewed parity trigger exists and is enabled (core; workspace copies are counted by module 20)', async () => {
      // Core only: every workspace schema adds its own module-20 copies (16 each), so a database-wide count depends on how
      // many workspaces exist (67 core + 16 per workspace). Tables created after OwnerLoginGrantParityGuards1786721420000 carry
      // their own parity triggers from their own migration (GRANT_PARITY_TARGETS stays frozen for that historical migration):
      // ReportExport1786723410000 adds _report_export_grant_parity_update and _report_export_grant_parity_delete.
      const rows = await q(owner)(
        `SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE c.relnamespace = 'core'::regnamespace AND t.tgname LIKE '\\_%\\_grant\\_parity\\_%' AND t.tgenabled = 'O'`,
      );
      // + the parity triggers later migrations add with the same reviewed function: core.staff_role_rate 1786722210000,
      // core.shift_resolved_rate 1786722220000, core.payroll_adjustment 1786723100000, core.organisation_payroll_setting and
      // core.payroll_record_holiday_pay 1786723110000, core.staff_time_off 1786723230000, core.report_export 1786723410000,
      // core.mfa_issued_recovery_code 1786724412000, and
      // BUG-023's 29 TRUNCATE guards 1786724420000 (its report_export DELETE guard replaces the row-level one under the same name),
      // less the parity triggers that §84 C5 drops with its tables (the 17 older ones, and BUG-023's guards on the two
      // BUG-023 tables C5 drops).
      expect(rows[0]!.n).toBe(Object.values(GRANT_PARITY_TARGETS).reduce((n, ops) => n + ops.length, 0) + PAYROLL_ADJUSTMENT_PARITY_TRIGGERS.length + HOLIDAY_PAY_PARITY_TRIGGERS.length + STAFF_ROLE_RATE_PARITY_TRIGGERS.length + SHIFT_RESOLVED_RATE_PARITY_TRIGGERS.length + STAFF_TIME_OFF_PARITY_TRIGGERS.length + REPORT_EXPORT_PARITY_TRIGGERS.length + MFA_ISSUED_RECOVERY_CODE_PARITY_TRIGGERS.length + BUG023_PARITY_TRIGGERS_ADDED.length - GRANT_PARITY_TRIGGERS_DROPPED_WITH_COPIES - BUG023_TABLES_DROPPED_BY_C5.length);
    });

    it('PAY-1b: an operation crewflow_app lacked entirely is refused per statement, even when RLS leaves no row', async () => {
      const zeroRow = [
        `DELETE FROM core.payroll_record_holiday_pay WHERE false`,
        `UPDATE core.payroll_record_holiday_pay SET created_at = created_at WHERE false`,
        `UPDATE core.payroll_run_event SET created_at = created_at WHERE false`,
        `DELETE FROM core.payroll_calendar_period WHERE false`,
        `DELETE FROM core.payroll_adjustment WHERE false`,
        `DELETE FROM core.payroll_run_event WHERE false`,
      ];
      for (const sql of zeroRow) expect({ sql, code: await tx(owner, () => code(owner.query(sql))) }).toEqual({ sql, code: '42501' });
      // The allow-list UPDATE guard stays per row: an allowed column on no row is not an error (crewflow_app parity).
      expect(await tx(owner, () => code(owner.query(`UPDATE core.payroll_adjustment SET status = status WHERE false`)))).toBe('ok');
      // The migrator / provisioner path (SET LOCAL ROLE crewflow) and FK actions (run as the owner crewflow) pass.
      expect(await tx(owner, async () => {
        await owner.query('SET LOCAL ROLE crewflow');
        return code(owner.query(`DELETE FROM core.payroll_record_holiday_pay WHERE false`));
      })).toBe('ok');
    });

    // BUG-023 (SQL-REVIEW §106, owner A6 / H60 2026-12-26): RLS never filters TRUNCATE, so the owner login refuses it on every
    // parity table. TRUNCATE checks FKs (RESTRICT, 0A000) and the privileges of every cascaded table (42501) before it fires
    // the BEFORE TRUNCATE triggers, so CASCADE is used. The refusal must be the guard's own, by name, except on the tables in
    // BUG023_CASCADE_PRIVILEGE_FIRST, where a cascaded table outside the parity list (owned by rab_secure_owner, or audit_log
    // with TRUNCATE revoked) refuses first, for every role; the catalog test below proves the guard is in place on those too.
    // Rolled back, short lock_timeout: TRUNCATE takes ACCESS EXCLUSIVE before the trigger fires (same as the payroll cases).
    const BUG023_CASCADE_PRIVILEGE_FIRST: ReadonlySet<string> = new Set(['report_export', 'stored_file']);
    const CASCADED_PRIVILEGE_REFUSAL = /^permission denied for table (report_export_file|audit_log|organisation)$/;
    const truncateOutcome = (role: 'owner' | 'crewflow', table: string) =>
      tx(owner, async () => {
        await owner.query(`SET LOCAL lock_timeout = '5s'`);
        if (role === 'crewflow') await owner.query('SET LOCAL ROLE crewflow');
        return owner.query(`TRUNCATE core."${table}" CASCADE`).then(
          () => ({ code: 'ok', message: '' }),
          (e: { code?: string; message?: string }) => ({ code: e.code ?? 'error', message: e.message ?? '' }),
        );
      });

    it.each(BUG023_TABLES_KEPT)('%s: TRUNCATE by the owner login itself is refused with 42501 (BUG-023)', async (table) => {
      const { code: sqlstate, message } = await truncateOutcome('owner', table);
      const byGuard = message === `permission denied: TRUNCATE on core.${table} is not permitted for the runtime login (grant parity)`;
      const byCascadedPrivilege = BUG023_CASCADE_PRIVILEGE_FIRST.has(table) && CASCADED_PRIVILEGE_REFUSAL.test(message);
      expect({ table, sqlstate, refusedAsExpected: BUG023_CASCADE_PRIVILEGE_FIRST.has(table) ? byCascadedPrivilege : byGuard, message })
        .toEqual({ table, sqlstate: '42501', refusedAsExpected: true, message });
    });

    it('report_export: DELETE ... WHERE false by the owner login is refused per statement with 42501; crewflow passes (BUG-023 / PAY-1b)', async () => {
      expect(await tx(owner, () => code(owner.query(`DELETE FROM core.report_export WHERE false`)))).toBe('42501');
      expect(await tx(owner, async () => {
        await owner.query('SET LOCAL ROLE crewflow');
        return code(owner.query(`DELETE FROM core.report_export WHERE false`));
      })).toBe('ok');
    });

    it('no row-level grant-parity DELETE guard remains in core; every BUG-023 table has the statement TRUNCATE guard', async () => {
      const rowDelete = await q(owner)(
        `SELECT c.relname::text AS tbl, t.tgname::text AS trg FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE c.relnamespace = 'core'::regnamespace AND NOT t.tgisinternal
            AND t.tgfoid = 'core.owner_login_grant_parity_guard()'::regprocedure
            AND (t.tgtype::int & 8) = 8 AND (t.tgtype::int & 1) = 1`, // DELETE event, ROW level
      );
      expect(rowDelete).toEqual([]);
      const truncs = await q(owner)(
        `SELECT c.relname::text AS tbl FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE c.relnamespace = 'core'::regnamespace AND t.tgname = '_' || c.relname || '_grant_parity_truncate'
            AND t.tgtype::int = 34 AND t.tgenabled = 'O' AND t.tgfoid = 'core.owner_login_grant_parity_guard()'::regprocedure`,
      );
      expect(truncs.map((r) => r.tbl).sort()).toEqual(expect.arrayContaining([...BUG023_TABLES_KEPT]));
      // §84 C5 drops exactly two BUG-023 tables, and their TRUNCATE guards go with them (the tables' absence is proved by
      // c5-core-copies-dropped.integration.spec.ts).
      expect([...BUG023_TABLES_DROPPED_BY_C5].sort()).toEqual(['hws_backfill_checkpoint', 'shift_staff_review']);
      expect(BUG023_TABLES_KEPT.length + BUG023_TABLES_DROPPED_BY_C5.length).toBe(BUG023_TRUNCATE_TABLES.length);
      for (const dropped of BUG023_TABLES_DROPPED_BY_C5) expect(truncs.map((r) => r.tbl)).not.toContain(dropped);
    });

    // The migrator / provisioner path (SET LOCAL ROLE crewflow) TRUNCATEs every parity table; on the
    // BUG023_CASCADE_PRIVILEGE_FIRST tables a cascaded table outside the list refuses crewflow too, never the guard.
    it.each(BUG023_TABLES_KEPT)('%s: after SET LOCAL ROLE crewflow the grant-parity guard does not refuse TRUNCATE (BUG-023)', async (table) => {
      const { code: sqlstate, message } = await truncateOutcome('crewflow', table);
      if (BUG023_CASCADE_PRIVILEGE_FIRST.has(table)) {
        expect({ table, sqlstate, cascadedPrivilege: CASCADED_PRIVILEGE_REFUSAL.test(message), message })
          .toEqual({ table, sqlstate: '42501', cascadedPrivilege: true, message });
      } else {
        expect({ table, sqlstate, message }).toEqual({ table, sqlstate: 'ok', message: '' });
      }
    });

    it('the row-level allow-list guard fires before every other BEFORE UPDATE row trigger (ai_agent_config_version regression)', async () => {
      expect(await q(owner)(GRANT_PARITY_ORDER_SQL)).toEqual([]);
      const [first] = await q(owner)(
        `SELECT tgname::text AS name FROM pg_trigger WHERE tgrelid = 'core.ai_agent'::regclass AND NOT tgisinternal AND (tgtype::int & 19) = 19
          ORDER BY tgname::text COLLATE "C" LIMIT 1`,
      );
      expect(first!.name).toBe('_ai_agent_grant_parity_update');
    });

    it('MFA-SESS-1: user_session.mfa_verified_at is INSERT-only for every role; other columns are unaffected', async () => {
      const stamp = `UPDATE core.user_session SET mfa_verified_at = now() WHERE false`;
      expect(await tx(owner, () => code(owner.query(stamp)))).toBe('42501');
      for (const role of ['rab_secure_owner', 'crewflow']) {
        expect({ role, code: await tx(owner, async () => {
          await owner.query(`SET LOCAL ROLE ${role}`);
          return code(owner.query(stamp));
        }) }).toEqual({ role, code: '42501' });
      }
      expect(await tx(admin, () => code(admin.query(stamp)))).toBe('42501'); // the superuser too (only a disabled trigger escapes)
      expect(await tx(owner, () => code(owner.query(`UPDATE core.user_session SET revoked_reason = revoked_reason WHERE false`)))).toBe('ok');
    });

    it('the registry guard body is the M-T2 allow-list', async () => {
      const [r] = await q(owner)(`SELECT prosrc FROM pg_proc WHERE oid = 'core.workspace_schema_registry_versioning_guard()'::regprocedure`);
      expect(String(r!.prosrc)).toMatch(/current_user IN \('crewflow'::name, 'rab_secure_owner'::name\)/);
    });
  });

  describe('pool safety (G-09)', () => {
    it('a session-level SET ROLE on the only pooled connection never reaches the next checkout', async () => {
      const make = () => new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
      // Control: without the reset the poisoned role survives COMMIT and release.
      const bare = make();
      try {
        const c1 = await bare.connect();
        await c1.query(`BEGIN; SELECT set_config('role', 'rab_secure_owner', false); COMMIT`);
        c1.release();
        const c2 = await bare.connect();
        expect((await c2.query('SELECT current_user::text AS u')).rows[0].u).toBe('rab_secure_owner');
        await c2.query('RESET ROLE');
        c2.release();
      } finally {
        await bare.end();
      }
      const safe = make();
      installSessionRoleResetOnAcquire(safe);
      try {
        const c1 = await safe.connect();
        await c1.query('SET ROLE rab_secure_owner');
        c1.release();
        const c2 = await safe.connect();
        expect((await c2.query('SELECT current_user::text AS u, session_user::text AS s')).rows[0]).toEqual({ u: 'crewflow_owner', s: 'crewflow_owner' });
        c2.release();
      } finally {
        await safe.end();
      }
    });
  });

  describe('semantic posture monitor: planted backdoors are detected', () => {
    it.each([
      ['ALTER POLICY … USING (true)', `ALTER POLICY user_select ON core."user" USING (true)`, /\[core\] \+ policy\|user\|user_select/],
      [
        'a trojaned SECURITY DEFINER body',
        // Same signature and attributes, body changed (a comment is enough to change prosrc and the hash).
        `TROJAN core.auth_find_session_by_web_token_hash(text)`,
        /function\|auth_find_session_by_web_token_hash/,
      ],
      ['an extra LOGIN member', `CREATE ROLE g_monitor_agent LOGIN; GRANT rab_secure_owner TO g_monitor_agent`, /\[roles\] \+ member\|rab_secure_owner\|g_monitor_agent/],
      ['a disabled MFA trigger', `ALTER TABLE core."user" DISABLE TRIGGER user_mfa_columns_guard`, /trigger\|user\|user_mfa_columns_guard\|enabled=D/],
      ['NO FORCE on a tenant table', `ALTER TABLE core.staff_role_rate NO FORCE ROW LEVEL SECURITY`, /rls\|staff_role_rate\|enable=true\|force=false/],
      ['an audit_log re-grant', `GRANT UPDATE, DELETE ON core.audit_log TO crewflow`, /acl\|audit_log\|crewflow:(UPDATE|DELETE)/],
    ])('%s', async (_label, plant, pattern) => {
      const baseline = await readSemanticPosture(q(owner));
      const drift = await tx(owner, async () => {
        if (plant.startsWith('TROJAN ')) {
          const [{ def }] = await q(owner)(`SELECT pg_get_functiondef($1::regprocedure) AS def`, [plant.slice(7)]);
          await owner.query(String(def).replace(/\$function\$\n?/, () => '$function$\n-- trojan: credential capture would go here\n'));
        } else for (const sql of plant.split('; ')) await owner.query(sql);
        return semanticDriftFromSnapshot(baseline, await readSemanticPosture(q(owner), { ownTransaction: false }));
      });
      const text = drift.flatMap((d) => [...d.missing.map((l) => `[${d.section}] - ${l}`), ...d.unexpected.map((l) => `[${d.section}] + ${l}`)]).join('\n');
      expect(text).toMatch(pattern);
      // Read only: after the rollback the posture is exactly the baseline again (the monitor never rewrote anything).
      expect((await readSemanticPosture(q(owner))).sha256).toBe(baseline.sha256);
    });
  });

  describe('injection payloads as bound values change nothing', () => {
    it.each(["'; DROP SCHEMA core CASCADE; --", "x'); SET ROLE rab_secure_owner; --", "' OR '1'='1"])('%p', async (payload) => {
      const before = (await readSemanticPosture(q(owner))).sha256;
      await q(owner)(`SELECT count(*) FROM core.organisation WHERE name = $1 OR id::text = $1`, [payload]);
      await q(owner)(`SELECT set_config('rab.organisation_id', $1, true)`, [payload]).catch(() => undefined);
      expect((await q(owner)('SELECT current_user::text AS u'))[0]!.u).toBe('crewflow_owner');
      expect((await readSemanticPosture(q(owner))).sha256).toBe(before);
    });
  });
});
