import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { CORE_WORKSPACE_COPY_TABLES } from '../../database/typeorm/core/drop-core-workspace-copies-sql';
import { MIGRATION_LOCK_KEY } from '../../database/typeorm/scripts/migrate/migration-lock';
import { SchemaResolverService, WorkspaceRoutingError } from '../../engine/core-modules/tenant/schema-resolver.service';
import type { WorkspaceMetadataCacheService } from '../../engine/core-modules/entity-cache/workspace-metadata-cache.service';
import { createUpgradeCommandHost } from '../../engine/core-modules/upgrade/upgrade-command-host';
import {
  createHwsCutoverCommand,
  HWS_CUTOVER_CORE_COPIES_SQL,
  HWS_CUTOVER_PAYROLL_GUARD_SQL,
  HWS_CUTOVER_VERIFIED_ACTION,
  runHwsCutover,
} from '../../engine/core-modules/upgrade/upgrade-commands/0-7/hws-cutover';
import type { UpgradeCommandHost } from '../../engine/core-modules/upgrade/upgrade-commands/upgrade-command';
import { upgradeSessionOf } from '../../engine/core-modules/upgrade/upgrade-migration.service';
import { UpgradeRun } from '../../engine/core-modules/upgrade/upgrade-runner';
import { UpgradeVersionTooOldError } from '../../engine/core-modules/upgrade/upgrade-version-check';
import { dropWorkspaceSchema, hideInstanceRowsNewerThan, provisionTypeScript, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';
import { assertCutoverFixtureDatabase } from './helpers/hws-fixtures';

/**
 * OWNER-DB-ULTIMATE Part C3, reduced by §84 C5 (owner decision 2026-12-12): the 0.7.0 HwsCutover step on a real, disposable
 * database, through the one runtime login (TEST_DATABASE_URL = crewflow_owner) holding the migration lock, exactly as the
 * migrate-on-start child runs an upgrade command. DropCoreWorkspaceCopies1786724900000 dropped the 23 old core copies, so the
 * step has nothing to copy any more; it stays registered under its 0.7.0 name because a fresh install replays it. Proves:
 *  - C5 precondition (owner condition 3, 2026-12-17): with any of the 23 old core copies present WITH ROWS the step refuses
 *    (CORE_COPIES_PRESENT, naming the table) before anything is written, also when the table is FORCE ROW LEVEL SECURITY
 *    with a policy that hides every row (the U2 trap); present and empty, or absent, passes; one row in one of all 23
 *    refuses naming only that one; a check that cannot run (crewflow does not own the table) refuses (CORE_COPIES_UNCHECKED);
 *  - review C-1 (release gate): a provision body without the payroll_run guard is refused before anything is written;
 *  - a READY workspace with no state is verified ("nothing to copy"), audited once, served; a re-run changes nothing; this
 *    step's own block is lifted; a workspace not READY, or blocked by another step, fails only itself and the step fails;
 *  - through UpgradeRun (Part B logbook): failed (attempt 1) → completed (attempt 2); a start with nothing pending completes
 *    and writes the sentinel, and a later start does not run the step again;
 *  - the kept cutover objects: nobody but the migration role writes the state or the activation, the activation is one-way,
 *    and routing fails closed once active (a workspace with no verified state is refused; a new one is verified at insertion).
 * The copy path's cases (backup marker, kill and resume, checksum, ambiguous or unmapped notes, unowned rows, the core fence)
 * went with the copies.
 *
 * Release 0.8.0 (lead ruling on #353, test restatement): the UpgradeRun cases stay PINNED to codeVersion 0.7.0. This shared
 * CI database was built by a newer start, so its logbook holds instance rows executed by newer versions, which a 0.7.0 run
 * reads as a rollback (nothing run): beforeAll hides exactly those rows (hideInstanceRowsNewerThan) and afterAll puts them back.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const LOCK = MIGRATION_LOCK_KEY.toString();
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';

describeIfDb('C3 HWS cutover, reduced by §84 C5 (nothing left to copy)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  const created: SeededWorkspace[] = [];
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  let seq = 0;

  /** A workspace, READY (TypeScript provisioner) unless `provision` is false. Created while the sentinel is absent: no state. */
  const make = async (n: string, provision = true): Promise<SeededWorkspace> => {
    seq += 1;
    const ws = await seedWorkspace(admin, `c3-${n}-${SFX}-${seq.toString(36)}`);
    created.push(ws);
    if (provision) expect(await provisionTypeScript(adminUrl, ws)).toBe('READY');
    return ws;
  };

  const migrationError = async (ws: SeededWorkspace) =>
    ((await admin.query('SELECT migration_error FROM core.workspace_schema_registry WHERE workspace_id = $1', [ws.id])).rows[0]?.migration_error as string | null | undefined) ?? null;
  const stateOf = async (ws: SeededWorkspace) =>
    ((await admin.query('SELECT state FROM core.hws_cutover_state WHERE workspace_id = $1', [ws.id])).rows[0]?.state as string | undefined) ?? null;
  const verifiedRows = async (ws: SeededWorkspace) =>
    Number((await admin.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE entity_id = $1 AND action = $2`, [ws.id, HWS_CUTOVER_VERIFIED_ACTION])).rows[0].n);
  const activeNow = async () => Number((await admin.query('SELECT count(*)::int AS n FROM core.hws_cutover_activation')).rows[0].n) === 1;

  /** The resolver every API / Worker workspace bind passes through (cache stubbed to "always ask Postgres"). */
  /** `active`: the cutover sentinel exists — inserted inside this throwaway transaction only (never committed). */
  const resolveAs = async (ws: SeededWorkspace, active?: boolean): Promise<string> => {
    const cache = { resolveSchema: (_id: string, fetch: () => Promise<unknown>) => fetch(), invalidate: async () => undefined } as unknown as WorkspaceMetadataCacheService;
    const c = new Client({ connectionString: appUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      if (active) {
        await c.query('SET LOCAL ROLE crewflow');
        await c.query('INSERT INTO core.hws_cutover_activation DEFAULT VALUES ON CONFLICT DO NOTHING');
        await c.query('RESET ROLE');
      }
      await c.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true)`, [ws.org, ws.id]);
      const manager = { query: (sql: string, params?: unknown[]) => c.query(sql, params).then((r) => r.rows) } as never;
      try {
        return await new SchemaResolverService(cache).resolve(manager, ws.id);
      } catch (error) {
        return error instanceof WorkspaceRoutingError ? `refused:${error.code}` : `error:${(error as Error).name}`;
      }
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  };

  const host = (): UpgradeCommandHost => createUpgradeCommandHost({ env: {} });
  /**
   * The cutover writes the one-way activation sentinel. In production it is never removed; this database is SHARED with every
   * other spec of the in-band run, so the cluster superuser removes it after each run (through the same guard as
   * withCutoverInactive: only the marked disposable TEST database), and afterAll puts back what the build left.
   */
  const deactivate = async () => {
    await assertCutoverFixtureDatabase({ query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params as unknown[])).rows });
    return admin.query('DELETE FROM core.hws_cutover_activation');
  };
  const activate = async () => {
    await admin.query('SET ROLE crewflow');
    await admin.query('INSERT INTO core.hws_cutover_activation DEFAULT VALUES ON CONFLICT DO NOTHING');
    await admin.query('RESET ROLE');
  };
  type Q = (sql: string, params?: unknown[]) => Promise<unknown[]>;
  const appQuery: Q = async (sql, params) => (await app.query(sql, params as unknown[])).rows;
  const cutover = async (ids: string[], query: Q = appQuery) => {
    try {
      return await runHwsCutover({ query: query as never, log, host: host() }, { workspaceIds: ids });
    } finally {
      await deactivate();
    }
  };
  const refusalIn = async (c: Client, setup: string[], sql: string, params: unknown[]): Promise<{ code: string; message: string }> => {
    await c.query('BEGIN');
    try {
      for (const s of setup) await c.query(s);
      await c.query(sql, params);
      return { code: 'ACCEPTED', message: '' };
    } catch (e) {
      return { code: (e as { code?: string }).code ?? 'NO-CODE', message: (e as Error).message };
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
    }
  };
  const tenant = (ws: SeededWorkspace, user?: string) =>
    `SELECT set_config('rab.organisation_id', '${ws.org}', true), set_config('rab.workspace_id', '${ws.id}', true), set_config('rab.user_id', '${user ?? ''}', true)`;
  /** One locked 0.7.0 start's afterApply with only this command, under a step of its own (never the real 0.7.0 step). */
  const start = async (timestamp: number, ids: string[]) => {
    const run = new UpgradeRun({
      codeVersion: '0.7.0',
      previousVersions: ['0.4.0', '0.5.0', '0.6.0'],
      upgradeFrom: { '0.7.0': ['0.6.0'] },
      force: true,
      log,
      registry: { '0-7': [{ ...createHwsCutoverCommand({ workspaceIds: ids }), timestamp }] },
      workspaceRegistry: {},
      workspaceRunner: { workspaceIds: [] },
      host: host(),
    });
    await run.beforeApply(upgradeSessionOf(app), { fresh: false, attribution: null, unrestrictedTarget: true });
    try {
      await run.afterApply(upgradeSessionOf(app));
      return { report: run.report, activated: await activeNow() };
    } finally {
      await deactivate();
    }
  };
  const ledgerRows = async (timestamp: number) =>
    (await admin.query(`SELECT status, attempt, forced FROM core.upgrade_migration WHERE workspace_id IS NULL AND name = $1 ORDER BY attempt`, [`0.7.0_HwsCutover_${timestamp}`])).rows;
  /** Release 0.7.0's real step is already completed on this CI database; the logbook cases run the command under steps of their own. */
  const LEDGER_CASE_TIMESTAMP = 1786721549999;
  const NOOP_CASE_TIMESTAMP = 1786721549998;
  /** The name a case plants to stand for an old core copy left behind (dropped again in that case's finally). */
  const PLANTED_COPY = CORE_WORKSPACE_COPY_TABLES[CORE_WORKSPACE_COPY_TABLES.length - 1]!;
  /** Only the tables a case planted (never a real one) are dropped by afterAll if a case's own finally did not run. */
  const planted = new Set<string>();

  let sentinelAtStart = false;
  /** Puts back the instance rows executed by versions newer than 0.7.0 that beforeAll hid (release 0.8.0, see the header). */
  let restoreNewerRows: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    await app.query('SELECT pg_advisory_lock($1::bigint)', [LOCK]);
    // This CI database was built by a start that already wrote the sentinel (fail-closed routing on, new workspaces verified at
    // insertion). These cases start from "not activated", and the production state is put back afterwards.
    sentinelAtStart = await activeNow();
    await deactivate();
    restoreNewerRows = await hideInstanceRowsNewerThan(admin, '0.7.0');
  });

  afterAll(async () => {
    await app?.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    for (const t of planted) await admin?.query(`DROP TABLE IF EXISTS core."${t}"`).catch(() => undefined);
    for (const ws of created) {
      await dropWorkspaceSchema(admin, ws.schema).catch(() => undefined);
      await admin.query(`UPDATE core.workspace_schema_registry SET status = 'FAILED', migration_error = NULL WHERE workspace_id = $1`, [ws.id]).catch(() => undefined);
      await admin.query(`DELETE FROM core.worker_dispatch_pointer WHERE workspace_id = $1`, [ws.id]).catch(() => undefined);
      await admin.query(`DELETE FROM core.hws_cutover_state WHERE workspace_id = $1`, [ws.id]).catch(() => undefined);
    }
    for (const ts of [LEDGER_CASE_TIMESTAMP, NOOP_CASE_TIMESTAMP]) {
      await admin?.query(`DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL AND name = $1`, [`0.7.0_HwsCutover_${ts}`]).catch(() => undefined);
    }
    await restoreNewerRows?.().catch(() => undefined);
    await admin?.query('DELETE FROM core.hws_cutover_activation').catch(() => undefined);
    if (sentinelAtStart) await admin?.query('INSERT INTO core.hws_cutover_activation DEFAULT VALUES ON CONFLICT DO NOTHING').catch(() => undefined);
    await app?.end();
    await admin?.end();
  });

  it('the session is the one runtime login, holding the migration lock; no old core copy is left on this database', async () => {
    expect((await app.query('SELECT current_user::text AS u')).rows[0].u).toBe('crewflow_owner');
    expect((await app.query(HWS_CUTOVER_CORE_COPIES_SQL, [[...CORE_WORKSPACE_COPY_TABLES]])).rows).toEqual([]);
  });

  /**
   * Owner condition 3: plants old core copies (committed on this disposable test database, dropped again by the case), each
   * shaped as the real ones were: owned by crewflow, ENABLE + FORCE ROW LEVEL SECURITY, here with a policy that hides EVERY
   * row, so a plain count by anyone but a superuser reads 0 (the U2 trap). `rows` of them get one row (inserted by the
   * superuser, whom RLS does not bind). `owner` overrides the owner (the fail-closed case).
   */
  const plant = async (tables: readonly string[], rows: readonly string[], owner = 'crewflow') => {
    for (const t of tables) {
      await admin.query(`CREATE TABLE core."${t}" (id uuid)`);
      planted.add(t);
      await admin.query(`ALTER TABLE core."${t}" OWNER TO ${owner}`);
      await admin.query(`ALTER TABLE core."${t}" ENABLE ROW LEVEL SECURITY`);
      await admin.query(`ALTER TABLE core."${t}" FORCE ROW LEVEL SECURITY`);
      await admin.query(`CREATE POLICY hide_all ON core."${t}" USING (false) WITH CHECK (false)`);
      if (rows.includes(t)) await admin.query(`INSERT INTO core."${t}" (id) VALUES (gen_random_uuid())`);
    }
  };
  const unplant = async (tables: readonly string[]) => {
    for (const t of tables) {
      await admin.query(`DROP TABLE IF EXISTS core."${t}"`);
      planted.delete(t);
    }
  };
  /** The step's writes seen through its session: none may happen before a refusal. */
  const watchingWrites = () => {
    const seen = { sentinelWrites: 0 };
    const query: Q = async (sql, params) => {
      if (/hws_cutover_activation/.test(sql)) seen.sentinelWrites += 1;
      return appQuery(sql, params);
    };
    return { seen, query };
  };
  const nothingWritten = async (w: SeededWorkspace, seen: { sentinelWrites: number }) => {
    expect(seen.sentinelWrites).toBe(0);
    expect(await stateOf(w)).toBeNull();
    expect(await verifiedRows(w)).toBe(0);
    expect(await migrationError(w)).toBeNull();
  };
  const forced = async (t: string) =>
    (await admin.query(`SELECT relforcerowsecurity AS f FROM pg_class WHERE oid = to_regclass($1)`, [`core."${t}"`])).rows[0]?.f as boolean | undefined;

  it('condition 3: an old core copy present WITH a row → refused (CORE_COPIES_PRESENT) naming it, though FORCE RLS hides the row from crewflow', async () => {
    const w = await make('copy-rows');
    await plant([PLANTED_COPY], [PLANTED_COPY]);
    const { seen, query } = watchingWrites();
    try {
      // The trap is real on this table: crewflow (its owner) counts 0 under FORCE with no exemption; the superuser counts 1.
      await app.query('BEGIN');
      await app.query('SET LOCAL ROLE crewflow');
      expect((await app.query(`SELECT count(*)::int AS n FROM core."${PLANTED_COPY}"`)).rows[0].n).toBe(0);
      await app.query('ROLLBACK');
      expect((await admin.query(`SELECT count(*)::int AS n FROM core."${PLANTED_COPY}"`)).rows[0].n).toBe(1);
      const refusal = cutover([w.id], query);
      await expect(refusal).rejects.toMatchObject({ name: 'HwsCutoverRefused', errorClass: 'CORE_COPIES_PRESENT' });
      await expect(refusal).rejects.toThrow(`core.${PLANTED_COPY}`);
      // The check lifted FORCE only inside its rolled-back transaction.
      expect(await forced(PLANTED_COPY)).toBe(true);
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
      await unplant([PLANTED_COPY]);
    }
    await nothingWritten(w, seen);
  });

  it('condition 3: an old core copy present but EMPTY → not refused: the workspace is verified (nothing to copy)', async () => {
    const w = await make('copy-empty');
    await plant([PLANTED_COPY], []);
    try {
      const report = await cutover([w.id]);
      expect(report.workspaces).toEqual([{ workspaceId: w.id, status: 'nothing-to-copy' }]);
      expect(await forced(PLANTED_COPY)).toBe(true);
    } finally {
      await unplant([PLANTED_COPY]);
    }
    expect(await stateOf(w)).toBe('verified');
    expect(lines.some((l) => l.includes(`core.${PLANTED_COPY}`) && l.includes('empty'))).toBe(true);
  });

  it('condition 3: no old core copy at all → not refused: the workspace is verified (nothing to copy)', async () => {
    const w = await make('copy-absent');
    expect((await app.query(HWS_CUTOVER_CORE_COPIES_SQL, [[...CORE_WORKSPACE_COPY_TABLES]])).rows).toEqual([]);
    const report = await cutover([w.id]);
    expect(report.workspaces).toEqual([{ workspaceId: w.id, status: 'nothing-to-copy' }]);
    expect(await stateOf(w)).toBe('verified');
  });

  it('condition 3: all 23 old core copies present, ONE row in only one of them → refused naming exactly that one', async () => {
    const w = await make('copy-one-of-23');
    const holder = CORE_WORKSPACE_COPY_TABLES[7]!;
    await plant(CORE_WORKSPACE_COPY_TABLES, [holder]);
    const { seen, query } = watchingWrites();
    try {
      const refusal = cutover([w.id], query);
      await expect(refusal).rejects.toMatchObject({ name: 'HwsCutoverRefused', errorClass: 'CORE_COPIES_PRESENT' });
      await expect(refusal).rejects.toThrow(`1 old core copy table(s) still hold rows (core.${holder})`);
      for (const t of CORE_WORKSPACE_COPY_TABLES) expect(await forced(t)).toBe(true);
    } finally {
      await unplant(CORE_WORKSPACE_COPY_TABLES);
    }
    await nothingWritten(w, seen);
  });

  it('condition 3, fail closed: the row check cannot run (a copy crewflow does not own) → refused (CORE_COPIES_UNCHECKED), nothing written', async () => {
    const w = await make('copy-unchecked');
    // Empty and owned by the superuser: crewflow may not lift its FORCE, so the check errors, and an error refuses.
    const owner = (await admin.query('SELECT current_user::text AS u')).rows[0].u as string;
    await plant([PLANTED_COPY], [], `"${owner}"`);
    const { seen, query } = watchingWrites();
    try {
      await expect(cutover([w.id], query)).rejects.toMatchObject({ name: 'HwsCutoverRefused', errorClass: 'CORE_COPIES_UNCHECKED' });
      expect(await forced(PLANTED_COPY)).toBe(true);
    } finally {
      await unplant([PLANTED_COPY]);
    }
    await nothingWritten(w, seen);
  });

  it('review C-1 (release gate): a provision body without the payroll_run guard → refused (PAYROLL_RUN_GUARD_MISSING) before anything is written', async () => {
    const w = await make('guard-missing');
    let sentinelWrites = 0;
    const query: Q = async (sql, params) => {
      if (sql === HWS_CUTOVER_PAYROLL_GUARD_SQL) return [{ provision_guard: false }];
      if (/hws_cutover_activation/.test(sql)) sentinelWrites += 1;
      return appQuery(sql, params);
    };
    await expect(cutover([w.id], query)).rejects.toMatchObject({ name: 'HwsCutoverRefused', errorClass: 'PAYROLL_RUN_GUARD_MISSING' });
    expect(sentinelWrites).toBe(0);
    expect(await stateOf(w)).toBeNull();
    expect(await verifiedRows(w)).toBe(0);
  });

  let served: SeededWorkspace;

  it('nothing to copy: a READY workspace with no state is verified, audited once and served; the sentinel is written; a re-run changes nothing', async () => {
    served = await make('served');
    expect(await stateOf(served)).toBeNull();
    let activatedDuringRun = false;
    const query: Q = async (sql, params) => {
      const rows = await appQuery(sql, params);
      if (sql === 'COMMIT') activatedDuringRun = activatedDuringRun || (await activeNow());
      return rows;
    };
    const report = await cutover([served.id], query);
    expect(report.workspaces).toEqual([{ workspaceId: served.id, status: 'nothing-to-copy' }]);
    expect(activatedDuringRun).toBe(true);
    expect(await stateOf(served)).toBe('verified');
    expect(await verifiedRows(served)).toBe(1);
    expect(await resolveAs(served, true)).toBe(served.schema);
    const again = await cutover([served.id]);
    expect(again.workspaces).toEqual([{ workspaceId: served.id, status: 'already-verified' }]);
    expect(await verifiedRows(served)).toBe(1);
  });

  it("this step's own block is lifted on success; a workspace blocked by another step, or not READY, fails only itself and the step fails", async () => {
    const own = await make('own-block');
    const other = await make('other-block');
    const unready = await make('not-ready', false);
    await admin.query(`UPDATE core.workspace_schema_registry SET migration_error = 'upgrade-blocked: HwsCutover (HWS_CUTOVER_PENDING)' WHERE workspace_id = $1`, [own.id]);
    await admin.query(`UPDATE core.workspace_schema_registry SET migration_error = 'upgrade-blocked: SomeOtherStep (X)' WHERE workspace_id = $1`, [other.id]);
    await expect(cutover([own.id, other.id, unready.id])).rejects.toMatchObject({ name: 'HwsCutoverRefused', errorClass: 'HWS_CUTOVER_WORKSPACE_FAILED' });
    expect(await stateOf(own)).toBe('verified');
    expect(await migrationError(own)).toBeNull();
    expect(await stateOf(other)).toBeNull();
    expect(await migrationError(other)).toBe('upgrade-blocked: SomeOtherStep (X)');
    expect(await stateOf(unready)).toBeNull();
    expect(lines.some((l) => l.includes(`workspace ${other.id} WORKSPACE_UPGRADE_BLOCKED`))).toBe(true);
    expect(lines.some((l) => l.includes(`workspace ${unready.id} WORKSPACE_NOT_READY`))).toBe(true);
  });

  it('through the Part B logbook (UpgradeRun): failed attempt 1 (a workspace not READY) → completed attempt 2 once it is provisioned', async () => {
    const ready = await make('ledger-ready');
    const late = await make('ledger-late', false);
    const first = await start(LEDGER_CASE_TIMESTAMP, [ready.id, late.id]);
    expect(first.report.commandFailure).toMatchObject({ name: `0.7.0_HwsCutover_${LEDGER_CASE_TIMESTAMP}`, errorName: 'HwsCutoverRefused' });
    expect(await ledgerRows(LEDGER_CASE_TIMESTAMP)).toEqual([{ status: 'failed', attempt: 1, forced: true }]);
    expect(await stateOf(ready)).toBe('verified');
    expect(await stateOf(late)).toBeNull();
    expect(await provisionTypeScript(adminUrl, late)).toBe('READY');
    const second = await start(LEDGER_CASE_TIMESTAMP, [ready.id, late.id]);
    expect(second.report.commandFailure).toBeNull();
    expect(await ledgerRows(LEDGER_CASE_TIMESTAMP)).toEqual([
      { status: 'failed', attempt: 1, forced: true },
      { status: 'completed', attempt: 2, forced: true },
    ]);
    expect(await stateOf(late)).toBe('verified');
    expect(await verifiedRows(ready)).toBe(1);
  });

  it('release 0.7.0 no-op fix: a start with nothing pending completes the step and writes the sentinel; a later start does not run it again', async () => {
    // Created while the cutover is active: verified at insertion, so nothing is pending.
    await activate();
    const v = await make('noop-verified');
    await deactivate();
    expect(await stateOf(v)).toBe('verified');
    const c = await start(NOOP_CASE_TIMESTAMP, [v.id]);
    expect(c.report.deferred).toEqual([]);
    expect(c.report.commandFailure).toBeNull();
    expect(c.activated).toBe(true);
    expect(await ledgerRows(NOOP_CASE_TIMESTAMP)).toEqual([{ status: 'completed', attempt: 1, forced: true }]);
    const d = await start(NOOP_CASE_TIMESTAMP, [v.id]);
    expect(d.report.deferred).toEqual([]);
    expect(await ledgerRows(NOOP_CASE_TIMESTAMP)).toEqual([{ status: 'completed', attempt: 1, forced: true }]);
  });

  // Restored from main (#425 review L-1): it runs synthetic commands only, never the dropped core copies.
  it('security review L1: a deferral STOPS the release (no later step runs), so the next release refuses (65) without --force', async () => {
    const session = upgradeSessionOf(app);
    const T_DEFER = 1786721549990;
    const T_LATER = 1786721549991;
    const deferring = { name: 'L1Deferring', timestamp: T_DEFER, run: async () => ({ deferred: 'test: not applicable in this configuration' }) };
    let laterRan = false;
    const laterNoop = { name: 'L1LaterNoop', timestamp: T_LATER, run: async () => void (laterRan = true) };
    const names = [`0.7.0_L1Deferring_${T_DEFER}`, `0.7.0_L1LaterNoop_${T_LATER}`];
    const rowsOf = async (name: string) => (await admin.query(`SELECT status FROM core.upgrade_migration WHERE workspace_id IS NULL AND name = $1`, [name])).rows;
    try {
      for (const [label, registry] of [
        ['a deferring test command before a no-op one', { '0-7': [deferring, laterNoop] }],
      ] as const) {
        laterRan = false;
        const run = new UpgradeRun({ codeVersion: '0.7.0', previousVersions: ['0.4.0', '0.5.0', '0.6.0'], force: true, log, registry, workspaceRegistry: {}, workspaceRunner: { workspaceIds: [] }, host: host() });
        await run.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget: true });
        try {
          await run.afterApply(session);
        } finally {
          await deactivate();
        }
        expect([label, run.report.deferred.length, laterRan, run.report.workspaces]).toEqual([label, 1, false, null]);
        expect([label, await rowsOf(names[1]!)]).toEqual([label, []]);
        // The next release, without --force: 0.7.0 is not complete, so its previous-version check refuses (65).
        // A 0.8.0 release upgrades from 0.7.0: its CREWFLOW_UPGRADE_FROM_VERSIONS entry ships in the 0.8.0 release PR, so this
        // test supplies it (without it the start refuses earlier, AppVersionError 64, before the previous-version check).
        const next = new UpgradeRun({ codeVersion: '0.8.0', previousVersions: ['0.4.0', '0.5.0', '0.6.0', '0.7.0'], force: false, upgradeFrom: { '0.7.0': ['0.6.0'], '0.8.0': ['0.7.0'] }, log, registry, workspaceRegistry: {}, workspaceRunner: { workspaceIds: [] }, host: host() });
        await expect(next.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget: true })).rejects.toBeInstanceOf(UpgradeVersionTooOldError);
      }
    } finally {
      await admin.query(`DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL AND name = ANY($1::text[])`, [names]);
    }
  });

  it('re-check N-1: crewflow_app and crewflow_worker cannot forge a verified state (no app-callable marker; the trigger is INSERT-only)', async () => {
    const victim = await make('n1-victim');
    expect(await stateOf(victim)).toBeNull();
    // The forgery's first step (fake a new workspace's columns); errors swallowed so the attempt goes on either way.
    const forge = `DO $f$ BEGIN UPDATE core.manager_workspace SET created_at = now(), schema_status = 'CREATING' WHERE id = '${victim.id}'; EXCEPTION WHEN OTHERS THEN NULL; END $f$`;
    for (const role of ['crewflow_app', 'crewflow_worker']) {
      const setup = [`SET LOCAL ROLE ${role}`, tenant(victim, victim.owner), forge];
      expect((await refusalIn(admin, setup, 'SELECT core.hws_cutover_mark_new_workspace($1)', [victim.id])).code).toBe('42883');
      const direct = await refusalIn(admin, setup, `INSERT INTO core.hws_cutover_state (workspace_id, organisation_id, state, verified_at) VALUES ($1, $2, 'verified', now())`, [victim.id, victim.org]);
      expect(direct.code).toBe('42501');
      expect((await refusalIn(admin, [`SET LOCAL ROLE ${role}`], 'INSERT INTO core.hws_cutover_activation DEFAULT VALUES', [])).code).toBe('42501');
    }
    // Even with the cutover active, the faked-new UPDATE fires no marking (the trigger is AFTER INSERT only).
    await activate();
    try {
      for (const role of ['crewflow_app', 'crewflow_worker']) {
        await admin.query('BEGIN');
        try {
          await admin.query(`SET LOCAL ROLE ${role}`);
          await admin.query(tenant(victim, victim.owner));
          await admin.query(forge);
        } finally {
          await admin.query('COMMIT').catch(() => admin.query('ROLLBACK'));
        }
      }
      expect(await stateOf(victim)).toBeNull();
    } finally {
      await deactivate();
    }
    expect(await stateOf(victim)).toBeNull();
  });

  it('review L-2: the runtime login and crewflow_app cannot write the cutover state; a forged audit row does not make W verified', async () => {
    const w = await make('forged');
    const insertState = `INSERT INTO core.hws_cutover_state (workspace_id, organisation_id, state, verified_at) VALUES ($1, $2, 'verified', now())`;
    expect((await refusalIn(app, [tenant(w)], insertState, [w.id, w.org])).code).toBe('42501');
    expect((await refusalIn(admin, ['SET LOCAL ROLE crewflow_app', tenant(w)], insertState, [w.id, w.org])).code).toBe('42501');
    // crewflow_app may insert audit rows: one claiming the cutover verified changes nothing (the state table decides).
    await admin.query(
      `INSERT INTO core.audit_log (id, organisation_id, actor_user_id, action, metadata, entity_type, entity_id) VALUES (gen_random_uuid(), $1, NULL, $2, '{}'::jsonb, 'manager_workspace', $3)`,
      [w.org, HWS_CUTOVER_VERIFIED_ACTION, w.id],
    );
    expect(await stateOf(w)).toBeNull();
    expect(await resolveAs(w, true)).toBe('refused:upgrading');
  });

  it('re-check N-2: the cutover activation is one-way for every non-superuser role (no UPDATE / DELETE path)', async () => {
    await activate();
    try {
      for (const role of ['crewflow', 'crewflow_app', 'crewflow_worker']) {
        await refusalIn(admin, [`SET LOCAL ROLE ${role}`], 'DELETE FROM core.hws_cutover_activation', []);
        expect(await activeNow()).toBe(true);
        await refusalIn(admin, [`SET LOCAL ROLE ${role}`], 'UPDATE core.hws_cutover_activation SET activated_at = now()', []);
      }
      await refusalIn(app, [], 'DELETE FROM core.hws_cutover_activation', []);
      expect(await activeNow()).toBe(true);
      // TRUNCATE bypasses RLS: refused by the statement-level guard for the runtime login, crewflow and crewflow_app.
      expect((await refusalIn(app, [], 'TRUNCATE core.hws_cutover_activation', [])).code).toBe('42501');
      expect((await refusalIn(app, [], 'TRUNCATE core.hws_cutover_state', [])).code).toBe('42501');
      for (const role of ['crewflow', 'crewflow_app']) {
        expect((await refusalIn(admin, [`SET LOCAL ROLE ${role}`], 'TRUNCATE core.hws_cutover_activation', [])).code).toBe('42501');
      }
      expect(await activeNow()).toBe(true);
    } finally {
      await deactivate();
    }
  });

  it('fail-closed routing (H-1b): once the cutover is active, a workspace with no verified state is refused; before, it is served', async () => {
    const plain = await make('no-state');
    expect(await stateOf(plain)).toBeNull();
    expect(await resolveAs(plain, false)).toBe(plain.schema);
    expect(await resolveAs(plain, true)).toBe('refused:upgrading');
    expect(await resolveAs(served, true)).toBe(served.schema);
  });

  it('fail-closed routing (H-1b): a cutover whose very first query throws blocks nothing, yet no unverified workspace is served once active', async () => {
    const fresh = await make('scan-throws');
    let calls = 0;
    const failing: Q = async (sql, params) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('connection reset during the scan'), { code: '08006' });
      return appQuery(sql, params);
    };
    await expect(cutover([fresh.id], failing)).rejects.toMatchObject({ code: '08006' });
    expect(await migrationError(fresh)).toBeNull();
    expect(await stateOf(fresh)).toBeNull();
    expect(await resolveAs(fresh, true)).toBe('refused:upgrading');
  });

  it('fail-closed routing (H-1b, N-1): once active, the database marks a new workspace verified at insertion; it is served at once', async () => {
    const before = await make('pre-activation');
    expect(await stateOf(before)).toBeNull();
    await activate();
    try {
      expect(await activeNow()).toBe(true);
      const nw = await make('post-activation');
      expect(await stateOf(nw)).toBe('verified');
      expect(await resolveAs(nw, true)).toBe(nw.schema);
      expect(await stateOf(before)).toBeNull();
      expect(await resolveAs(before, true)).toBe('refused:upgrading');
    } finally {
      await deactivate();
    }
  });
});
