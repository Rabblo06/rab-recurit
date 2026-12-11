import 'reflect-metadata';
import { Client } from 'pg';
import { DataSource, QueryRunner } from 'typeorm';

import { STARTUP_EXIT_CODES } from '../../database/owner-login/runtime-db-config';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { runMigrateOnStart } from '../../database/typeorm/scripts/migrate/owner-login/migrate-on-start';
import {
  dryRunOrganisationSteps,
  heldBackOrganisations,
  ORG_SCOPE_BIND_SQL,
  OrganisationPassOptions,
  runOrganisationStep,
} from '../../engine/core-modules/upgrade/organisation-command-runner';
import { STAFF_DOCUMENT_PERMISSIONS_BACKFILL } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-document-permissions-backfill';
import {
  isOrganisationCommand,
  organisationCommand,
  OrganisationUpgradeCommand,
} from '../../engine/core-modules/upgrade/upgrade-commands/organisation-upgrade-command';
import { UPGRADE_COMMANDS, WORKSPACE_UPGRADE_COMMANDS } from '../../engine/core-modules/upgrade/upgrade-commands/registry';
import { upgradeSessionOf, UpgradeSession } from '../../engine/core-modules/upgrade/upgrade-migration.service';
import { commandStepName } from '../../engine/core-modules/upgrade/upgrade-sequence';
import { readHeldBackOrganisations } from '../../engine/core-modules/upgrade/upgrade-status.service';
import { readAppVersion } from '../../engine/core-modules/upgrade/upgrade-version';
import { hwsRuntimeOn } from './helpers/hws-fixtures';

/**
 * §75 / §78 (owner-approved 2026-12-09, fixes §78a 2026-12-10): the organisation-command runner and
 * core.upgrade_organisation_step against real PostgreSQL, in the layout this run was given (the first test records it):
 *   - owner-login (fresh): the app login is crewflow_owner (HWS off = test-hws-off, the production layout; HWS on = the
 *     default server job, post-HWS-cutover);
 *   - transition: a separated database moved by postgres-init/owner-login/transition-from-separated.sql, where crewflow_owner
 *     inherits rab_owner, rab_app, rab_secure_owner and crewflow (the layout §78a's defect 1 was reproduced in);
 *   - separated: the app login is crewflow_app (the migration-security harness). No crewflow_owner exists there, so the
 *     runner never runs (requireOwnerLogin); the runner cases record that and stop, and the role denials still run.
 * The runner runs as crewflow_owner (its login, or the admin session SET ROLE crewflow_owner where it is not a login),
 * holding the migration advisory lock, exactly as the locked start runs it.
 *
 *  - the state table: grants and RLS (no scope = no rows; insert only with scope 'upgrade', the organisation bound and the
 *    lock held; crewflow and crewflow_app refused);
 *  - the real §75 command: missing / partial / complete organisations, one permission_version bump per changed role,
 *    completed state rows, a re-run visits nobody;
 *  - owner decision 1: EVERY registered organisation command is idempotent (a second run with a fresh step changes nothing)
 *    and tolerates a newer schema (a column added to each declared table, as a later migration would);
 *  - one organisation failing (lock timeout) is rolled back, recorded failed and held back while the others complete; the
 *    held-back pass retries only it (attempt 2);
 *  - a dry run writes nothing (grants, versions, state, logbook); an undeclared write and a failing body are rolled back;
 *  - lead question (a), separated layout: crewflow is not a member of rab_secure_owner, so a crewflow session can neither read
 *    nor write the state and the pass fails closed before any body runs (the runner itself runs only on the owner login);
 *  - the locked start (HWS on only, as workspace-command-runner-start): a held-back organisation is retried on start, a
 *    second failure serves with exit 70 while the workspace pass still runs, and the next start completes it.
 */
