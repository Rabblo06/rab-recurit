import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { User } from '../../engine/core-modules/identity/entities';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { NotificationService } from '../../modules/notification/services/notification.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Owner pre-merge condition (1) for PR #439, proof route (SQL-REVIEW-DB-PRS.md §85.8): the inbox revision is bumped on
 * INSERT / UPDATE of core.notification and deliberately not on DELETE. Proven safe on a real migrated database:
 *   - catalogue: core.notification's only foreign keys are user_id -> core."user" and organisation_id -> core.organisation,
 *     both ON DELETE CASCADE, and core.notification_inbox_revision carries the SAME two cascades, so whatever cascade
 *     removes an inbox's notifications removes its revision row in the same statement; no database function or rule
 *     deletes or truncates core.notification (the static half, notification-delete-paths.spec.ts, covers the code);
 *   - behaviour: deleting a user the way the user-delete path does (`manager.delete(User, { id })`, UserDeletionService's
 *     hard delete, in the caller's tenant transaction) removes that user's notifications AND their revision row; no other
 *     inbox moves.
 * Allow-listed since #555: the N1/N2 retention purge, whose A2 CTE is the revision bump this rule requires.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

// Same table shapes as the static half: `core.notification`, `"core"."notification"`, `notification`; never `notification_*`.
const PG_TABLE = String.raw`("?core"?\s*\.\s*)?"?notification"?([^a-z0-9_$"]|$)`;
const PG_DELETE = String.raw`delete\s+from\s+(only\s+)?${PG_TABLE}`;
const PG_TRUNCATE = String.raw`truncate\s+(table\s+)?(only\s+)?([a-z0-9_."]+\s*,\s*)*${PG_TABLE}`;

describeIfDb('notification inbox revision: notifications are only deleted by the user-delete cascade, which removes the revision row', () => {
  jest.setTimeout(240_000);
  let app: INestApplication;
  let moduleRef: TestingModule;
  let adminDataSource: DataSource;
  let factory: TestIdentityFactory;
  let tenant: TenantContextService;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    tenant = moduleRef.get(TenantContextService);
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource,
      tenantContext: tenant,
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
  });

  afterAll(async () => {
    await app?.close();
    await adminDataSource?.destroy();
  });

  const asTenant = <T>(who: Pick<TestIdentity, 'organisationId' | 'workspaceId' | 'userId'>, fn: (m: EntityManager) => Promise<T>) =>
    tenant.runInTenantContext({ organisationId: who.organisationId, workspaceId: who.workspaceId, userId: who.userId, role: '' } as AuthContext, fn);
  const count = async (sql: string, params: unknown[]) => ((await adminDataSource.query(sql, params)) as Array<{ n: number }>)[0]!.n;
  const notificationsOf = (who: TestIdentity) => count(`SELECT count(*)::int AS n FROM core.notification WHERE user_id = $1`, [who.userId]);
  const revisionRowsOf = (who: TestIdentity) => count(`SELECT count(*)::int AS n FROM core.notification_inbox_revision WHERE user_id = $1`, [who.userId]);
  const revisionOf = async (who: TestIdentity) =>
    (((await adminDataSource.query(`SELECT revision::int AS revision FROM core.notification_inbox_revision WHERE organisation_id = $1 AND user_id = $2`, [
      who.organisationId,
      who.userId,
    ])) as Array<{ revision: number }>)[0]?.revision ?? 0);

  it('catalogue: both tables cascade from the same two parents, and the only function that deletes from core.notification is the A2 purge, which bumps the revision; no rule deletes or truncates it', async () => {
    const foreignKeys = async (table: string) =>
      (await adminDataSource.query(
        `SELECT a.attname AS column, (SELECT pn.nspname || '.' || pc.relname FROM pg_class pc JOIN pg_namespace pn ON pn.oid = pc.relnamespace WHERE pc.oid = c.confrelid) AS parent, c.confdeltype AS on_delete
           FROM pg_constraint c
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
          WHERE c.conrelid = $1::regclass AND c.contype = 'f'
          ORDER BY 1`,
        [table],
      )) as Array<{ column: string; parent: string; on_delete: string }>;
    const expected = [
      { column: 'organisation_id', parent: 'core.organisation', on_delete: 'c' },
      { column: 'user_id', parent: 'core.user', on_delete: 'c' },
    ];
    expect(await foreignKeys('core.notification')).toEqual(expected);
    expect(await foreignKeys('core.notification_inbox_revision')).toEqual(expected);

    // Every function body in the database (core, workspace schemas, anything a migration created), not only core.
    const functions = await adminDataSource.query(
      `SELECT n.nspname || '.' || p.proname AS fn
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind IN ('f', 'p')
          AND (p.prosrc ~* $1 OR p.prosrc ~* $2)
        ORDER BY 1`,
      [PG_DELETE, PG_TRUNCATE],
    );
    expect(functions).toEqual([{ fn: 'core.purge_expired_notifications' }]);
    // The one allowed deleter: an invoker (bound by FORCE RLS) whose body bumps the revision in the same statement (A2).
    const [purge] = await adminDataSource.query(
      `SELECT p.prosecdef AS definer, p.prosrc ~ 'bump AS \\(\\s*INSERT INTO core\\.notification_inbox_revision' AS bumps
         FROM pg_proc p WHERE p.oid = 'core.purge_expired_notifications(interval, interval, integer, boolean)'::regprocedure`,
    );
    expect(purge).toEqual({ definer: false, bumps: true });
    // The patterns do match a real delete (not vacuous) and do not match the sibling tables.
    const [probe] = await adminDataSource.query(
      `SELECT 'DELETE FROM core.notification WHERE id = $1' ~* $1 AS d1, 'delete from "core"."notification" n' ~* $1 AS d2,
              'TRUNCATE core.x, core.notification' ~* $2 AS t1, 'DELETE FROM core.notification_inbox_revision' ~* $1 AS sib1,
              'DELETE FROM core.notification_preference' ~* $1 AS sib2`,
      [PG_DELETE, PG_TRUNCATE],
    );
    expect(probe).toEqual({ d1: true, d2: true, t1: true, sib1: false, sib2: false });

    expect(await adminDataSource.query(`SELECT rulename FROM pg_rules WHERE definition ~* $1 OR (schemaname = 'core' AND tablename = 'notification')`, [PG_DELETE])).toEqual([]);
    // No DELETE trigger on core.notification either (none is needed while the cascade is the only path).
    expect(
      await adminDataSource.query(
        `SELECT tgname FROM pg_trigger WHERE tgrelid = 'core.notification'::regclass AND NOT tgisinternal AND (tgtype & 8) <> 0`,
      ),
    ).toEqual([]);
  });

  it('deleting a user (the user-delete path) removes their notifications and their revision row together; other inboxes do not move', async () => {
    const org = await factory.createOrganisation('s9-del-proof');
    const manager = await factory.createInternalManager(org, { permissions: 'production' });
    const gone = await factory.createStaff(org, { owner: manager, label: 's9-del-proof-gone' });
    const kept = await factory.createStaff(org, { owner: manager, label: 's9-del-proof-kept' });
    const notifications = moduleRef.get(NotificationService);
    const notify = (to: TestIdentity, title: string) => (m: EntityManager) =>
      notifications.notify(m, { organisationId: to.organisationId, userId: to.userId, type: 'offer_sent', title, message: 'm' });

    await asTenant(manager, notify(gone, 'one'));
    await asTenant(manager, notify(gone, 'two'));
    await asTenant(manager, notify(kept, 'kept'));
    expect(await notificationsOf(gone)).toBe(2);
    expect(await revisionOf(gone)).toBe(2);
    expect(await revisionOf(kept)).toBe(1);

    // UserDeletionService.tryHardDelete's own statement, in the deleting manager's tenant transaction (committed).
    await asTenant(manager, (m) => m.delete(User, { id: gone.userId }));

    expect(await count(`SELECT count(*)::int AS n FROM core."user" WHERE id = $1`, [gone.userId])).toBe(0);
    expect(await notificationsOf(gone)).toBe(0);
    // No stale revision: the row went in the same cascade (a later account can never inherit an old tag either: the
    // ETag is built from the verified identity, and the user id is gone).
    expect(await revisionRowsOf(gone)).toBe(0);
    expect(await notificationsOf(kept)).toBe(1);
    expect(await revisionOf(kept)).toBe(1);
  });
});
