import 'reflect-metadata';
import { Client } from 'pg';

import { StaffWriteGuard1786723610000 } from '../../database/typeorm/core/migrations/1786723610000-StaffWriteGuard';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import {
  CORE_STAFF_WRITE_GUARD_FUNCTION_SQL,
  CORE_STAFF_WRITE_GUARD_TRIGGER_SQL,
  coreStaffWriteGuardProblems,
} from '../../database/typeorm/workspace-schema/staff-write-guard-sql';
import { staffWriteGuardTriggerDownSql } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';
import { GuardFixture, registerStaffWriteGuardCases, seedStaffWriteGuardFixture } from './helpers/staff-write-guard-fixture';
import { overrideCutoverState, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Security finding ATT-REF-01 (NEW SQL, throwaway databases only): StaffWriteGuard1786723610000, the core copies of
 * shift_assignment, shift, venue and shift_report (what every request uses while HWS is off). As the RUNTIME login
 * (crewflow_owner) with Staff A's tenant context bound (their own database session, the bypass-the-API case):
 *  - their own seat's period, break, rate snapshot, owner, shift and review stamp, any status the staff paths never set, an
 *    inserted or deleted seat and a rewritten check-in are refused (42501, the row unchanged);
 *  - the venue's enforce_geofence, offline_attendance_enabled and geofence fields are refused;
 *  - a finalised shift report reset to pending, deleted, or a report inserted is refused;
 *  - a shift's scheduling and pay fields, and a status move the staff paths never make, are refused;
 *  - the staff paths (accept, decline, check-in, the clock-out's completion, the clock-in and completion roll-ups) pass;
 *  - managers, Venue Managers of the venue, the Worker and a custom-role member are unchanged; no tenant context reads nothing.
 * The same cases run on a workspace schema in ws-staff-write-guard.integration.spec.ts.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';

describeIfDb('ATT-REF-01: core staff write guard (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let w: SeededWorkspace;
  let fx: GuardFixture;
  let restoreCutover: (() => Promise<void>) | undefined;
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    w = await seedWorkspace(admin, `swg-${SFX}`);
    // The guard under test is on the core copies, which requests use while HWS is off. On an HWS-on CI database the throwaway
    // workspace is cut over, and the core fence (42501) would refuse every runtime write before the guard (refusals for the
    // wrong reason, admitted paths refused). The workspace is taken out of the cutover for this spec; afterAll puts it back.
    restoreCutover = await overrideCutoverState(admin, w.id, w.org, null);
    fx = await seedStaffWriteGuardFixture(admin, w, 'core', `core-${SFX}`);
  });

  afterAll(async () => {
    // The fixtures' core business rows, children first, as the superuser (which the guard lets through).
    for (const table of ['attendance', 'job_offer', 'shift_report', 'shift_assignment', 'shift', 'manager_venue', 'venue', 'job_role', 'staff_profile', 'manager_profile']) {
      await admin?.query(`DELETE FROM core.${table} WHERE organisation_id = $1`, [w?.org]).catch(() => undefined);
    }
    await restoreCutover?.().catch(() => undefined);
    await app?.end();
    await admin?.end();
  });

  it('the runtime login is crewflow_owner (inherits the table owner, no SUPERUSER / BYPASSRLS) and the guard is in place', async () => {
    const { rows } = await app.query(
      `SELECT current_user AS who, pg_has_role(current_user, 'crewflow', 'USAGE') AS owner_member, r.rolsuper AS su, r.rolbypassrls AS bypass
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    expect(rows[0]).toMatchObject({ who: 'crewflow_owner', owner_member: true, su: false, bypass: false });
    const fns = (await admin.query(CORE_STAFF_WRITE_GUARD_FUNCTION_SQL)).rows;
    const triggers = (await admin.query(CORE_STAFF_WRITE_GUARD_TRIGGER_SQL)).rows;
    expect(coreStaffWriteGuardProblems(fns, triggers)).toEqual([]);
  });

  registerStaffWriteGuardCases({ app: () => app, admin: () => admin, w: () => w, fx: () => fx });

  it('down() drops the four triggers and the function, up() restores them (rolled back, the workspace copies set aside first); a re-run of up() is a no-op', async () => {
    const migration = new StaffWriteGuard1786723610000();
    const state = async () => ({
      fns: (await admin.query(CORE_STAFF_WRITE_GUARD_FUNCTION_SQL)).rows,
      triggers: (await admin.query(CORE_STAFF_WRITE_GUARD_TRIGGER_SQL)).rows,
    });
    const before = await state();
    expect(before.triggers.map((t: { table: string }) => t.table)).toEqual(['shift', 'shift_assignment', 'shift_report', 'venue']);
    await admin.query('BEGIN');
    try {
      // down() is refused while a workspace copy calls the function (ws-staff-write-guard.integration.spec.ts proves the
      // refusal); here every workspace copy's trigger is dropped first, inside this rolled-back transaction.
      const { rows } = await admin.query(
        `SELECT DISTINCT n.nspname::text AS s FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname ~ '^workspace_[0-9a-f]{32}$' AND t.tgname = 'staff_write_guard'`,
      );
      for (const r of rows) await admin.query(staffWriteGuardTriggerDownSql(String(r.s)));
      await migration.down(runnerOf(admin));
      expect(await state()).toEqual({ fns: [], triggers: [] });
      await migration.up(runnerOf(admin));
      await migration.up(runnerOf(admin));
      expect(await state()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await state()).toEqual(before);
  });
});