jest.setTimeout(600_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const LOCK = "x'637265776d696772'::bigint";
const CODE = readAppVersion(process.env);
const MANAGER_KEYS = ['staff_document.configure', 'staff_document.manage', 'staff_document.view'];
type Row = Record<string, unknown>;
type Org = { id: string; roles: Record<string, string> };

let stepSeq = 0;
/** A fresh step name of the state table's shape (never the real §75 step, which only the start case uses). */
const step = (tag: string): string => `0.8.0_ItOrg${tag}${SFX}${String.fromCharCode(97 + (stepSeq++ % 26))}_1786724200000`;

describeIfDb('§78 organisation commands and core.upgrade_organisation_step (integration)', () => {
  const db = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  /** The app login of this layout's test database (crewflow_owner, or crewflow_app in the separated layout). */
  let login: Client;
  /** The runner session: current_user crewflow_owner (the login itself, or an admin session SET ROLE crewflow_owner). */
  let app: Client;
  let roleSession: Client | null = null;
  let hasRunner = false;
  let layout: 'owner-login' | 'transition' | 'separated' = 'owner-login';
  /** A runner case in a layout without crewflow_owner: recorded, nothing to run (the runner refuses any other login). */
  const noRunner = (what: string): boolean => {
    if (hasRunner) return false;
    // eslint-disable-next-line no-console
    console.log(`[§78] ${layout}: no crewflow_owner role, so the runner never runs here; not applicable: ${what}`);
    return true;
  };
  /** The runner's session, as the locked start has it: a TypeORM QueryRunner (UPDATE/DELETE results come back as [rows, count]). */
  let session: UpgradeSession;
  let runnerSource: DataSource | null = null;
  let runnerQr: QueryRunner | null = null;
  const lockSession = (sql: string) => session.query(sql);
  const created: string[] = [];
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);

  const sessionOf = (c: Client): UpgradeSession => ({ upgradeSession: true, query: async (sql, params) => (await c.query(sql, params as unknown[] | undefined)).rows });
  const seedOrg = async (label: string, grants: Record<string, string[]>): Promise<Org> => {
    const name = `os-${SFX}-${label}`;
    const [{ id }] = (await admin.query(`INSERT INTO core.organisation (name, slug) VALUES ($1::text, $1::text) RETURNING id::text AS id`, [name])).rows;
    created.push(id);
    const roles: Record<string, string> = {};
    for (const [key, perms] of Object.entries(grants)) {
      const [r] = (await admin.query(`INSERT INTO core.role (organisation_id, key, name, is_system) VALUES ($1, $2::text, $2::text, true) RETURNING id::text AS id`, [id, key])).rows;
      roles[key] = r.id;
      if (perms.length) {
        await admin.query(`INSERT INTO core.role_permission (role_id, permission_id, organisation_id) SELECT $1, p.id, $2 FROM core.permission p WHERE p.key = ANY ($3::text[])`, [r.id, id, perms]);
      }
    }
    return { id, roles };
  };
  const grantsOf = async (org: string): Promise<string[]> =>
    (
      await admin.query(
        `SELECT r.key || ':' || p.key AS g FROM core.role_permission rp JOIN core.role r ON r.id = rp.role_id JOIN core.permission p ON p.id = rp.permission_id
          WHERE rp.organisation_id = $1 ORDER BY 1`,
        [org],
      )
    ).rows.map((r: Row) => r.g as string);
  const versionsOf = async (org: string): Promise<Record<string, number>> =>
    Object.fromEntries((await admin.query(`SELECT key, permission_version AS v FROM core.role WHERE organisation_id = $1`, [org])).rows.map((r: Row) => [r.key, Number(r.v)]));
  const stateOf = async (name: string, org: string): Promise<Row[]> =>
    (
      await admin.query(
        `SELECT status, attempt, error_class, executed_by_version AS version, forced FROM core.upgrade_organisation_step WHERE name = $1 AND organisation_id = $2 ORDER BY attempt`,
        [name, org],
      )
    ).rows;
  const count = async (sql: string, params: unknown[] = []): Promise<number> => Number((await admin.query(sql, params)).rows[0].n);
  /** One pass on the owner login, holding the migration lock as the locked start does. */
  const pass = async (command: OrganisationUpgradeCommand, opts: Partial<OrganisationPassOptions> & { stepName: string; organisationIds: readonly string[] }) => {
    await lockSession(`SELECT pg_catalog.pg_advisory_lock(${LOCK})`);
    try {
      return await runOrganisationStep(session, command, { codeVersion: CODE, mode: 'full', dryRun: false, forced: false, log, ...opts });
    } finally {
      await lockSession(`SELECT pg_catalog.pg_advisory_unlock(${LOCK})`);
    }
  };
  /** In one rolled-back transaction of `c`: the SQLSTATE `fn` raised, or 'ok'. */
  const attempt = async (c: Client, fn: () => Promise<unknown>): Promise<string> => {
    await c.query('BEGIN');
    try {
      await fn();
      return 'ok';
    } catch (e) {
      return String((e as { code?: string }).code ?? 'error');
    } finally {
      await c.query('ROLLBACK');
    }
  };
  const insertState = (c: Client, org: string, name: string) =>
    c.query(`INSERT INTO core.upgrade_organisation_step (name, organisation_id, status, attempt, executed_by_version, error_class, forced) VALUES ($1, $2, 'completed', 1, $3, NULL, false)`, [name, org, CODE]);

  beforeAll(async () => {
    admin = new Client({ connectionString: db.adminUrl });
    login = new Client({ connectionString: db.appUrl });
    await admin.connect();
    await login.connect();
    const me = (await login.query(`SELECT current_user::text AS u`)).rows[0].u as string;
    const [facts] = (
      await admin.query(
        `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crewflow_owner') AS owner,
                -- transition-from-separated.sql: the provider admin grants rab_owner (and rab_app, rab_secure_owner, crewflow) WITH
                -- INHERIT; a fresh owner-login bootstrap's crewflow_owner created those roles and granted itself the inheriting
                -- membership (the admin's automatic one does not inherit).
                EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                         WHERE r.rolname = 'rab_owner' AND u.rolname = 'crewflow_owner' AND m.inherit_option AND m.grantor <> u.oid) AS transitioned`,
      )
    ).rows;
    layout = me === 'crewflow_owner' ? (facts.transitioned ? 'transition' : 'owner-login') : 'separated';
    if (me === 'crewflow_owner') app = login;
    else if (facts.owner) {
      roleSession = new Client({ connectionString: db.adminUrl });
      await roleSession.connect();
      await roleSession.query(`SET ROLE crewflow_owner`);
      app = roleSession;
    } else app = login;
    hasRunner = me === 'crewflow_owner' || facts.owner === true;
    runnerSource = new DataSource({ type: 'postgres', url: me === 'crewflow_owner' ? db.appUrl : db.adminUrl, name: `orgcmd-${SFX}` });
    await runnerSource.initialize();
    runnerQr = runnerSource.createQueryRunner();
    await runnerQr.connect();
    if (me !== 'crewflow_owner' && facts.owner) await runnerQr.query(`SET ROLE crewflow_owner`);
    session = upgradeSessionOf(runnerQr);
  });

  afterAll(async () => {
    // Best effort: the fixtures are this run's own organisations (their state rows go with them, ON DELETE CASCADE).
    for (const id of created) {
      await admin.query(`DELETE FROM core.role_permission WHERE organisation_id = $1`, [id]).catch(() => undefined);
      await admin.query(`DELETE FROM core.role WHERE organisation_id = $1`, [id]).catch(() => undefined);
      await admin.query(`DELETE FROM core.organisation WHERE id = $1`, [id]).catch(() => undefined);
    }
    await runnerQr?.release();
    await runnerSource?.destroy();
    await roleSession?.end();
    await login?.end();
    await admin?.end();
  });

  it('layout: recorded; the state table is owned by rab_secure_owner, FORCE RLS, no UPDATE for anyone, nothing for crewflow / crewflow_app', async () => {
    const [facts] = (
      await admin.query(
        `SELECT pg_has_role('crewflow', 'rab_secure_owner', 'MEMBER') AS crewflow_member,
                pg_has_role('crewflow_app', 'rab_secure_owner', 'MEMBER') AS app_member,
                (SELECT pg_get_userbyid(relowner)::text FROM pg_class WHERE oid = 'core.upgrade_organisation_step'::regclass) AS owner,
                (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'core.upgrade_organisation_step'::regclass) AS forced,
                has_table_privilege('crewflow', 'core.upgrade_organisation_step', 'SELECT, INSERT, UPDATE, DELETE') AS crewflow_any,
                has_table_privilege('crewflow_app', 'core.upgrade_organisation_step', 'SELECT, INSERT, UPDATE, DELETE') AS app_any,
                (SELECT array_agg(polname::text || ':' || array_to_string(polroles::regrole[]::text[], ',') ORDER BY polname)
                   FROM pg_policy WHERE polrelid = 'core.upgrade_organisation_step'::regclass) AS policies`,
      )
    ).rows;
    const runnerLogin = (await login.query(`SELECT current_user::text AS u`)).rows[0].u;
    // eslint-disable-next-line no-console
    console.log(`[§78] layout: ${layout}; HWS_RUNTIME_ENABLED=${process.env.HWS_RUNTIME_ENABLED ?? 'unset'}; app login ${runnerLogin}; runner ${hasRunner ? 'crewflow_owner' : 'none'}`);
    expect(facts).toEqual({
      crewflow_member: false,
      app_member: false,
      owner: 'rab_secure_owner',
      forced: true,
      crewflow_any: false,
      app_any: false,
      policies: ['upgrade_organisation_step_insert:-', 'upgrade_organisation_step_runtime_deny:crewflow_app', 'upgrade_organisation_step_select:-'],
    });
    if (hasRunner) {
      const [owner] = (
        await admin.query(
          `SELECT pg_has_role('crewflow_owner', 'rab_secure_owner', 'USAGE') AS secure_usage,
                  pg_has_role('crewflow_owner', 'crewflow', 'SET') AS can_set_crewflow,
                  has_table_privilege('crewflow_owner', 'core.upgrade_organisation_step', 'SELECT, INSERT') AS rw,
                  has_table_privilege('crewflow_owner', 'core.upgrade_organisation_step', 'UPDATE') AS can_update`,
        )
      ).rows;
      expect(owner).toEqual({ secure_usage: true, can_set_crewflow: true, rw: true, can_update: false });
    }
  });

  it('§78a, every layout: crewflow_owner does NOT inherit crewflow_app; its state write succeeds; crewflow and crewflow_app each get 42501', async () => {
    const z = await seedOrg('s78a', { manager: [] });
    const name = step('Fix');
    const [roles] = (
      await admin.query(
        `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crewflow_owner') AS owner,
                CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crewflow_owner')
                     THEN pg_has_role('crewflow_owner', 'crewflow_app', 'USAGE') END AS inherits_app,
                CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crewflow_owner')
                     THEN pg_has_role('crewflow_owner', 'crewflow', 'USAGE') END AS inherits_crewflow`,
      )
    ).rows;
    // eslint-disable-next-line no-console
    console.log(`[§78a] ${layout}: crewflow_owner ${roles.owner ? `inherits crewflow=${roles.inherits_crewflow}, crewflow_app=${roles.inherits_app}` : 'absent'}`);
    // The deny names crewflow_app; if crewflow_owner inherited it, the deny would refuse the runner again (defect 1).
    expect(roles.owner).toBe(hasRunner);
    if (roles.owner) {
      expect(roles.inherits_app).toBe(false);
      expect(roles.inherits_crewflow).toBe(true); // why the deny may not name crewflow
    }
    const write = async (c: Client) => {
      await c.query(`SELECT pg_catalog.pg_advisory_xact_lock(${LOCK})`);
      await c.query(ORG_SCOPE_BIND_SQL, ['upgrade', z.id]);
      await insertState(c, z.id, name);
      expect((await c.query(`SELECT count(*)::int AS n FROM core.upgrade_organisation_step WHERE name = $1`, [name])).rows[0].n).toBe(1);
    };
    if (hasRunner) expect(await attempt(app, () => write(app))).toBe('ok');
    for (const role of ['crewflow', 'crewflow_app']) {
      expect(
        await attempt(admin, async () => {
          await admin.query(`SET LOCAL ROLE ${role}`);
          await write(admin);
        }),
      ).toBe('42501');
    }
    expect(await stateOf(name, z.id)).toEqual([]);
  });

  it('state table RLS: insert only with scope upgrade + the organisation bound + the lock; no scope reads nothing; crewflow / crewflow_app refused', async () => {
    if (noRunner('state table RLS through the runner')) return;
    const a = await seedOrg('rls-a', { manager: [] });
    const b = await seedOrg('rls-b', { manager: [] });
    const name = step('Rls');
    const bind = (scope: string, org: string) => app.query(ORG_SCOPE_BIND_SQL, [scope, org]);
    const lock = () => app.query(`SELECT pg_catalog.pg_advisory_xact_lock(${LOCK})`);
    // The legitimate write, and what each scope then sees, in one rolled-back transaction.
    expect(
      await attempt(app, async () => {
        await lock();
        await bind('upgrade', a.id);
        await insertState(app, a.id, name);
        expect((await app.query(`SELECT count(*)::int AS n FROM core.upgrade_organisation_step WHERE name = $1`, [name])).rows[0].n).toBe(1);
        await bind('status', '');
        expect((await app.query(`SELECT count(*)::int AS n FROM core.upgrade_organisation_step WHERE name = $1`, [name])).rows[0].n).toBe(1);
        await bind('status', b.id);
        expect((await app.query(`SELECT count(*)::int AS n FROM core.upgrade_organisation_step WHERE name = $1`, [name])).rows[0].n).toBe(0);
        await bind('', '');
        expect((await app.query(`SELECT count(*)::int AS n FROM core.upgrade_organisation_step WHERE name = $1`, [name])).rows[0].n).toBe(0);
      }),
    ).toBe('ok');
    // Denials (42501: row-level security or privilege), each in its own rolled-back transaction.
    expect(await attempt(app, async () => (await bind('upgrade', a.id), insertState(app, a.id, name)))).toBe('42501'); // no lock
    expect(await attempt(app, async () => (await lock(), await bind('upgrade', b.id), insertState(app, a.id, name)))).toBe('42501'); // another organisation
    expect(await attempt(app, async () => (await lock(), await bind('upgrade', ''), insertState(app, a.id, name)))).toBe('42501'); // unbound
    expect(await attempt(app, async () => (await lock(), await bind('status', a.id), insertState(app, a.id, name)))).toBe('42501'); // read scope
    expect(await attempt(app, async () => (await lock(), await bind('upgrade', a.id), await insertState(app, a.id, name), app.query(`UPDATE core.upgrade_organisation_step SET attempt = 9 WHERE name = $1`, [name])))).toBe('42501');
    // As crewflow / crewflow_app (the admin session switches role; the role's own rights apply), with scope, binding and lock.
    for (const role of ['crewflow', 'crewflow_app']) {
      const asRole = async (scope: string, fn: () => Promise<unknown>) =>
        attempt(admin, async () => {
          await admin.query(`SELECT pg_catalog.pg_advisory_xact_lock(${LOCK})`);
          await admin.query(ORG_SCOPE_BIND_SQL, [scope, a.id]);
          await admin.query(`SET LOCAL ROLE ${role}`);
          await fn();
        });
      expect(await asRole('upgrade', () => insertState(admin, a.id, name))).toBe('42501');
      expect(await asRole('status', () => admin.query(`SELECT 1 FROM core.upgrade_organisation_step LIMIT 1`))).toBe('42501');
    }
    expect(await stateOf(name, a.id)).toEqual([]);
  });

  it('§75 real command: adds only the missing staff_document grants, bumps each changed role once, records completed; a re-run visits nobody', async () => {
    if (noRunner('§75 real command')) return;
    const all = [...MANAGER_KEYS];
    const missing = await seedOrg('missing', { manager: ['staff.view'], staff: [], ceo: [] });
    const partial = await seedOrg('partial', { manager: ['staff_document.view'], staff: [] });
    const complete = await seedOrg('complete', { manager: all, staff: ['staff_document.own'] });
    const noStaff = await seedOrg('nostaff', { manager: [] });
    const ids = [missing.id, partial.id, complete.id, noStaff.id];
    const before = await Promise.all(ids.map(versionsOf));
    const name = step('Real');
    const from = lines.length;

    const report = await pass(STAFF_DOCUMENT_PERMISSIONS_BACKFILL, { stepName: name, organisationIds: ids });
    expect(report).toEqual(expect.objectContaining({ visited: 4, completed: 4, changed: 4 + 3 + 0 + 3, failed: [] }));

    const manager = MANAGER_KEYS.map((k) => `manager:${k}`);
    expect(await grantsOf(missing.id)).toEqual([...manager, 'manager:staff.view', 'staff:staff_document.own'].sort());
    expect(await grantsOf(partial.id)).toEqual([...manager, 'staff:staff_document.own'].sort());
    expect(await grantsOf(complete.id)).toEqual([...manager, 'staff:staff_document.own'].sort());
    expect(await grantsOf(noStaff.id)).toEqual(manager);
    const after = await Promise.all(ids.map(versionsOf));
    expect(after[0]).toEqual({ manager: before[0]!.manager! + 1, staff: before[0]!.staff! + 1, ceo: before[0]!.ceo });
    expect(after[1]).toEqual({ manager: before[1]!.manager! + 1, staff: before[1]!.staff! + 1 });
    expect(after[2]).toEqual(before[2]);
    expect(after[3]).toEqual({ manager: before[3]!.manager! + 1 });
    for (const id of ids) expect(await stateOf(name, id)).toEqual([{ status: 'completed', attempt: 1, error_class: null, version: CODE, forced: false }]);
    const mine = lines.slice(from);
    expect(mine.filter((l) => /: organisation [0-9a-f-]{36}: checked/.test(l))).toHaveLength(4);
    expect(mine.join('\n')).not.toMatch(/os-|@|password/i);

    const again = await pass(STAFF_DOCUMENT_PERMISSIONS_BACKFILL, { stepName: name, organisationIds: ids });
    expect(again).toEqual(expect.objectContaining({ visited: 0, completed: 0, changed: 0, failed: [] }));
    expect(await Promise.all(ids.map(versionsOf))).toEqual(after);
  });

  describe('owner decision 1: every registered organisation command is idempotent and tolerates a newer schema', () => {
    const registered = Object.entries(UPGRADE_COMMANDS).flatMap(([key, list]) =>
      list.filter(isOrganisationCommand).map((c) => ({ version: `${key.replace('-', '.')}.0`, command: c })),
    );

    it('the registry has at least the §75 command', () => {
      expect(registered.map((r) => commandStepName(r.version, r.command))).toContain('0.8.0_StaffDocumentPermissionsBackfill_1786724200000');
    });

    it.each(registered.map((r) => [commandStepName(r.version, r.command), r.command] as const))('%s', async (_label, command) => {
      if (noRunner('idempotency / newer schema')) return;
      const roles = { ceo: [], manager: [], venue_manager: [], staff: [] };
      const first = await seedOrg(`idem-${command.timestamp}`, roles);
      const r1 = await pass(command, { stepName: step('IdemA'), organisationIds: [first.id] });
      expect(r1).toEqual(expect.objectContaining({ visited: 1, completed: 1, failed: [] }));
      const grants = await grantsOf(first.id);
      const versions = await versionsOf(first.id);

      // Run again under a fresh step: a no-op.
      const r2 = await pass(command, { stepName: step('IdemB'), organisationIds: [first.id] });
      expect(r2).toEqual(expect.objectContaining({ visited: 1, completed: 1, changed: 0, failed: [] }));
      expect(await grantsOf(first.id)).toEqual(grants);
      expect(await versionsOf(first.id)).toEqual(versions);

      // A newer schema: what a later migration might do to each declared table (a nullable column, a NOT NULL column with a
      // default). The organisation that already ran is a no-op; one that never ran still completes.
      const col = `it_newer_${SFX}`;
      const tables = [...command.writes];
      const later = await seedOrg(`later-${command.timestamp}`, roles);
      try {
        for (const t of tables) await admin.query(`ALTER TABLE core.${t} ADD COLUMN ${col} text, ADD COLUMN ${col}_n integer NOT NULL DEFAULT 0`);
        const r3 = await pass(command, { stepName: step('IdemC'), organisationIds: [first.id] });
        expect(r3).toEqual(expect.objectContaining({ visited: 1, completed: 1, changed: 0, failed: [] }));
        const r4 = await pass(command, { stepName: step('IdemD'), organisationIds: [later.id] });
        expect(r4).toEqual(expect.objectContaining({ visited: 1, completed: 1, changed: r1.changed, failed: [] }));
      } finally {
        for (const t of tables) await admin.query(`ALTER TABLE core.${t} DROP COLUMN IF EXISTS ${col}, DROP COLUMN IF EXISTS ${col}_n`);
      }
      expect(await grantsOf(first.id)).toEqual(grants);
      expect(await grantsOf(later.id)).toEqual(grants);
    });
  });

  it('one organisation failing is rolled back, recorded failed and held back; the others complete; the held-back pass retries only it', async () => {
    if (noRunner('hold-back and retry')) return;
    const x = await seedOrg('fail-x', { manager: [], staff: [] });
    const y = await seedOrg('fail-y', { manager: [], staff: [] });
    const vx = await versionsOf(x.id);
    const name = step('Hold');
    // Another session holds X's manager role row: the grant insert's key-share lock waits past the runner's lock_timeout.
    const locker = new Client({ connectionString: db.adminUrl });
    await locker.connect();
    try {
      await locker.query('BEGIN');
      await locker.query(`SELECT 1 FROM core.role WHERE id = $1 FOR UPDATE`, [x.roles.manager]);
      const report = await pass(STAFF_DOCUMENT_PERMISSIONS_BACKFILL, { stepName: name, organisationIds: [x.id, y.id] });
      expect(report).toEqual(expect.objectContaining({ visited: 2, completed: 1, failed: [{ organisationId: x.id, errorClass: 'LOCK_TIMEOUT', attempt: 1 }] }));
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      await locker.end();
    }
    expect(await grantsOf(x.id)).toEqual([]);
    expect(await versionsOf(x.id)).toEqual(vx);
    expect(await grantsOf(y.id)).toHaveLength(4);
    expect(await stateOf(name, x.id)).toEqual([{ status: 'failed', attempt: 1, error_class: 'LOCK_TIMEOUT', version: CODE, forced: false }]);
    expect(await stateOf(name, y.id)).toEqual([expect.objectContaining({ status: 'completed', attempt: 1 })]);
    expect(lines.join('\n')).toContain(`organisation ${x.id} LOCK_TIMEOUT (attempt 1): rolled back, held back`);
    // §81: the admin Health summary (status scope, the runner's own login, no lock) names the step with one organisation.
    expect((await readHeldBackOrganisations(session)).filter((h) => h.step === name)).toEqual([{ step: name, organisations: 1 }]);

    await lockSession(`SELECT pg_catalog.pg_advisory_lock(${LOCK})`);
    try {
      expect(await heldBackOrganisations(session, name)).toEqual([{ organisationId: x.id, attempt: 1 }]);
    } finally {
      await lockSession(`SELECT pg_catalog.pg_advisory_unlock(${LOCK})`);
    }
    const retry = await pass(STAFF_DOCUMENT_PERMISSIONS_BACKFILL, { stepName: name, mode: 'held-back', organisationIds: [x.id, y.id] });
    expect(retry).toEqual(expect.objectContaining({ mode: 'held-back', visited: 1, completed: 1, changed: 4, failed: [] }));
    expect(await stateOf(name, x.id)).toEqual([
      expect.objectContaining({ status: 'failed', attempt: 1 }),
      { status: 'completed', attempt: 2, error_class: null, version: CODE, forced: false },
    ]);
    expect(await stateOf(name, y.id)).toHaveLength(1);
    expect(await heldBackOrganisations(session, name)).toEqual([]);
    // §81: a completed retry clears the step from the admin summary.
    expect((await readHeldBackOrganisations(session)).filter((h) => h.step === name)).toEqual([]);
  });

  it('§81 the admin held-back summary: crewflow_app and crewflow are refused (42501), in every layout', async () => {
    for (const role of ['crewflow_app', 'crewflow']) {
      await admin.query(`SET ROLE ${role}`);
      try {
        await expect(readHeldBackOrganisations(sessionOf(admin))).rejects.toMatchObject({ code: '42501' });
      } finally {
        await admin.query('RESET ROLE');
      }
    }
  });

  it('dry run: READ ONLY, reports what it would add, writes nothing (grants, versions, state, logbook)', async () => {
    if (noRunner('dry run')) return;
    const d = await seedOrg('dry', { manager: [], staff: [] });
    const name = step('Dry');
    const snapshot = async () => ({
      grants: await grantsOf(d.id),
      versions: await versionsOf(d.id),
      state: await count(`SELECT count(*)::int AS n FROM core.upgrade_organisation_step WHERE organisation_id = $1`, [d.id]),
      logbook: await count(`SELECT count(*)::int AS n FROM core.upgrade_migration`),
    });
    const before = await snapshot();
    const from = lines.length;
    const report = await pass(STAFF_DOCUMENT_PERMISSIONS_BACKFILL, { stepName: name, organisationIds: [d.id], dryRun: true });
    expect(report).toEqual(expect.objectContaining({ dryRun: true, visited: 1, completed: 1, changed: 4, failed: [] }));
    expect(lines.slice(from).join('\n')).toMatch(/\[dry run, nothing written\]: organisation [0-9a-f-]{36}: checked 4, would add 4, skipped 0/);
    expect(await snapshot()).toEqual(before);

    // The operator path over the real registry: reads only, writes nothing.
    await lockSession(`SELECT pg_catalog.pg_advisory_lock(${LOCK})`);
    try {
      await dryRunOrganisationSteps(session, { codeVersion: CODE, versions: [CODE], registry: UPGRADE_COMMANDS, log });
    } finally {
      await lockSession(`SELECT pg_catalog.pg_advisory_unlock(${LOCK})`);
    }
    expect(await snapshot()).toEqual(before);
  });

  it('an undeclared write and a failing body are refused for that organisation and rolled back', async () => {
    if (noRunner('undeclared write / failing body')) return;
    const u = await seedOrg('undeclared', { manager: [], staff: [] });
    const v0 = await versionsOf(u.id);
    const sneaky = organisationCommand({
      name: 'ItSneaky',
      timestamp: 1786724299001,
      writes: ['role'],
      runOnOrganisation: async ({ query, organisationId }) => {
        await query(
          `INSERT INTO core.role_permission (role_id, permission_id, organisation_id)
           SELECT r.id, p.id, r.organisation_id FROM core.role r, core.permission p WHERE r.organisation_id = $1 AND r.key = 'staff' AND p.key = 'staff_document.own'`,
          [organisationId],
        );
        return { changed: 1, summary: 'wrote role_permission' };
      },
    });
    const failing = organisationCommand({
      name: 'ItFailing',
      timestamp: 1786724299002,
      writes: ['role'],
      runOnOrganisation: async ({ query, organisationId }) => {
        await query(`UPDATE core.role SET permission_version = permission_version + 1 WHERE organisation_id = $1 AND key = 'manager'`, [organisationId]);
        await query(`SELECT 1 / 0`);
        return { changed: 1, summary: 'unreachable' };
      },
    });
    const n1 = step('Sneaky');
    const r1 = await pass(sneaky, { stepName: n1, organisationIds: [u.id] });
    expect(r1.failed).toEqual([{ organisationId: u.id, errorClass: 'UNDECLARED_WRITE', attempt: 1 }]);
    const n2 = step('Failing');
    const r2 = await pass(failing, { stepName: n2, organisationIds: [u.id] });
    expect(r2.failed).toEqual([{ organisationId: u.id, errorClass: 'SQLSTATE_22012', attempt: 1 }]);
    expect(await grantsOf(u.id)).toEqual([]);
    expect(await versionsOf(u.id)).toEqual(v0);
    expect(await stateOf(n2, u.id)).toEqual([{ status: 'failed', attempt: 1, error_class: 'SQLSTATE_22012', version: CODE, forced: false }]);
  });

  it('lead question (a), separated layout: a crewflow session cannot read or write the state, so the pass fails closed before any body runs', async () => {
    const z = await seedOrg('separated', { manager: [], staff: [] });
    const name = step('Sep');
    const cf = new Client({ connectionString: db.adminUrl });
    await cf.connect();
    try {
      await cf.query(`SET ROLE crewflow`);
      const [who] = (await cf.query(`SELECT current_user::text AS u, pg_has_role(current_user, 'rab_secure_owner', 'MEMBER') AS member, r.rolsuper AS su, r.rolbypassrls AS bypass FROM pg_roles r WHERE r.rolname = current_user`)).rows;
      expect(who).toEqual({ u: 'crewflow', member: false, su: false, bypass: false });
      // The state write itself, with everything else in place (scope, binding, lock): refused.
      expect(
        await attempt(cf, async () => {
          await cf.query(`SELECT pg_catalog.pg_advisory_xact_lock(${LOCK})`);
          await cf.query(ORG_SCOPE_BIND_SQL, ['upgrade', z.id]);
          await insertState(cf, z.id, name);
        }),
      ).toBe('42501');
      // The whole pass on that session: it throws (fail closed); no organisation body ran, nothing was recorded.
      await cf.query(`SELECT pg_catalog.pg_advisory_lock(${LOCK})`);
      let code = '';
      try {
        await runOrganisationStep(sessionOf(cf), STAFF_DOCUMENT_PERMISSIONS_BACKFILL, {
          codeVersion: CODE,
          stepName: name,
          mode: 'full',
          dryRun: false,
          forced: false,
          log,
          organisationIds: [z.id],
        });
      } catch (e) {
        code = String((e as { code?: string }).code);
      } finally {
        await cf.query(`SELECT pg_catalog.pg_advisory_unlock(${LOCK})`);
      }
      expect(code).toBe('42501');
    } finally {
      await cf.end();
    }
    expect(await grantsOf(z.id)).toEqual([]);
    expect(await stateOf(name, z.id)).toEqual([]);
  });

  // The locked start reaches 0.8.0's instance steps only past 0.7.0's HWS cutover, i.e. with HWS on (as
  // workspace-command-runner-start.integration.spec.ts); the HWS-off job skips this case.
  (hwsRuntimeOn() ? it : it.skip)('the locked start retries held-back organisations of the real §75 step; a second failure serves with exit 70 and the workspace pass still runs', async () => {
    if (layout !== 'owner-login') {
      // eslint-disable-next-line no-console
      console.log(`[§78] ${layout}: the locked-start case runs on the owner-login CI database only (a built 0.8.0 logbook)`);
      return;
    }
    const REAL = commandStepName('0.8.0', STAFF_DOCUMENT_PERMISSIONS_BACKFILL);
    expect(await count(`SELECT count(*)::int AS n FROM core.upgrade_migration WHERE name = $1 AND workspace_id IS NULL AND status = 'completed'`, [REAL])).toBeGreaterThan(0);
    const h1 = await seedOrg('start-1', { manager: [], staff: [] });
    const h2 = await seedOrg('start-2', { manager: [], staff: [] });
    for (const h of [h1, h2]) {
      await admin.query(`INSERT INTO core.upgrade_organisation_step (name, organisation_id, status, attempt, executed_by_version, error_class, forced) VALUES ($1, $2, 'failed', 1, $3, 'IT_PROBE', false)`, [REAL, h.id, CODE]);
    }
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: 'test', PG_DATABASE_URL: db.appUrl, CREWFLOW_MIGRATE_ON_START: 'true', HWS_RUNTIME_ENABLED: 'true' };
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const start = () =>
      runMigrateOnStart({ migrationApprovalMode: 'none' }, { env, log, cacheFlush: async () => undefined, testWorkspace: { registry: WORKSPACE_UPGRADE_COMMANDS, workspaceIds: [] } });

    const locker = new Client({ connectionString: db.adminUrl });
    await locker.connect();
    let first: Awaited<ReturnType<typeof start>> | undefined;
    try {
      await locker.query('BEGIN');
      await locker.query(`SELECT 1 FROM core.role WHERE id = $1 FOR UPDATE`, [h1.roles.manager]);
      first = await start();
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      await locker.end();
    }
    if (!first) throw new Error('the first start returned nothing');
    expect({ outcome: first.outcome, exit: STARTUP_EXIT_CODES[first.outcome], serve: first.serve }).toEqual({ outcome: 'degradedContinue', exit: 70, serve: true });
    expect(first.upgrade?.workspaces).not.toBeNull();
    const retry = first.upgrade!.organisations.find((o) => o.step === REAL)!;
    expect(retry).toEqual(expect.objectContaining({ mode: 'held-back', dryRun: false }));
    expect(retry.failed).toEqual([{ organisationId: h1.id, errorClass: 'LOCK_TIMEOUT', attempt: 2 }]);
    expect(await stateOf(REAL, h2.id)).toEqual([expect.objectContaining({ status: 'failed', attempt: 1 }), expect.objectContaining({ status: 'completed', attempt: 2 })]);
    expect(await grantsOf(h2.id)).toHaveLength(4);
    expect(await grantsOf(h1.id)).toEqual([]);

    const second = await start();
    expect({ outcome: second.outcome, exit: STARTUP_EXIT_CODES[second.outcome] }).toEqual({ outcome: 'ok', exit: 0 });
    expect(await stateOf(REAL, h1.id)).toEqual([
      expect.objectContaining({ status: 'failed', attempt: 1 }),
      expect.objectContaining({ status: 'failed', attempt: 2, error_class: 'LOCK_TIMEOUT' }),
      expect.objectContaining({ status: 'completed', attempt: 3 }),
    ]);
    expect(await grantsOf(h1.id)).toHaveLength(4);
    expect(await stateOf(REAL, h2.id)).toHaveLength(2);
  });
});
