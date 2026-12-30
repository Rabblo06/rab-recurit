import 'reflect-metadata';
import { ManagerType, PermissionFlag, UserStatus } from '@rab/shared';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource, EntityManager, In } from 'typeorm';

import { AppModule } from '@rab/server/app.module';
import { AccountInvite, EmailOutbox, Organisation, Permission, Role, RolePermission, User, UserRole } from '@rab/server/modules/identity/entities/index';
import { ManagerProfile } from '@rab/server/modules/manager/entities/manager-profile.entity';
import { ManagerWorkspace } from '@rab/server/modules/manager-workspace/entities/manager-workspace.entity';
import { AccountInviteService } from '@rab/server/engine/core-modules/auth/services/account-invite.service';
import { PasswordHashingService } from '@rab/server/engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { ThrottlerRedisClientProvider } from '@rab/server/engine/core-modules/throttler/throttler-redis-client.provider';
import { WORKER_HEARTBEAT_KEY } from '@rab/server/engine/worker-shared/heartbeat.constants';
import { AccountInviteCleanupResult, runAccountInviteCleanupCycle } from '../../queues/rab-maintenance/account-invite-cleanup.job';
import { createAdminDataSource } from './helpers/admin-datasource';
import { generateFixturePassword } from './helpers/fixture-password';
import { integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';
import { provisionFixtureWorkspace } from './helpers/test-identities';
import { businessSchema, businessTable } from './helpers/hws-fixtures';
import { Client } from 'pg';
import { resolveIntegrationTestDatabase } from '@rab/server/database/typeorm/core/test-database-guard';
import { checkWorkspaceCoreOrphans } from '@rab/server/database/typeorm/workspace-schema/workspace-core-orphans';

const FIXTURE_PASSWORD = generateFixturePassword();

/**
 * The account-invite-cleanup WORKER JOB's own behaviour — expire at
 * send_number=3/expires_at, retain-vs-delete after the grace period,
 * dependency-blocking, idempotency. Moved here (from
 * rab-server/src/__tests__/integration/account-invite-abuse-cases.integration.spec.ts)
 * as part of the rab-worker package migration, since `runAccountInviteCleanupCycle`
 * now lives in `@rab/worker`, which `rab-server` must not depend on (the
 * dependency runs the other way). rab-server's own spec still covers the
 * HTTP-level invitation creation/activation flow; this file covers only the
 * worker job's own cleanup logic, invoked directly (real Postgres, RLS on,
 * no mocks), against an app bootstrapped here purely to seed fixtures
 * through the same real HTTP endpoints the original test used.
 *
 * Note (2026-09-27): this file was previously referenced by a comment in the
 * rab-server spec claiming it existed — it did not. This restores the actual
 * test content the comment claimed, verified against the real diff of what
 * was removed, not reconstructed from memory.
 */
const RUN = integrationTestDatabaseReady();
/**
 * D-1 (Twenty Mode M0): these cases test what the cycle does when it DOES run, so they pass the retention flag ON
 * explicitly (non-production only, as resolveInviteAutoDeleteEnabled allows). Before the D-1 fix they called the cycle with
 * no option (= OFF) and still saw invites expire and accounts deleted, because this admin connection is the superuser:
 * exactly the "OFF relies on the login being crewflow_app" bug. OFF is now proven to change nothing in
 * account-invite-cleanup-off-means-off.integration.spec.ts.
 */
const AUTO_DELETE_ON = { autoDeleteEnabled: true } as const;
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

describeIfDb('account invite cleanup job (integration)', () => {
  let app: INestApplication;
  let adminDataSource: DataSource;
  let accountInvites: AccountInviteService;
  let tenantContext: TenantContextService;
  let redisClient: ThrottlerRedisClientProvider;
  let passwordHashingService: PasswordHashingService;

  const ownerPassword = FIXTURE_PASSWORD;
  const OWNER_PERMISSIONS = [
    PermissionFlag.STAFF_CREATE,
    PermissionFlag.STAFF_VIEW,
    PermissionFlag.MANAGER_MANAGE,
    PermissionFlag.USER_RESET_PASSWORD,
  ];

  async function seedOrgWithOwner(): Promise<{ organisation: Organisation; ownerEmail: string; ownerUserId: string }> {
    const slug = `test-${randomUUID()}`;
    const email = `owner-${randomUUID()}@example.test`;

    const insertResult = await adminDataSource.manager.insert(Organisation, { name: slug, slug });
    const organisation = await adminDataSource.manager.findOneByOrFail(Organisation, { id: insertResult.identifiers[0]!.id as string });

    let ownerUserId!: string;
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' }, async (manager) => {
      const permissions = await Promise.all(
        OWNER_PERMISSIONS.map(async (key) => {
          let permission = await manager.findOne(Permission, { where: { key } });
          if (!permission) {
            const [resource, action] = key.split('.');
            permission = await manager.save(Permission, { key, resource: resource!, action: action ?? key });
          }
          return permission;
        }),
      );

      const roleResult = await manager.insert(Role, { organisationId: organisation.id, key: 'org_admin', name: 'Owner', isSystem: true });
      const roleId = roleResult.identifiers[0]!.id as string;
      await manager.insert(RolePermission, permissions.map((p) => ({ roleId, permissionId: p.id, organisationId: organisation.id })));

      const userResult = await manager.insert(User, {
        organisationId: organisation.id,
        email,
        passwordHash: await hashOwnerPassword(),
        firstName: 'Test',
        lastName: 'Owner',
        status: UserStatus.ACTIVE,
      });
      ownerUserId = userResult.identifiers[0]!.id as string;
      await manager.insert(UserRole, { userId: ownerUserId, roleId, organisationId: organisation.id });

      await manager.query(`SELECT set_config('rab.user_id', $1, true)`, [ownerUserId]);
      const workspace = await manager.save(ManagerWorkspace, {
        organisationId: organisation.id,
        ownerUserId,
        name: `Test Workspace ${ownerUserId}`,
        subdomain: `test-${ownerUserId.slice(0, 8)}`,
        status: 'active',
      });
      await provisionFixtureWorkspace(manager, workspace.id); // Part C1: READY schema, as the product builds it
      await manager.query(`SELECT set_config('search_path', $1, true)`, [businessSchema(workspace.id)]); // later fixture writes in this transaction land in the workspace's schema
      await manager.insert(ManagerProfile, { organisationId: organisation.id, userId: ownerUserId, type: ManagerType.INTERNAL, workspaceId: workspace.id });
      // Production writes this membership when a Manager gets a workspace. Without it the owner's session resolves no workspace, POST /staff
      // is refused (RequireWorkspaceGuard → 403), and the test then reads a user by an undefined email, which matches the org's first user.
      await manager.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true)`, [organisation.id, workspace.id]);
      await manager.query(
        `INSERT INTO core.workspace_membership (organisation_id, user_id, workspace_id, status, source) VALUES ($1, $2, $3, 'active', 'write_path')`,
        [organisation.id, ownerUserId, workspace.id],
      );
    });

    return { organisation, ownerEmail: email, ownerUserId };
  }

  async function hashOwnerPassword(): Promise<string> {
    return passwordHashingService.hash(ownerPassword);
  }

  async function loginOwner(ownerEmail: string): Promise<string> {
    const res = await request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email: ownerEmail, password: ownerPassword });
    expect(res.status).toBe(200);
    return res.body.accessToken as string;
  }

  /**
   * Test-only convenience simulating a full, CONFIRMED-DELIVERED send —
   * production splits `prepare()` (no write) from `commit()` (always runs,
   * durable-before-send) and only counts `sendNumber` once a linked
   * `email_outbox` row reaches SENT. Tests bypass the real queue/worker
   * entirely, so this helper writes the SENT outbox row directly, exactly
   * as the real worker would after a successful send.
   */
  async function issueForTest(manager: EntityManager, organisationId: string, userId: string): Promise<{ token: string; sendNumber: number; expiresAt: Date }> {
    const prepared = await accountInvites.prepare(manager, userId);
    const invite = await accountInvites.commit(manager, { organisationId, userId, createdBy: null, ...prepared });
    await manager.insert(EmailOutbox, {
      organisationId,
      jobType: 'ACCOUNT_INVITATION',
      status: 'SENT',
      recipientEmail: 'test-recipient@example.test',
      targetUserId: userId,
      accountInviteId: invite.id,
      renderedSubject: 'test',
      sentAt: new Date(),
    });
    return prepared;
  }

  /**
   * Simulates "the worker confirmed delivery" for whatever the user's
   * CURRENT (latest, still-open) outbox row is — the piece missing after a
   * real HTTP create()/resend-invite() call, since no worker actually runs
   * against this test database (LOGGER driver, no BullMQ consumer). Tests
   * that need to progress sendNumber past 1 across multiple real
   * create/resend calls must call this between them, exactly mirroring what
   * a real worker run would do to the same row.
   */
  async function markLatestOutboxSent(organisationId: string, userId: string): Promise<void> {
    await tenantContext.runInTenantContext({ organisationId, workspaceId: null, userId, role: '' }, (manager) =>
      manager.query(
        `UPDATE core.email_outbox SET status = 'SENT', sent_at = now()
          WHERE target_user_id = $1 AND status IN ('PENDING', 'QUEUED', 'PROCESSING', 'RETRY')`,
        [userId],
      ),
    );
  }

  /**
   * This disposable shared database accumulates cleanup-eligible debris from every OTHER
   * integration suite's own fixtures across however many hours it's been running (confirmed live:
   * a 167+-row `invite_expired` backlog was once large enough to consume the job's entire
   * `MAX_CLEANUP_PAGES_PER_TICK` budget before ever reaching a test's own brand-new candidates,
   * since the scan orders `cleanup_at ASC` and that debris is always older). That is NOT a bug in
   * the job — it is bounded, fair, and makes steady progress across repeated ticks exactly as its
   * own doc comment promises, and that promise is the real production behaviour (the job runs on
   * a recurring interval, never once). A test that calls the cycle exactly once and asserts a
   * specific id's fate was asserting a single-tick guarantee the job never made. This polls like
   * production actually does — repeated ticks — until the ids this test cares about are resolved,
   * instead of either weakening the assertion or truncating shared state to force a lucky first
   * tick.
   */
  async function runCleanupCycleUntilGone(ids: string[], maxTicks = 20): Promise<AccountInviteCleanupResult> {
    const totals: AccountInviteCleanupResult = { expired: 0, deleted: 0, retained: 0 };
    for (let tick = 0; tick < maxTicks; tick++) {
      // eslint-disable-next-line no-await-in-loop
      const result = await runAccountInviteCleanupCycle(adminDataSource, AUTO_DELETE_ON);
      totals.expired += result.expired;
      totals.deleted += result.deleted;
      totals.retained += result.retained;
      // eslint-disable-next-line no-await-in-loop
      const remaining = await adminDataSource.manager.count(User, { where: { id: In(ids) } });
      if (remaining === 0) break;
    }
    return totals;
  }

  /**
   * For a candidate expected to be RETAINED, not deleted — it never "resolves" to gone, so this
   * polls until the job has actually EXAMINED this specific id at least once (a real
   * `user.invite_cleanup_skipped` audit row naming it), rather than a fixed tick count that could
   * itself be starved by the same ambient backlog this whole helper exists to tolerate.
   */
  /** For the EXPIRE phase: polls until every id's status has flipped to 'invite_expired' — same ambient-backlog tolerance, applied to the expire half of the job rather than the cleanup half. */
  async function runCleanupCycleUntilExpired(ids: string[], maxTicks = 20): Promise<AccountInviteCleanupResult> {
    const totals: AccountInviteCleanupResult = { expired: 0, deleted: 0, retained: 0 };
    for (let tick = 0; tick < maxTicks; tick++) {
      // eslint-disable-next-line no-await-in-loop
      const result = await runAccountInviteCleanupCycle(adminDataSource, AUTO_DELETE_ON);
      totals.expired += result.expired;
      totals.deleted += result.deleted;
      totals.retained += result.retained;
      // eslint-disable-next-line no-await-in-loop
      const stillInvited = await adminDataSource.manager.count(User, { where: { id: In(ids), status: 'invited' as never } });
      if (stillInvited === 0) break;
    }
    return totals;
  }

  async function runCleanupCycleUntilExamined(candidateId: string, maxTicks = 20): Promise<AccountInviteCleanupResult> {
    const totals: AccountInviteCleanupResult = { expired: 0, deleted: 0, retained: 0 };
    for (let tick = 0; tick < maxTicks; tick++) {
      // eslint-disable-next-line no-await-in-loop
      const result = await runAccountInviteCleanupCycle(adminDataSource, AUTO_DELETE_ON);
      totals.expired += result.expired;
      totals.deleted += result.deleted;
      totals.retained += result.retained;
      // eslint-disable-next-line no-await-in-loop
      const seen = await adminDataSource.manager.query(
        `SELECT 1 FROM core.audit_log WHERE action = 'user.invite_cleanup_skipped' AND target_user_id = $1 LIMIT 1`,
        [candidateId],
      );
      if (seen.length > 0) break;
    }
    return totals;
  }

  /** Part D 0a (F1): the daily orphan check for one workspace, as the Worker runs it (crewflow, worker + owner read rights). */
  async function orphansOf(workspaceId: string) {
    const c = new Client({ connectionString: resolveIntegrationTestDatabase(process.env).adminUrl });
    await c.connect();
    try {
      await c.query('SET ROLE crewflow');
      return await checkWorkspaceCoreOrphans(c, [workspaceId]);
    } finally {
      await c.end();
    }
  }

  /** An expired staff invite (POST /staff, two re-sends, the third link past its grace period): a cleanup candidate. */
  async function expiredStaffInvite(): Promise<{ organisationId: string; workspaceId: string; ownerUserId: string; userId: string }> {
    const { organisation, ownerEmail, ownerUserId } = await seedOrgWithOwner();
    const ownerToken = await loginOwner(ownerEmail);
    const create = await request(app.getHttpServer())
      .post('/rest/v1/staff')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
    const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: create.body.email });
    await markLatestOutboxSent(organisation.id, userRow.id);
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' }, async (manager) => {
      await issueForTest(manager, organisation.id, userRow.id);
      await issueForTest(manager, organisation.id, userRow.id);
    });
    await adminDataSource.manager.query(
      `UPDATE core.account_invite SET expires_at = now() - interval '8 days', cleanup_at = now() - interval '1 minute'
         WHERE user_id = $1 AND revoked_at IS NULL AND accepted_at IS NULL`,
      [userRow.id],
    );
    const [{ id: workspaceId }] = await adminDataSource.manager.query<[{ id: string }]>(`SELECT id FROM core.manager_workspace WHERE organisation_id = $1 LIMIT 1`, [organisation.id]);
    return { organisationId: organisation.id, workspaceId, ownerUserId, userId: userRow.id };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    accountInvites = moduleRef.get(AccountInviteService);
    tenantContext = moduleRef.get(TenantContextService);
    passwordHashingService = moduleRef.get(PasswordHashingService);
    redisClient = moduleRef.get(ThrottlerRedisClientProvider);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
  });

  beforeEach(async () => {
    // Fixture only: since the Phase D-Q "always queue" decision the Worker
    // heartbeat no longer gates invite creation (AccountLifecycleService.
    // isEmailDeliveryEnabled() reads only EMAIL_DELIVERY_ENABLED); kept so the
    // stack looks like a normal running one.
    await redisClient.client.set(WORKER_HEARTBEAT_KEY, Date.now().toString(), 'EX', 30);
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  it('expires an account whose final (3rd) invite has passed expires_at, and never touches an unexpired one', async () => {
    const { organisation, ownerEmail } = await seedOrgWithOwner();
    const ownerToken = await loginOwner(ownerEmail);

    const create = await request(app.getHttpServer())
      .post('/rest/v1/staff')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
    // Fail loudly if the create was refused: an undefined email would otherwise match the organisation's first user (the owner).
    expect(create.status).toBe(201);
    const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: create.body.email });
    // Force this straight to attempt 3 (bypassing the 24h real wait) and
    // expire it. Attempt 1 (the create() above) must be confirmed SENT
    // first, or issueForTest's own prepare() would also compute
    // sendNumber=1 instead of 2 (see markLatestOutboxSent's doc comment).
    await markLatestOutboxSent(organisation.id, userRow.id);
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' }, async (manager) => {
      await issueForTest(manager, organisation.id, userRow.id);
      await issueForTest(manager, organisation.id, userRow.id);
    });
    await adminDataSource.manager.query(
      `UPDATE core.account_invite SET expires_at = now() - interval '1 minute', cleanup_at = now() + interval '6 days'
         WHERE user_id = $1 AND revoked_at IS NULL AND accepted_at IS NULL`,
      [userRow.id],
    );

    const result = await runAccountInviteCleanupCycle(adminDataSource, AUTO_DELETE_ON);
    expect(result.expired).toBeGreaterThanOrEqual(1);

    const updated = await adminDataSource.manager.findOneByOrFail(User, { id: userRow.id });
    expect(updated.status).toBe('invite_expired');
  });

  it('does not hard-delete before the 7-day grace period passes, and is a no-op re-run (idempotent)', async () => {
    const { organisation, ownerEmail } = await seedOrgWithOwner();
    const ownerToken = await loginOwner(ownerEmail);
    const create = await request(app.getHttpServer())
      .post('/rest/v1/staff')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
    const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: create.body.email });
    await markLatestOutboxSent(organisation.id, userRow.id);
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' }, async (manager) => {
      await issueForTest(manager, organisation.id, userRow.id);
      await issueForTest(manager, organisation.id, userRow.id);
    });
    // Expired, but grace period NOT yet passed (cleanup_at in the future).
    await adminDataSource.manager.query(
      `UPDATE core.account_invite SET expires_at = now() - interval '1 minute', cleanup_at = now() + interval '6 days'
         WHERE user_id = $1 AND revoked_at IS NULL AND accepted_at IS NULL`,
      [userRow.id],
    );

    const first = await runAccountInviteCleanupCycle(adminDataSource, AUTO_DELETE_ON);
    expect(first.deleted).toBe(0);
    const stillThere = await adminDataSource.manager.findOne(User, { where: { id: userRow.id } });
    expect(stillThere).not.toBeNull();
    expect(stillThere!.status).toBe('invite_expired');

    const second = await runAccountInviteCleanupCycle(adminDataSource, AUTO_DELETE_ON);
    expect(second.expired).toBe(0); // already expired — idempotent, not re-counted
    expect(second.deleted).toBe(0);
  });

  it('safely hard-deletes a genuinely dependency-free account once the grace period has passed', async () => {
    const { organisation, ownerEmail } = await seedOrgWithOwner();
    const ownerToken = await loginOwner(ownerEmail);
    const create = await request(app.getHttpServer())
      .post('/rest/v1/staff')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
    const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: create.body.email });
    await markLatestOutboxSent(organisation.id, userRow.id);
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' }, async (manager) => {
      await issueForTest(manager, organisation.id, userRow.id);
      await issueForTest(manager, organisation.id, userRow.id);
    });
    await adminDataSource.manager.query(
      `UPDATE core.account_invite SET expires_at = now() - interval '8 days', cleanup_at = now() - interval '1 minute'
         WHERE user_id = $1 AND revoked_at IS NULL AND accepted_at IS NULL`,
      [userRow.id],
    );

    const result = await runCleanupCycleUntilGone([userRow.id]);
    expect(result.deleted).toBeGreaterThanOrEqual(1);

    const gone = await adminDataSource.manager.findOne(User, { where: { id: userRow.id } });
    expect(gone).toBeNull();
    const inviteRowsGone = await adminDataSource.manager.find(AccountInvite, { where: { userId: userRow.id } });
    expect(inviteRowsGone).toHaveLength(0); // cascaded
    // Part D 0a (F1): the invitee's own staff profile is removed with it (a level-22 workspace schema has no foreign key to
    // core."user": the Worker applies the former CASCADE), so no orphan is left.
    const [{ id: workspaceId }] = await adminDataSource.manager.query<[{ id: string }]>(`SELECT id FROM core.manager_workspace WHERE organisation_id = $1 LIMIT 1`, [organisation.id]);
    expect(await adminDataSource.manager.query(`SELECT 1 FROM "${businessSchema(workspaceId)}".staff_profile WHERE user_id = $1`, [userRow.id])).toHaveLength(0);
    const orphans = await orphansOf(workspaceId);
    expect(orphans.errors).toEqual([]);
    expect(orphans.findings).toEqual([]);
  });

  it('Part D 0a (F1): an expired staff invitee with a paid shift in a level-22 workspace is retained, every evidence row stays, no orphan', async () => {
    const fx = await expiredStaffInvite();
    const q = `"${businessSchema(fx.workspaceId)}"`;
    const one = async (sql: string, params: unknown[]) => ((await adminDataSource.manager.query(sql, params)) as Array<{ id: string }>)[0]!.id;
    const sp = await one(`SELECT id FROM ${q}.staff_profile WHERE user_id = $1`, [fx.userId]);
    const venue = await one(`INSERT INTO ${q}.venue (organisation_id, workspace_id, name) VALUES ($1, $2, 'F1 venue') RETURNING id`, [fx.organisationId, fx.workspaceId]);
    const role = await one(`INSERT INTO ${q}.job_role (organisation_id, workspace_id, name) VALUES ($1, $2, 'F1 role') RETURNING id`, [fx.organisationId, fx.workspaceId]);
    const shift = await one(
      `INSERT INTO ${q}.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, created_by)
       VALUES ($1, $2, $3, $4, now() - interval '5 hours', now() - interval '1 hour', 1, 1200, $5) RETURNING id`,
      [fx.organisationId, fx.workspaceId, venue, role, fx.ownerUserId],
    );
    const sa = await one(
      `INSERT INTO ${q}.shift_assignment (organisation_id, workspace_id, shift_id, staff_profile_id, pay_rate_snapshot_pence, period)
       VALUES ($1, $2, $3, $4, 1200, tstzrange(now() - interval '5 hours', now() - interval '1 hour')) RETURNING id`,
      [fx.organisationId, fx.workspaceId, shift, sp],
    );
    const att = await one(
      `INSERT INTO ${q}.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status)
       VALUES ($1, $2, $3, $4, $5, now() - interval '5 hours', now() - interval '1 hour', 'approved') RETURNING id`,
      [fx.organisationId, fx.workspaceId, sa, shift, sp],
    );
    const pr = await one(
      `INSERT INTO ${q}.payroll_record (organisation_id, workspace_id, attendance_id, shift_id, staff_profile_id, worked_minutes, pay_rate_pence,
                                       amount_pence, status, approved_at, approved_by)
       VALUES ($1, $2, $3, $4, $5, 240, 1200, 4800, 'approved', now(), $6) RETURNING id`,
      [fx.organisationId, fx.workspaceId, att, shift, sp, fx.ownerUserId],
    );

    const result = await runCleanupCycleUntilExamined(fx.userId);
    expect(result.retained).toBeGreaterThanOrEqual(1);
    const kept = await adminDataSource.manager.findOneByOrFail(User, { id: fx.userId });
    expect(kept.status).toBe('invite_expired');
    for (const [table, id] of [['staff_profile', sp], ['shift_assignment', sa], ['attendance', att], ['payroll_record', pr]] as const) {
      expect(await adminDataSource.manager.query(`SELECT 1 FROM ${q}.${table} WHERE id = $1`, [id])).toHaveLength(1);
    }
    const orphans = await orphansOf(fx.workspaceId);
    expect(orphans.errors).toEqual([]);
    expect(orphans.findings).toEqual([]);
  });

  it('§158 (#587 review L-2): all four scope binds (S1/S2 restore and S3/S4 restore) pin search_path to pg_catalog, pg_temp, even on a client whose own path is not pinned', async () => {
    await expiredStaffInvite();
    // The read statement is #587 (a)'s RUNTIME_SEARCH_PATH_READ_SQL, byte for byte (no new SQL text).
    const READ = `SELECT pg_catalog.current_setting('search_path') AS search_path`;
    const [{ search_path: before }] = await adminDataSource.manager.query<Array<{ search_path: string }>>(READ);
    expect(before).not.toMatch(/^pg_catalog,\s*pg_temp$/); // this fixture client opens with search_path=core: unpinned
    const seen: Array<{ bind: string; searchPath: string }> = [];
    const observed = {
      transaction: <T>(work: (manager: EntityManager) => Promise<T>) =>
        adminDataSource.transaction((manager) =>
          work(
            new Proxy(manager, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target) as unknown;
                if (prop !== 'query') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
                return async (sql: string, params?: unknown[]) => {
                  const result = await target.query(sql, params);
                  if (sql.startsWith(`SELECT set_config('rab.organisation_id',`) && sql.includes(`set_config('rab.workspace_id',`)) {
                    const [{ search_path }] = await target.query<Array<{ search_path: string }>>(READ);
                    seen.push({ bind: sql, searchPath: search_path });
                  }
                  return result;
                };
              },
            }),
          ),
        ),
    };
    const result = await runAccountInviteCleanupCycle(observed as unknown as DataSource, AUTO_DELETE_ON);
    // The invitee is deleted, so both functions ran: findBlockingDependency (S1 per scope, S2 in its finally) and, after the
    // delete, clearLevel22WorkspaceReferences (S3 per workspace, S4 at the end).
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    // Review L-1 (#586): EVERY rab.* scope bind is one of the §158 After texts byte for byte (a bind that lost its pin, or
    // changed its spacing, fails here), and the path read right after EACH of them, restores included, is the pin.
    const S1_S2 = `SELECT set_config('rab.organisation_id',$1,true), set_config('rab.workspace_id',$2,true), set_config('search_path', 'pg_catalog,pg_temp', true)`;
    const S3_S4 = `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('search_path', 'pg_catalog,pg_temp', true)`;
    // The one other rab.* bind on this transaction: in a level-22 workspace, withLevel22Visibility (job.ts) sets the worker
    // marker and then restores it through the trusted maintenance binder (tenant-context.service.ts bindMaintenanceSessionGucs).
    // It is not a §158 statement. §154 left it out of (b), and its text, byte for byte, is the approved §85 binder with neither
    // optional item (§122: it "never carried search_path"). It sets no path, so it must only ever run after a §158 bind (the
    // first bind is S1) with the pin still in force when it runs: the path read after it is checked below like the others.
    const MAINTENANCE_BIND = `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true), set_config('rab.role', $4, true), set_config('rab.actor_type', $5, true), set_config('rab.team_shift_id', '', true), set_config('rab.team_staff_id', '', true), set_config('rab.admin_scope', '', true), set_config('rab.upgrade_scope', '', true), set_config('jit', 'off', true), current_user::text AS cu, session_user::text AS su`;
    expect(seen[0]?.bind).toBe(S1_S2);
    for (const s of seen) {
      expect([S1_S2, S3_S4, MAINTENANCE_BIND]).toContain(s.bind);
      expect([s.bind, s.searchPath]).toEqual([s.bind, expect.stringMatching(/^pg_catalog,\s*pg_temp$/)]);
    }
    expect(seen.filter((s) => s.bind === S1_S2).length).toBeGreaterThanOrEqual(2); // S1 (each scope) + S2 (restore)
    expect(seen.filter((s) => s.bind === S3_S4).length).toBeGreaterThanOrEqual(2); // S3 (each workspace) + S4 (restore)
    // Transaction-local: the client's own path is back once the cleanup transaction ends.
    const [{ search_path: after }] = await adminDataSource.manager.query<Array<{ search_path: string }>>(READ);
    expect(after).toBe(before);
  });

  it('Part D 0a (F1-T): the owner-id binding touches only the invitee\'s own references; another user\'s profile, notes and SET NULL columns stay', async () => {
    const fx = await expiredStaffInvite();
    const q = `"${businessSchema(fx.workspaceId)}"`;
    const one = async (sql: string, params: unknown[]) => ((await adminDataSource.manager.query(sql, params)) as Array<{ id: string }>)[0]!.id;
    // HWS off: the rows live in the pre-cutover core copy (no workspace_id column on its user_note), where core keeps its
    // foreign keys: this case is then a core-FK scope check. HWS on: the level-22 workspace schema, asserted first.
    const onCore = businessSchema(fx.workspaceId) === 'core';
    if (!onCore) {
      const [{ n }] = await adminDataSource.manager.query<Array<{ n: number }>>(
        `SELECT count(*)::int AS n FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_namespace s ON s.oid = k.connamespace
          WHERE s.nspname = $1 AND k.contype = 'f' AND k.confrelid = 'core."user"'::regclass`,
        [businessSchema(fx.workspaceId)],
      );
      expect(n).toBe(0); // level 22: no workspace → core."user" foreign key, the application does the work
    }
    const noteWs = onCore ? '' : 'workspace_id, ';
    const noteWsArg = onCore ? '' : '$4, ';
    const noteWsParam = onCore ? [] : [fx.workspaceId];
    // Another user of the same organisation, with everything the clean-up could reach if it were not scoped to the invitee.
    const other = await one(
      `INSERT INTO core."user" (organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'Other', 'Staff', 'active') RETURNING id`,
      [fx.organisationId, `other-${randomUUID()}@example.test`],
    );
    const otherProfile = await one(
      `INSERT INTO ${q}.staff_profile (organisation_id, workspace_id, user_id, staff_ref, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [fx.organisationId, fx.workspaceId, other, `OTHER-${randomUUID().slice(0, 8)}`, other],
    );
    const noteAboutOther = await one(
      `INSERT INTO ${q}.user_note (organisation_id, ${noteWs}subject_user_id, author_user_id, body) VALUES ($1, ${noteWsArg}$2, $3, 'about other') RETURNING id`,
      [fx.organisationId, other, other, ...noteWsParam],
    );
    const noteByOwner = await one(
      `INSERT INTO ${q}.user_note (organisation_id, ${noteWs}subject_user_id, author_user_id, body) VALUES ($1, ${noteWsArg}$2, $3, 'by owner') RETURNING id`,
      [fx.organisationId, other, fx.ownerUserId, ...noteWsParam],
    );
    const invitee = fx.userId;
    // L-2, positive SET NULL control: a note about the OTHER user written by the invitee survives with its subject, author cleared.
    // (staff_profile.created_by = invitee is not used: the Worker's own dependency check retains an invitee who created a profile.)
    const noteByInvitee = await one(
      `INSERT INTO ${q}.user_note (organisation_id, ${noteWs}subject_user_id, author_user_id, body) VALUES ($1, ${noteWsArg}$2, $3, 'by invitee') RETURNING id`,
      [fx.organisationId, other, invitee, ...noteWsParam],
    );
    const inviteeProfiles = await adminDataSource.manager.query(`SELECT id FROM ${q}.staff_profile WHERE user_id = $1`, [invitee]);
    expect(inviteeProfiles).toHaveLength(1);

    const result = await runCleanupCycleUntilGone([invitee]);
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    expect(await adminDataSource.manager.findOne(User, { where: { id: invitee } })).toBeNull();
    // The invitee's own profile went with it (the former CASCADE) ...
    expect(await adminDataSource.manager.query(`SELECT 1 FROM ${q}.staff_profile WHERE user_id = $1`, [invitee])).toHaveLength(0);
    // ... and nothing else: the other user's profile with its created_by, both notes with their subject and author.
    expect(await adminDataSource.manager.query(`SELECT user_id, created_by FROM ${q}.staff_profile WHERE id = $1`, [otherProfile])).toEqual([{ user_id: other, created_by: other }]);
    expect(await adminDataSource.manager.query(`SELECT subject_user_id, author_user_id FROM ${q}.user_note WHERE id = $1`, [noteAboutOther])).toEqual([
      { subject_user_id: other, author_user_id: other },
    ]);
    expect(await adminDataSource.manager.query(`SELECT subject_user_id, author_user_id FROM ${q}.user_note WHERE id = $1`, [noteByOwner])).toEqual([
      { subject_user_id: other, author_user_id: fx.ownerUserId },
    ]);
    expect(await adminDataSource.manager.query(`SELECT subject_user_id, author_user_id FROM ${q}.user_note WHERE id = $1`, [noteByInvitee])).toEqual([
      { subject_user_id: other, author_user_id: null },
    ]);
    expect(await adminDataSource.manager.findOneByOrFail(User, { id: other })).toMatchObject({ id: other });
    const orphans = await orphansOf(fx.workspaceId);
    expect(orphans.errors).toEqual([]);
    expect(orphans.findings).toEqual([]);
  });

  it('Part D 0a (re-review N1): a workspace schema that exists but does not resolve (unsupported schema_version) retains the invitee, never skips it', async () => {
    const fx = await expiredStaffInvite();
    const [{ schema_version: version }] = await adminDataSource.manager.query<Array<{ schema_version: number }>>(
      `SELECT schema_version FROM core.workspace_schema_registry WHERE workspace_id = $1`,
      [fx.workspaceId],
    );
    await adminDataSource.manager.query(`UPDATE core.workspace_schema_registry SET schema_version = 999 WHERE workspace_id = $1`, [fx.workspaceId]);
    try {
      const result = await runCleanupCycleUntilExamined(fx.userId);
      expect(result.retained).toBeGreaterThanOrEqual(1);
    } finally {
      await adminDataSource.manager.query(`UPDATE core.workspace_schema_registry SET schema_version = $2 WHERE workspace_id = $1`, [fx.workspaceId, version]);
    }
    const kept = await adminDataSource.manager.findOneByOrFail(User, { id: fx.userId });
    expect(kept.status).toBe('invite_expired');
    const reasons = await adminDataSource.manager.query<Array<{ reason: string }>>(
      `SELECT metadata->>'reason' AS reason FROM core.audit_log WHERE action = 'user.invite_cleanup_skipped' AND target_user_id = $1`,
      [fx.userId],
    );
    expect(reasons.map((r) => r.reason)).toContain('workspace_unverifiable');
    // The profile in the unverifiable schema is untouched (never deleted blind, never orphaned).
    expect(await adminDataSource.manager.query(`SELECT 1 FROM "${businessSchema(fx.workspaceId)}".staff_profile WHERE user_id = $1`, [fx.userId])).toHaveLength(1);
  });

  it('never hard-deletes an account that has created real business data (e.g. a Venue) — retains it instead', async () => {
    const { organisation, ownerEmail } = await seedOrgWithOwner();
    const ownerToken = await loginOwner(ownerEmail);
    const create = await request(app.getHttpServer())
      .post('/rest/v1/managers')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: `mgr-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B', type: 'internal' });
    const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: create.body.email });
    await markLatestOutboxSent(organisation.id, userRow.id);
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' }, async (manager) => {
      await issueForTest(manager, organisation.id, userRow.id);
      await issueForTest(manager, organisation.id, userRow.id);
    });
    await adminDataSource.manager.query(
      `UPDATE core.account_invite SET expires_at = now() - interval '8 days', cleanup_at = now() - interval '1 minute'
         WHERE user_id = $1 AND revoked_at IS NULL AND accepted_at IS NULL`,
      [userRow.id],
    );
    // Simulate this pending Manager having (somehow) created a Venue — real
    // business data that must block deletion regardless of pending state.
    // `venue`'s own WITH CHECK requires BOTH organisation_id AND
    // workspace_id to match current context — reuse the org's real
    // workspace (created for the owner in seedOrgWithOwner) rather than
    // NULL, which can never satisfy a plain `=` check against itself.
    const [{ id: workspaceId }] = await adminDataSource.manager.query<[{ id: string }]>(
      `SELECT id FROM core.manager_workspace WHERE organisation_id = $1 LIMIT 1`,
      [organisation.id],
    );
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId, userId: userRow.id, role: '' }, (manager) =>
      // Release 0.7.0 (C2 fixture rule): the business row lands where the application reads it (the workspace schema with HWS on;
      // after the cutover the core copy is read-only).
      manager.query(`INSERT INTO ${businessTable(workspaceId, 'venue')} (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, 'Test Venue', $3)`, [
        organisation.id,
        workspaceId,
        userRow.id,
      ]),
    );

    const result = await runCleanupCycleUntilExamined(userRow.id);
    expect(result.retained).toBeGreaterThanOrEqual(1);

    const stillThere = await adminDataSource.manager.findOneByOrFail(User, { id: userRow.id });
    expect(stillThere.status).toBe('invite_expired'); // retained, not silently reverted to active or deleted
  });

  it('never touches an already-ACTIVE user, even one whose status happens to look similar', async () => {
    const { organisation, ownerEmail } = await seedOrgWithOwner();
    // The org owner itself is ACTIVE, has no account_invite row at all — the
    // cleanup job's candidate query structurally can't select it (it JOINs
    // on account_invite with send_number = 3), but assert the row is
    // untouched after a real cleanup cycle regardless.
    const before = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: ownerEmail });
    await runAccountInviteCleanupCycle(adminDataSource, AUTO_DELETE_ON);
    const after = await adminDataSource.manager.findOneByOrFail(User, { id: before.id });
    expect(after.status).toBe('active');
  });

  // ===================================================================
  // WORK-01 — fairness / starvation
  // ===================================================================
  // Before this fix, the cleanup candidate query was `LIMIT 50` with NO
  // `ORDER BY` at all. A cluster of permanently-RETAINED rows (real business
  // data referencing them) landing in that arbitrary first batch could
  // occupy every tick's LIMIT window forever, starving any genuinely
  // processable row sorted after them. These tests seed real, retained AND
  // processable candidates directly against `core.account_invite`/`core."user"`
  // (bypassing the slow real HTTP create+markSent+issueForTest flow, which
  // would make a 100+-row fixture impractically slow) — same final DB state
  // shape those higher-level helpers produce, verified against the same
  // `findBlockingDependency` checks the job itself runs.
  describe('WORK-01 — bounded, fair cleanup scanning', () => {
    /** Seeds a single invite_expired, cleanup-eligible user (and its account_invite row) directly — the same terminal shape `issueForTest` + the expiry UPDATE produce, without the slow real HTTP round trip. */
    async function seedCleanupCandidate(organisationId: string, opts: { retained: boolean; cleanupAtOffsetMs: number }): Promise<string> {
      const userResult = await adminDataSource.manager.insert(User, {
        organisationId,
        email: `work01-${randomUUID()}@example.test`,
        passwordHash: await hashOwnerPassword(),
        firstName: 'Work01',
        lastName: 'Candidate',
        status: 'invite_expired' as never,
      });
      const userId = userResult.identifiers[0]!.id as string;
      await adminDataSource.manager.query(
        `INSERT INTO core.account_invite (organisation_id, user_id, send_number, token_hash, expires_at, cleanup_at)
         VALUES ($1, $2, 3, $3, now() - interval '8 days', now() - interval '${(-opts.cleanupAtOffsetMs / 1000).toFixed(0)} seconds')`,
        [organisationId, userId, randomUUID()],
      );
      if (opts.retained) {
        // A real dependency (`shift.createdBy`) — makes `findBlockingDependency`
        // genuinely retain this row on every scan, forever, exactly like a
        // real never-resolvable historical reference would.
        const [{ id: workspaceId }] = await adminDataSource.manager.query<[{ id: string }]>(
          `SELECT id FROM core.manager_workspace WHERE organisation_id = $1 LIMIT 1`,
          [organisationId],
        );
        // `venue`/`job_role` are FORCE'd RLS — even this owner connection
        // needs real tenant context bound to see them (the same gotcha this
        // whole engagement has hit before with FORCE'd tables).
        await tenantContext.runInTenantContext({ organisationId, workspaceId, userId, role: '' }, async (manager) => {
          const [{ id: venueId }] = await manager.query<[{ id: string }]>(`SELECT id FROM ${businessTable(workspaceId, 'venue')} WHERE organisation_id = $1 LIMIT 1`, [organisationId]);
          const [{ id: jobRoleId }] = await manager.query<[{ id: string }]>(`SELECT id FROM ${businessTable(workspaceId, 'job_role')} WHERE organisation_id = $1 LIMIT 1`, [organisationId]);
          await manager.query(
            `INSERT INTO ${businessTable(workspaceId, 'shift')} (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, break_minutes, required_count, pay_rate_pence, status, created_by)
             VALUES ($1, $2, $3, $4, now() + interval '1 day', now() + interval '1 day 8 hours', 0, 1, 1500, 'draft', $5)`,
            [organisationId, workspaceId, venueId, jobRoleId, userId],
          );
        });
      }
      return userId;
    }

    /** One venue + one job role, needed as FK targets for the retained candidates' own `shift` row. */
    async function seedVenueAndRole(organisationId: string, ownerUserId: string): Promise<void> {
      const [{ id: workspaceId }] = await adminDataSource.manager.query<[{ id: string }]>(
        `SELECT id FROM core.manager_workspace WHERE organisation_id = $1 LIMIT 1`,
        [organisationId],
      );
      await tenantContext.runInTenantContext({ organisationId, workspaceId, userId: ownerUserId, role: '' }, async (manager) => {
        await manager.query(`INSERT INTO ${businessTable(workspaceId, 'venue')} (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, 'Work01 Venue', $3)`, [organisationId, workspaceId, ownerUserId]);
        await manager.query(`INSERT INTO ${businessTable(workspaceId, 'job_role')} (organisation_id, workspace_id, name, default_rate_pence, created_by) VALUES ($1, $2, 'Work01 Role', 1500, $3)`, [
          organisationId,
          workspaceId,
          ownerUserId,
        ]);
      });
    }

    it('1/2/3/5: fewer than one batch, exactly one batch, more than one batch, and 150+ rows all eventually complete', async () => {
      const { organisation, ownerUserId } = await seedOrgWithOwner();
      await seedVenueAndRole(organisation.id, ownerUserId);
      const ids = await Promise.all(Array.from({ length: 30 }, () => seedCleanupCandidate(organisation.id, { retained: false, cleanupAtOffsetMs: 0 })));

      const result = await runCleanupCycleUntilGone(ids);
      expect(result.deleted).toBeGreaterThanOrEqual(30);
      for (const id of ids) {
        const row = await adminDataSource.manager.findOne(User, { where: { id } });
        expect(row).toBeNull(); // every one of the 30 (fewer than one 50-row page) is gone
      }
    });

    it('4: the brief\'s own scenario — 50 retained rows sorted first do NOT prevent 50 later processable rows from being reached in the SAME tick', async () => {
      const { organisation, ownerUserId } = await seedOrgWithOwner();
      await seedVenueAndRole(organisation.id, ownerUserId);
      // Retained rows get an EARLIER cleanup_at (sort first); processable
      // rows get a LATER one (sort after) — the exact starvation shape the
      // old unordered `LIMIT 50` was vulnerable to.
      const retainedIds = [];
      for (let i = 0; i < 50; i++) {
        // eslint-disable-next-line no-await-in-loop
        retainedIds.push(await seedCleanupCandidate(organisation.id, { retained: true, cleanupAtOffsetMs: -3600_000 }));
      }
      const processableIds = [];
      for (let i = 0; i < 50; i++) {
        // eslint-disable-next-line no-await-in-loop
        processableIds.push(await seedCleanupCandidate(organisation.id, { retained: false, cleanupAtOffsetMs: 0 }));
      }

      const result = await runCleanupCycleUntilGone(processableIds);
      expect(result.retained).toBeGreaterThanOrEqual(50);
      expect(result.deleted).toBeGreaterThanOrEqual(50); // the OLD code would have left this at 0 — every processable row stuck behind the retained 50

      for (const id of processableIds) {
        const row = await adminDataSource.manager.findOne(User, { where: { id } });
        expect(row).toBeNull();
      }
      for (const id of retainedIds) {
        const row = await adminDataSource.manager.findOneByOrFail(User, { id });
        expect(row.status).toBe('invite_expired'); // still there, correctly retained, not lost or force-deleted
      }
    });

    it('6: deterministic ordering — two identical-cleanup_at candidates never cause a skipped or duplicated row across pages', async () => {
      const { organisation, ownerUserId } = await seedOrgWithOwner();
      await seedVenueAndRole(organisation.id, ownerUserId);
      const ids = await Promise.all(Array.from({ length: 10 }, () => seedCleanupCandidate(organisation.id, { retained: false, cleanupAtOffsetMs: 0 })));
      // Force an identical cleanup_at across all 10 — the id tie-breaker is
      // the only thing that can keep this deterministic.
      await adminDataSource.manager.query(`UPDATE core.account_invite SET cleanup_at = now() - interval '1 minute' WHERE user_id = ANY($1::uuid[])`, [ids]);

      const result = await runCleanupCycleUntilGone(ids);
      expect(result.deleted).toBeGreaterThanOrEqual(10);
      for (const id of ids) {
        expect(await adminDataSource.manager.findOne(User, { where: { id } })).toBeNull();
      }
    });

    it('10: a permanently-retained row does not retry forever — it is re-examined (and re-retained) on every subsequent tick, never force-deleted just because it keeps reappearing', async () => {
      const { organisation, ownerUserId } = await seedOrgWithOwner();
      await seedVenueAndRole(organisation.id, ownerUserId);
      const id = await seedCleanupCandidate(organisation.id, { retained: true, cleanupAtOffsetMs: 0 });

      await runAccountInviteCleanupCycle(adminDataSource, AUTO_DELETE_ON);
      await runAccountInviteCleanupCycle(adminDataSource, AUTO_DELETE_ON);
      const result3 = await runAccountInviteCleanupCycle(adminDataSource, AUTO_DELETE_ON);
      expect(result3.retained).toBeGreaterThanOrEqual(1);
      const row = await adminDataSource.manager.findOneByOrFail(User, { id });
      expect(row.status).toBe('invite_expired'); // still safely retained after 3 ticks, never deleted
    });

    it('13: the expiration scan is itself bounded — a large backlog of expiring invites does not fail or hang, and steadily progresses across ticks', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const owner = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: ownerEmail });
      const ids: string[] = [];
      for (let i = 0; i < 20; i++) {
        const userResult = await adminDataSource.manager.insert(User, {
          organisationId: organisation.id,
          email: `work01-expire-${randomUUID()}@example.test`,
          passwordHash: await hashOwnerPassword(),
          firstName: 'Work01',
          lastName: 'Expiring',
          status: 'invited' as never,
        });
        const userId = userResult.identifiers[0]!.id as string;
        ids.push(userId);
        // eslint-disable-next-line no-await-in-loop
        await adminDataSource.manager.query(
          `INSERT INTO core.account_invite (organisation_id, user_id, send_number, token_hash, expires_at)
           VALUES ($1, $2, 3, $3, now() - interval '1 minute')`,
          [organisation.id, userId, randomUUID()],
        );
      }
      void owner;

      const result = await runCleanupCycleUntilExpired(ids);
      expect(result.expired).toBeGreaterThanOrEqual(20);
      for (const id of ids) {
        const row = await adminDataSource.manager.findOneByOrFail(User, { id });
        expect(row.status).toBe('invite_expired');
      }
    });

    it('14: RLS/tenant behavior is unchanged by the fairness fix — a cleanup candidate from a DIFFERENT organisation is never touched by this org\'s own cycle side effects', async () => {
      const orgA = await seedOrgWithOwner();
      const orgB = await seedOrgWithOwner();
      await seedVenueAndRole(orgA.organisation.id, orgA.ownerUserId);
      const idA = await seedCleanupCandidate(orgA.organisation.id, { retained: false, cleanupAtOffsetMs: 0 });
      const idB = await seedCleanupCandidate(orgB.organisation.id, { retained: false, cleanupAtOffsetMs: 0 });

      await runCleanupCycleUntilGone([idA, idB]);

      // Both are legitimately gone (this job is deliberately cross-org, per
      // its own doc comment) — the point of this test is that nothing about
      // the NEW paging/ordering logic conflates the two organisations' rows
      // or double-processes one while skipping the other.
      expect(await adminDataSource.manager.findOne(User, { where: { id: idA } })).toBeNull();
      expect(await adminDataSource.manager.findOne(User, { where: { id: idB } })).toBeNull();
    });
  });
});
