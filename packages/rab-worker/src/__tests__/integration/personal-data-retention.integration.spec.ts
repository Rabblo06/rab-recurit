import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '@rab/server/app.module';
import { PasswordHashingService } from '@rab/server/engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';
import { isNeverDeleteTable } from '../../queues/rab-maintenance/daily-retention.job';
import {
  NO_RETENTION_OVERRIDE,
  PersonalDataRetentionConfig,
  PersonalDataStepReport,
  RetentionOverride,
  runPersonalDataRetention,
} from '../../queues/rab-maintenance/personal-data-retention.job';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Phase D-1 N1-N4 switched ON (owner 2027-01-01 03:05 UTC: purge mode in production from the first deploy), the owner's
 * acceptance tests through the REAL job (runPersonalDataRetention: count, the 10 % guard, bounded batches) on real
 * PostgreSQL, the runtime login for every product call, the superuser admin connection only for back-dated fixtures,
 * catalogue reads and the rolled-back SF-5 simulation:
 *  - each purge deletes only expired rows (N1 read > 90 d, N2 unread > 180 d; N4 > 365 d; N3: a live / recent session stays);
 *  - the 10 % guard stops a big purge, per organisation (notifications) and per run (login history), fail closed, and the
 *    one-day override lifts it for the named step only;
 *  - audit_log, attendance, payroll (every NEVER_DELETE_TABLE_PATTERNS table in every schema) and the no-show flags
 *    (core.worker_event, event_type 'no_show') are untouched by a full purge-mode run;
 *  - no tenant context bound, as the runtime login (crewflow_owner in CI): 0 notification rows visible or deletable, and the
 *    notification purge deletes 0; the R-8 guard refuses a direct DELETE on login_history / user_session (42501);
 *  - H222: notification_delete_worker exists with exactly the approved predicate (DELETE, PERMISSIVE, PUBLIC), RLS / FORCE
 *    unchanged, nothing granted to PUBLIC; with notification_tenant dropped (SF-5's end state, simulated and rolled back) a
 *    non-worker context deletes 0 of another member's notifications and the worker marker deletes exactly the one row;
 *  - BUG-043 (#588) column check: crewflow holds no column UPDATE on login_history, and its UPDATE / DELETE get 42501.
 * The system-wide N3 / N4 runs only ever find this file's own back-dated rows (other specs write recent rows) and the
 * override run removes this file's bulk rows again.
 */
jest.setTimeout(180_000);

// Never skipped: the gate throws when the TEST database pair is missing or invalid.
integrationTestDatabaseReady();

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const codeOf = (e: unknown) => (e as { driverError?: { code?: string }; code?: string })?.driverError?.code ?? (e as { code?: string })?.code;
/** TypeORM's PostgreSQL driver returns [rows, affected] for a DELETE / UPDATE: the RETURNING rows only. */
const returned = (result: unknown): Array<{ id: string }> =>
  (Array.isArray(result) && result.length === 2 && Array.isArray(result[0]) ? result[0] : result) as Array<{ id: string }>;

/** The owner's production setting (compose): every N1-N4 step in purge mode, the floors as the periods. */
const ON: PersonalDataRetentionConfig = {
  notifications: { mode: 'purge', readDays: 90, unreadDays: 180 },
  sessions: { mode: 'purge', days: 30 },
  loginHistory: { mode: 'purge', days: 365 },
};
const only = (step: 'notifications' | 'sessions' | 'loginHistory'): PersonalDataRetentionConfig => ({
  notifications: { ...ON.notifications, mode: step === 'notifications' ? 'purge' : 'off' },
  sessions: { ...ON.sessions, mode: step === 'sessions' ? 'purge' : 'off' },
  loginHistory: { ...ON.loginHistory, mode: step === 'loginHistory' ? 'purge' : 'off' },
});

describe('Phase D-1 retention switched on: the owner acceptance tests (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let admin: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;
  let managerX: TestIdentity;
  let staffX: TestIdentity;
  let managerY: TestIdentity;
  let staffY: TestIdentity;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    admin = createAdminDataSource();
    await admin.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource: admin, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    const orgX = await factory.createOrganisation('d1-on-x');
    managerX = await factory.createInternalManager(orgX);
    staffX = await factory.createStaff(orgX, { owner: managerX });
    const orgY = await factory.createOrganisation('d1-on-y');
    managerY = await factory.createInternalManager(orgY);
    staffY = await factory.createStaff(orgY, { owner: managerY });
  });

  afterAll(async () => {
    await admin?.destroy();
    await app?.close();
  });

  const run = (config: PersonalDataRetentionConfig, override: RetentionOverride = NO_RETENTION_OVERRIDE) =>
    runPersonalDataRetention({ runtimeDataSource: dataSource, lockDataSource: dataSource, tenantContext }, config, {
      pauseMs: 0,
      capScale: 1,
      override,
      errorLabel: (e) => codeOf(e) ?? (e as Error)?.name ?? 'error',
    });
  const stepOf = (reports: PersonalDataStepReport[], step: PersonalDataStepReport['step']) => reports.find((r) => r.step === step)!;
  const asWorker = <T>(who: TestIdentity, fn: (m: EntityManager) => Promise<T>) =>
    tenantContext.runInTenantContext({ organisationId: who.organisationId, workspaceId: null, userId: '', role: '', actorType: 'worker' }, fn);
  const note = (who: TestIdentity, createdDaysAgo: number, read: boolean) =>
    asWorker(who, async (m) => {
      const [row] = (await m.query(
        `INSERT INTO core.notification (organisation_id, user_id, type, title, message, read_at, created_at) VALUES ($1, $2, 'TEST', 'd1-on', 'm', $3, $4) RETURNING id`,
        [who.organisationId, who.userId, read ? ago(createdDaysAgo - 1) : null, ago(createdDaysAgo)],
      )) as Array<{ id: string }>;
      return row!.id;
    });
  const noteExists = async (id: string) => (await admin.query(`SELECT 1 FROM core.notification WHERE id = $1`, [id])).length === 1;
  const loginRow = async (daysAgo: number, email: string) => {
    const id = randomUUID();
    await admin.query(`INSERT INTO core.login_history (id, organisation_id, user_id, email, success, provider, created_at) VALUES ($1, NULL, NULL, $2, true, 'password', $3)`, [
      id,
      email,
      ago(daysAgo),
    ]);
    return id;
  };
  const loginCount = async (email: string) => Number((await admin.query(`SELECT count(*)::int AS n FROM core.login_history WHERE email = $1`, [email]))[0].n);

  // ------------------------------------------------------------------------------------------- N1/N2 + the per-organisation guard

  it('N1/N2 purge deletes only expired notifications; the 10 % guard refuses organisation Y in the same run and deletes nothing there', async () => {
    // Rows the factory itself may have written for Y (recent, never expired): counted into Y's total.
    const yBase = Number((await admin.query(`SELECT count(*)::int AS n FROM core.notification WHERE organisation_id = $1`, [managerY.organisationId]))[0].n);
    expect(yBase).toBeLessThan(7); // so Y's one expired row stays over 10 %
    const x = {
      read100: await note(staffX, 100, true), // expired (read > 90 d)
      unread200: await note(staffX, 200, false), // expired (unread > 180 d)
      unread100: await note(staffX, 100, false), // kept: unread, 90-180 d
      read89: await note(staffX, 89, true), // kept: read, inside 90 d
    };
    const xRecent: string[] = [];
    for (let i = 0; i < 20; i += 1) xRecent.push(await note(staffX, 1, i % 2 === 0)); // 2 of 24 = 8.3 %: allowed
    const y = { read100: await note(staffY, 100, true), recent1: await note(staffY, 1, true), recent2: await note(staffY, 2, false) }; // 1 of (yBase + 3) > 10 %

    const reports = await run(only('notifications'));
    const step = stepOf(reports, 'notifications');
    expect(step).toMatchObject({ status: 'ran', mode: 'purge' });
    expect(step.rows.notification).toBeGreaterThanOrEqual(2);
    expect(await noteExists(x.read100)).toBe(false);
    expect(await noteExists(x.unread200)).toBe(false);
    expect(await noteExists(x.unread100)).toBe(true);
    expect(await noteExists(x.read89)).toBe(true);
    for (const id of xRecent) expect(await noteExists(id)).toBe(true);
    // Per organisation, fail closed: Y's share is over 10 %, so nothing of Y's is deleted, not even the expired row.
    expect(step.refusals).toContainEqual({ scope: 'organisation', reason: 'share', candidates: 1, total: yBase + 3, period: 'read 90 d / unread 180 d' });
    for (const id of Object.values(y)) expect(await noteExists(id)).toBe(true);
    expect(stepOf(reports, 'sessions')).toMatchObject({ status: 'skipped', skipped: 'disabled' });
    expect(stepOf(reports, 'login-history')).toMatchObject({ status: 'skipped', skipped: 'disabled' });

    // The one-day override lifts the refusal for the named step only: Y's expired row goes, its recent rows stay.
    const lifted = await run(only('notifications'), { steps: new Set(['notifications']) });
    expect(stepOf(lifted, 'notifications')).toMatchObject({ status: 'ran', mode: 'purge', overridden: true });
    expect(await noteExists(y.read100)).toBe(false);
    expect(await noteExists(y.recent1)).toBe(true);
    expect(await noteExists(y.recent2)).toBe(true);
  });

  // ------------------------------------------------------------------------------------------- N4 + the per-run guard

  it('N4: the 10 % guard stops a big login-history purge (per run, nothing deleted); the override then deletes only the expired rows', async () => {
    const email = `d1-on-${randomUUID()}@example.test`;
    const [{ total }] = (await admin.query(`SELECT count(*)::int AS total FROM core.login_history`)) as Array<{ total: number }>;
    // Enough expired rows that they are well over 10 % of the table, whatever other specs left in it.
    const bulk = Math.ceil(total / 4) + 20;
    await admin.query(
      `INSERT INTO core.login_history (id, organisation_id, user_id, email, success, provider, created_at)
       SELECT gen_random_uuid(), NULL, NULL, $1, true, 'password', now() - interval '400 days' - make_interval(secs => g) FROM generate_series(1, $2::int) g`,
      [email, bulk],
    );
    const at366 = await loginRow(366, email); // expired
    const at364 = await loginRow(364, email); // kept: inside the year
    const recent = await loginRow(1, email); // kept

    const refused = stepOf(await run(only('loginHistory')), 'login-history');
    expect(refused).toMatchObject({ status: 'ran', mode: 'purge', rows: { login_history: 0 } });
    expect(refused.refusals?.[0]).toMatchObject({ scope: 'system', reason: 'share', period: '365 d' });
    expect(refused.refusals![0]!.candidates).toBeGreaterThanOrEqual(bulk + 1);
    expect(await loginCount(email)).toBe(bulk + 3);

    const lifted = stepOf(await run(only('loginHistory'), { steps: new Set(['login-history']) }), 'login-history');
    expect(lifted).toMatchObject({ status: 'ran', mode: 'purge', overridden: true });
    expect(lifted.rows.login_history).toBeGreaterThanOrEqual(bulk + 1);
    const left = (await admin.query(`SELECT id FROM core.login_history WHERE email = $1 ORDER BY id`, [email])) as Array<{ id: string }>;
    expect(left.map((r) => r.id).sort()).toEqual([at364, recent].sort());
    expect(left.some((r) => r.id === at366)).toBe(false);
  });

  it('N3: a purge-mode run keeps live and recently ended sessions (the dead-family rule itself: rab-server retention-purge-functions spec)', async () => {
    await factory.loginTokens(staffX);
    const before = (await admin.query(`SELECT id FROM core.user_session WHERE user_id = $1 ORDER BY id`, [staffX.userId])) as Array<{ id: string }>;
    expect(before.length).toBeGreaterThan(0);
    const step = stepOf(await run(only('sessions')), 'sessions');
    expect(step).toMatchObject({ status: 'ran', mode: 'purge' });
    const after = (await admin.query(`SELECT id FROM core.user_session WHERE user_id = $1 ORDER BY id`, [staffX.userId])) as Array<{ id: string }>;
    expect(after).toEqual(before);
  });

  // ------------------------------------------------------------------------------------------- protected tables

  it('a full purge-mode run (every step, override on) leaves audit_log, attendance, payroll and the no-show flags untouched', async () => {
    await admin.query(
      `INSERT INTO core.worker_event (organisation_id, workspace_id, event_key, event_type, entity_type, entity_id, status, claimed_at, processed_at)
       VALUES ($1, NULL, $2, 'no_show', 'shift_assignment', $3, 'cancelled', now() - interval '400 days', now() - interval '400 days')`,
      [managerX.organisationId, `no-show:${randomUUID()}`, randomUUID()],
    );
    await note(staffX, 400, true); // something for the notification step to delete
    const protectedTables = (
      (await admin.query(
        `SELECT n.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
          ORDER BY 1`,
      )) as Array<{ t: string }>
    )
      .map((r) => r.t)
      .filter(isNeverDeleteTable);
    expect(protectedTables).toEqual(expect.arrayContaining(['core.audit_log']));
    expect(protectedTables.some((t) => /attendance/.test(t))).toBe(true);
    expect(protectedTables.some((t) => /payroll/.test(t))).toBe(true);
    const snapshot = async () => {
      const counts: Record<string, number> = {};
      for (const t of protectedTables) {
        const [schema, table] = t.split('.');
        // sql-injection-reviewed: identifiers come from pg_class / pg_namespace and are quoted.
        counts[t] = Number((await admin.query(`SELECT count(*)::int AS n FROM "${schema}"."${table}"`))[0].n);
      }
      counts['core.worker_event[no_show]'] = Number((await admin.query(`SELECT count(*)::int AS n FROM core.worker_event WHERE event_type = 'no_show'`))[0].n);
      return counts;
    };
    const before = await snapshot();
    expect(before['core.worker_event[no_show]']).toBeGreaterThan(0);
    const reports = await run(ON, { steps: new Set(['notifications', 'sessions', 'login-history']) });
    expect(reports.filter((r) => r.status !== 'ran')).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  // ------------------------------------------------------------------------------------------- no tenant bound

  it('no tenant context bound, as the runtime login (crewflow_owner): 0 notifications visible or deletable, the purge deletes 0, the secure tables refuse a DELETE', async () => {
    const id = await note(staffX, 400, true);
    const q = dataSource.createQueryRunner();
    await q.connect();
    try {
      expect((await q.query(`SELECT current_user AS u`))[0].u).toBe('crewflow_owner');
      await q.startTransaction();
      expect(Number((await q.query(`SELECT count(*)::int AS n FROM core.notification`))[0].n)).toBe(0);
      expect(returned(await q.query(`DELETE FROM core.notification WHERE id = $1 RETURNING id`, [id])).length).toBe(0);
      expect(Number((await q.query(`SELECT core.purge_expired_notifications(interval '90 days', interval '180 days', 1000, false) AS n`))[0].n)).toBe(0);
      const [counted] = await q.query(`SELECT candidates::int AS c, total::int AS t FROM core.count_expired_notifications(interval '90 days', interval '180 days')`);
      expect([Number(counted.c), Number(counted.t)]).toEqual([0, 0]);
      await q.rollbackTransaction();
      for (const table of ['login_history', 'user_session']) {
        await q.startTransaction();
        let code: string | undefined;
        try {
          // sql-injection-reviewed: fixed table names of this spec.
          await q.query(`DELETE FROM core.${table} WHERE created_at < now() - interval '10 years'`);
        } catch (e) {
          code = codeOf(e);
        }
        await q.rollbackTransaction();
        expect([table, code]).toEqual([table, '42501']);
      }
    } finally {
      if (q.isTransactionActive) await q.rollbackTransaction();
      await q.release();
    }
    expect(await noteExists(id)).toBe(true);
  });

  // ------------------------------------------------------------------------------------------- H222

  it('H222: notification_delete_worker is exactly the approved policy; RLS and FORCE unchanged; nothing granted to PUBLIC', async () => {
    // pg_catalog-only search_path, so pg_get_expr prints every function schema-qualified (core.current_org()).
    const catalogue = admin.createQueryRunner();
    await catalogue.connect();
    await catalogue.startTransaction();
    let rows: unknown;
    try {
      await catalogue.query(`SET LOCAL search_path = pg_catalog`);
      rows = await catalogue.query(
        `SELECT p.polcmd::text AS cmd, p.polpermissive AS permissive, p.polroles::oid[] AS roles,
                pg_get_expr(p.polqual, p.polrelid) AS using, pg_get_expr(p.polwithcheck, p.polrelid) AS check
           FROM pg_policy p WHERE p.polrelid = 'core.notification'::regclass AND p.polname = 'notification_delete_worker'`,
      );
    } finally {
      await catalogue.rollbackTransaction();
      await catalogue.release();
    }
    const [p] = rows as Array<{ cmd: string; permissive: boolean; roles: number[] | string; using: string; check: string | null }>;
    expect(p).toMatchObject({
      cmd: 'd',
      permissive: true,
      using: "((organisation_id = core.current_org()) AND (current_setting('rab.actor_type'::text, true) = 'worker'::text))",
      check: null,
    });
    expect(String(p!.roles).replace(/[{}]/g, '')).toBe('0'); // PUBLIC (no role named)
    const [t] = await admin.query(`SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE oid = 'core.notification'::regclass`);
    expect(t).toEqual({ enabled: true, forced: true });
    const publicGrants = await admin.query(
      `SELECT a.privilege_type FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a WHERE c.oid = 'core.notification'::regclass AND a.grantee = 0`,
    );
    expect(publicGrants).toEqual([]);
  });

  it('H222 under SF-5 conditions (notification_tenant dropped, rolled back): a non-worker context deletes 0 of another member\'s rows; the worker marker deletes exactly that row', async () => {
    const victim = await note(staffX, 1, false); // staffX's own notification
    const [{ u: runtimeRole }] = await dataSource.query(`SELECT current_user AS u`);
    const q = admin.createQueryRunner();
    await q.connect();
    await q.startTransaction();
    try {
      // SF-5's end state for reads and deletes (#210, NotificationRecipientRls, its two SELECT policies verbatim): the
      // org-wide FOR ALL policy gone, reads recipient-only or worker-marker-only, no DELETE policy but H222's.
      await q.query(`DROP POLICY notification_tenant ON core.notification`);
      await q.query(`CREATE POLICY notification_select_recipient ON core.notification FOR SELECT USING (organisation_id = core.current_org() AND user_id = core.current_uid());`);
      await q.query(`CREATE POLICY notification_select_worker ON core.notification FOR SELECT USING (organisation_id = core.current_org() AND current_setting('rab.actor_type', true) = 'worker');`);
      // sql-injection-reviewed: the runtime role name comes from current_user and is quoted.
      await q.query(`SET LOCAL ROLE "${String(runtimeRole).replace(/"/g, '""')}"`);
      const bind = (userId: string, actorType: string) =>
        q.query(
          `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.user_id', $2, true), set_config('rab.role', '', true), set_config('rab.actor_type', $3, true)`,
          [managerX.organisationId, userId, actorType],
        );
      await bind(managerX.userId, ''); // a human request context: another member of the same organisation
      expect(returned(await q.query(`DELETE FROM core.notification WHERE id = $1 RETURNING id`, [victim])).length).toBe(0);
      await bind(staffX.userId, ''); // the recipient, as a human context: no DELETE path either
      expect(returned(await q.query(`DELETE FROM core.notification WHERE id = $1 RETURNING id`, [victim])).length).toBe(0);
      await bind('', 'worker');
      expect(returned(await q.query(`DELETE FROM core.notification WHERE id = $1 RETURNING id`, [victim])).map((r) => r.id)).toEqual([victim]);
    } finally {
      await q.rollbackTransaction();
      await q.release();
    }
    expect(await noteExists(victim)).toBe(true);
  });

  // ------------------------------------------------------------------------------------------- BUG-043 column check (#588 review, optional)

  it('BUG-043: crewflow holds no column UPDATE on core.login_history, and its UPDATE / DELETE get 42501', async () => {
    const [f] = await admin.query(
      `SELECT has_any_column_privilege('crewflow', 'core.login_history', 'UPDATE') AS col_update,
              has_any_column_privilege('crewflow_app', 'core.login_history', 'UPDATE') AS app_col_update`,
    );
    expect(f).toEqual({ col_update: false, app_col_update: false });
    for (const sql of [`UPDATE core.login_history SET success = success WHERE false`, `DELETE FROM core.login_history WHERE false`]) {
      const q = admin.createQueryRunner();
      await q.connect();
      await q.startTransaction();
      let code: string | undefined;
      try {
        await q.query(`SET LOCAL ROLE crewflow`);
        await q.query(sql);
      } catch (e) {
        code = codeOf(e);
      } finally {
        await q.rollbackTransaction();
        await q.release();
      }
      expect([sql, code]).toEqual([sql, '42501']);
    }
  });
});
