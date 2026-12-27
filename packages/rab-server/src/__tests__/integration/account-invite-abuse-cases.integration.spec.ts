import { insertMembership, provisionFixtureWorkspace } from './helpers/test-identities';
import 'reflect-metadata';
import { EmailOutboxJobType, ManagerType, PermissionFlag, UserStatus, UserStatusType } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../app.module';
import { AccountInvite, EmailOutbox, Organisation, Permission, Role, RolePermission, User, UserRole } from '../../modules/identity/entities';
import { ManagerProfile } from '../../modules/manager/entities/manager-profile.entity';
import { ManagerWorkspace } from '../../modules/manager-workspace/entities/manager-workspace.entity';
import { AccountInviteService } from '../../engine/core-modules/auth/services/account-invite.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { ThrottlerRedisClientProvider } from '../../engine/core-modules/throttler/throttler-redis-client.provider';
import { WORKER_HEARTBEAT_KEY } from '../../engine/worker-shared/heartbeat.constants';
import { createAdminDataSource } from './helpers/admin-datasource';
import { generateFixturePassword } from './helpers/fixture-password';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { businessSchema } from './helpers/hws-fixtures';

const FIXTURE_PASSWORD = generateFixturePassword();

/**
 * The invitation-based account-activation flow (RAB — EMAIL INVITATION +
 * ACCOUNT ACTIVATION + SAFE CLEANUP). Real Postgres, RLS on, no mocks —
 * invitation emails just log (EMAIL_DRIVER defaults to LOGGER in this
 * environment), matching every other email-touching suite in this codebase.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('account invitation abuse cases (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let accountInvites: AccountInviteService;
  let tenantContext: TenantContextService;
  let redisClient: ThrottlerRedisClientProvider;
  let environmentService: EnvironmentService;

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
      await insertMembership(manager, organisation.id, ownerUserId, workspace.id);
      await manager.insert(ManagerProfile, { organisationId: organisation.id, userId: ownerUserId, type: ManagerType.INTERNAL, workspaceId: workspace.id });
    });

    return { organisation, ownerEmail: email, ownerUserId };
  }

  let passwordHashingService: PasswordHashingService;
  async function hashOwnerPassword(): Promise<string> {
    return passwordHashingService.hash(ownerPassword);
  }

  async function loginOwner(ownerEmail: string): Promise<string> {
    const res = await request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email: ownerEmail, password: ownerPassword });
    expect(res.status).toBe(200);
    return res.body.accessToken as string;
  }

  function hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * Test-only convenience simulating a full, CONFIRMED-DELIVERED send —
   * production splits `prepare()` (no write) from `commit()` (always runs,
   * durable-before-send — see A8) and only counts `sendNumber` once a
   * linked `email_outbox` row reaches SENT (see AccountInviteService.
   * prepare's own doc comment — that's what makes a worker-side
   * infrastructure failure never burn an attempt). Tests bypass the real
   * queue/worker entirely, so this helper writes the SENT outbox row
   * directly, exactly as the real worker would after a successful send —
   * without it, `prepare()`'s sendNumber would never advance past 1 no
   * matter how many times this is called.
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

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();

    dataSource = moduleRef.get(DataSource);
    accountInvites = moduleRef.get(AccountInviteService);
    tenantContext = moduleRef.get(TenantContextService);
    passwordHashingService = moduleRef.get(PasswordHashingService);
    redisClient = moduleRef.get(ThrottlerRedisClientProvider);
    environmentService = moduleRef.get(EnvironmentService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
  });

  beforeEach(async () => {
    // Since the Phase D-Q "always queue" decision the heartbeat no longer
    // gates invite creation; it is still published before each test so the
    // fixtures look like a normal running stack. Tests exercising a missing
    // or stale heartbeat clear/overwrite this key themselves.
    await redisClient.client.set(WORKER_HEARTBEAT_KEY, Date.now().toString(), 'EX', 30);
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  describe('creation', () => {
    it('creates a Staff/Manager account PENDING (invited), with no password, and a QUEUED invitation (durable before delivery is even known — A8)', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);

      const res = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
      expect(res.status).toBe(201);
      expect(res.body.accountStatus).toBe('invited');
      expect(res.body.invitationStatus).toBe('queued');
      expect(res.body.temporaryPassword).toBeUndefined();
      expect(res.body.invite.sendNumber).toBe(1);
      expect(res.body.invite.queued).toBe(true);
      expect(res.body.pendingInvite.sendNumber).toBe(1);
      expect(res.body.pendingInvite.maxSendAttempts).toBe(3);

      // The outbox row exists durably, linked to the real committed invite —
      // this is the whole point of A8 (token durable before the worker is
      // ever allowed to touch it).
      // `email_outbox` is FORCE-RLS'd (unlike `account_invite`) — the owner
      // connection needs real tenant context bound, same as every other
      // FORCE'd-table read in this suite.
      const outboxRows = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' },
        (manager) =>
          manager.query<Array<{ status: string; job_type: string }>>(
            `SELECT status, job_type FROM core.email_outbox WHERE organisation_id = $1 AND recipient_email = $2`,
            [organisation.id, res.body.email],
          ),
      );
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]!.job_type).toBe('ACCOUNT_INVITATION');
      expect(['PENDING', 'QUEUED', 'PROCESSING', 'SENT']).toContain(outboxRows[0]!.status);

      const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: res.body.email });
      expect(userRow.status).toBe('invited');
      // password_hash has `select: false` — a plain find() never returns it
      // (property absent, not null) regardless of the column's own value;
      // a raw query is the only way to actually see it.
      const [{ password_hash: passwordHash }] = await adminDataSource.manager.query<[{ password_hash: string | null }]>(
        `SELECT password_hash FROM core."user" WHERE id = $1`,
        [userRow.id],
      );
      expect(passwordHash).toBeNull();
    });

    it('GET /staff/:id and GET /managers/:id also report the real pendingInvite (not just the create() response and list())', async () => {
      const { ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);

      const staffCreate = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
      const staffGet = await request(app.getHttpServer()).get(`/rest/v1/staff/${staffCreate.body.id}`).set('Authorization', `Bearer ${ownerToken}`);
      expect(staffGet.status).toBe(200);
      expect(staffGet.body.pendingInvite?.sendNumber).toBe(1);
      expect(staffGet.body.pendingInvite?.maxSendAttempts).toBe(3);

      const mgrCreate = await request(app.getHttpServer())
        .post('/rest/v1/managers')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `mgr-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B', type: 'internal' });
      const mgrGet = await request(app.getHttpServer()).get(`/rest/v1/managers/${mgrCreate.body.id}`).set('Authorization', `Bearer ${ownerToken}`);
      expect(mgrGet.status).toBe(200);
      expect(mgrGet.body.pendingInvite?.sendNumber).toBe(1);
      expect(mgrGet.body.pendingInvite?.maxSendAttempts).toBe(3);
    });

    it('never stores the raw activation token — only its SHA-256 hash', async () => {
      const { ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const email = `staff-${randomUUID()}@example.test`;
      await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email, firstName: 'A', lastName: 'B' })
        .expect(201);

      const userRow = await adminDataSource.manager.findOneByOrFail(User, { email });
      const invite = await adminDataSource.manager.findOneByOrFail(AccountInvite, { userId: userRow.id });
      expect(invite.tokenHash).toHaveLength(64); // hex sha256
      expect(invite.tokenHash).not.toContain(' ');
    });

    // Phase D-Q owner decision (2026-11-02, "always queue"): these two cases USED to assert that a missing or stale
    // Worker heartbeat skipped the invite (no AccountInvite/EmailOutbox row, emailQueued:false). The heartbeat no longer
    // decides anything: the invite is queued durably and is delivered when the Worker returns. They now assert the
    // opposite, and fail on the old code.
    it('when the worker heartbeat is MISSING (Worker down / Redis wiped), creation still queues the invite durably — AccountInvite + EmailOutbox rows, emailQueued:true', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      // Simulate the worker being down — no heartbeat at all.
      await redisClient.client.del(WORKER_HEARTBEAT_KEY);

      const email = `staff-${randomUUID()}@example.test`;
      const res = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email, firstName: 'A', lastName: 'B' });
      expect(res.status).toBe(201);
      expect(res.body.emailQueued).toBe(true);
      expect(res.body.invite).toMatchObject({ sendNumber: 1, queued: true });
      expect(res.body.pendingInvite?.sendNumber).toBe(1);
      expect(res.body.invitationStatus).toBe('queued');
      expect(res.body.accountStatus).toBe('invited');

      const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email });
      const inviteRows = await adminDataSource.manager.find(AccountInvite, { where: { userId: userRow.id } });
      expect(inviteRows).toHaveLength(1);
      const outboxRows = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' },
        (manager) =>
          manager.query<Array<{ job_type: string; account_invite_id: string; status: string }>>(
            `SELECT job_type, account_invite_id, status FROM core.email_outbox WHERE organisation_id = $1 AND recipient_email = $2`,
            [organisation.id, email],
          ),
      );
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]).toMatchObject({ job_type: 'ACCOUNT_INVITATION', account_invite_id: inviteRows[0]!.id });
      // Never marked delivered just because it was queued: it waits for a Worker.
      expect(['PENDING', 'QUEUED']).toContain(outboxRows[0]!.status);

      // The audit records what actually happened.
      const auditRows = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' },
        (manager) => manager.query(`SELECT metadata FROM core.audit_log WHERE organisation_id = $1 AND target_user_id = $2 AND action = 'user.created'`, [organisation.id, userRow.id]),
      );
      expect(auditRows[0].metadata.emailQueued).toBe(true);
    });

    it('when the heartbeat is merely old (past TTL), creation still queues the invite (staff AND managers)', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      // A heartbeat value past WORKER_HEARTBEAT_TTL_SECONDS (30s) — a worker that died without deregistering.
      await redisClient.client.set(WORKER_HEARTBEAT_KEY, (Date.now() - 60_000).toString(), 'EX', 30);

      const staffEmail = `staff-${randomUUID()}@example.test`;
      const staff = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: staffEmail, firstName: 'A', lastName: 'B' });
      expect(staff.status).toBe(201);
      expect(staff.body.emailQueued).toBe(true);

      const mgrEmail = `mgr-${randomUUID()}@example.test`;
      const mgr = await request(app.getHttpServer())
        .post('/rest/v1/managers')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: mgrEmail, firstName: 'A', lastName: 'B', type: 'internal' });
      expect(mgr.status).toBe(201);
      expect(mgr.body.emailQueued).toBe(true);
      expect(mgr.body.invite).toMatchObject({ sendNumber: 1, queued: true });

      for (const address of [staffEmail, mgrEmail]) {
        const user = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: address });
        expect(await adminDataSource.manager.count(AccountInvite, { where: { userId: user.id } })).toBe(1);
      }
    });

    it('EMAIL_DELIVERY_ENABLED=false still skips the invite (operator configuration, unchanged) — no AccountInvite/EmailOutbox row, emailQueued:false, even with a fresh heartbeat', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const realGet = environmentService.get.bind(environmentService) as (key: string) => unknown;
      const spy = jest
        .spyOn(environmentService, 'get')
        .mockImplementation(((key: string) => (key === 'EMAIL_DELIVERY_ENABLED' ? false : realGet(key))) as unknown as typeof environmentService.get);
      try {
        const email = `staff-${randomUUID()}@example.test`;
        const res = await request(app.getHttpServer())
          .post('/rest/v1/staff')
          .set('Authorization', `Bearer ${ownerToken}`)
          .send({ email, firstName: 'A', lastName: 'B' });
        expect(res.status).toBe(201);
        expect(res.body.emailQueued).toBe(false);
        expect(res.body.invite).toBeNull();
        expect(res.body.pendingInvite).toBeNull();
        expect(res.body.invitationStatus).toBeNull();
        expect(res.body.accountStatus).toBe('invited');

        const mgrEmail = `mgr-${randomUUID()}@example.test`;
        const mgr = await request(app.getHttpServer())
          .post('/rest/v1/managers')
          .set('Authorization', `Bearer ${ownerToken}`)
          .send({ email: mgrEmail, firstName: 'A', lastName: 'B', type: 'internal' });
        expect(mgr.status).toBe(201);
        expect(mgr.body.emailQueued).toBe(false);
        expect(mgr.body.invite).toBeNull();

        for (const address of [email, mgrEmail]) {
          const user = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: address });
          expect(await adminDataSource.manager.count(AccountInvite, { where: { userId: user.id } })).toBe(0);
          const outbox = await tenantContext.runInTenantContext(
            { organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' },
            (manager) => manager.query(`SELECT id FROM core.email_outbox WHERE organisation_id = $1 AND recipient_email = $2`, [organisation.id, address]),
          );
          expect(outbox).toHaveLength(0);
          const audit = await tenantContext.runInTenantContext(
            { organisationId: organisation.id, workspaceId: null, userId: user.id, role: '' },
            (manager) => manager.query(`SELECT metadata FROM core.audit_log WHERE organisation_id = $1 AND target_user_id = $2 AND action = 'user.created'`, [organisation.id, user.id]),
          );
          expect(audit[0].metadata.emailQueued).toBe(false);
        }
      } finally {
        spy.mockRestore();
      }
    });

    it('tenant isolation: an invite queued while the Worker is down is visible only under its own organisation (RLS); no context ⇒ zero rows', async () => {
      const a = await seedOrgWithOwner();
      const b = await seedOrgWithOwner();
      const tokenA = await loginOwner(a.ownerEmail);
      await redisClient.client.del(WORKER_HEARTBEAT_KEY);
      const email = `staff-${randomUUID()}@example.test`;
      await request(app.getHttpServer()).post('/rest/v1/staff').set('Authorization', `Bearer ${tokenA}`).send({ email, firstName: 'A', lastName: 'B' }).expect(201);
      const read = (organisationId: string) =>
        tenantContext.runInTenantContext({ organisationId, workspaceId: null, userId: randomUUID(), role: '' }, (manager) =>
          manager.query(`SELECT id FROM core.email_outbox WHERE recipient_email = $1`, [email]),
        );
      expect(await read(a.organisation.id)).toHaveLength(1);
      expect(await read(b.organisation.id)).toHaveLength(0);
      const unbound = await dataSource.transaction((m) => m.query(`SELECT id FROM core.email_outbox WHERE recipient_email = $1`, [email]));
      expect(unbound).toHaveLength(0);
    });

    it('email normalization: whitespace/case variants collide as the same identity', async () => {
      const { ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const base = `Collide.${randomUUID()}@Example.TEST`;

      const first = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `  ${base}  `, firstName: 'A', lastName: 'B' });
      expect(first.status).toBe(201);
      expect(first.body.email).toBe(base.trim().toLowerCase());

      const dup = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: base.toUpperCase(), firstName: 'C', lastName: 'D' });
      expect(dup.status).toBe(409);
    });
  });

  describe('activation', () => {
    async function createPendingStaff(ownerToken: string): Promise<{ profileId: string; userId: string; email: string; organisationId: string }> {
      const email = `staff-${randomUUID()}@example.test`;
      const res = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email, firstName: 'A', lastName: 'B' });
      expect(res.status).toBe(201);
      const userRow = await adminDataSource.manager.findOneByOrFail(User, { email });
      return { profileId: res.body.id, userId: userRow.id, email, organisationId: userRow.organisationId };
    }

    async function createPendingManager(ownerToken: string, type: 'internal' | 'venue'): Promise<{ userId: string; email: string }> {
      const email = `mgr-${randomUUID()}@example.test`;
      const res = await request(app.getHttpServer())
        .post('/rest/v1/managers')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email, firstName: 'A', lastName: 'B', type });
      expect(res.status).toBe(201);
      const userRow = await adminDataSource.manager.findOneByOrFail(User, { email });
      return { userId: userRow.id, email };
    }

    it("the invitation email's activation link uses ACCOUNTS_URL, never APP_URL", async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pending = await createPendingStaff(ownerToken);

      // email_outbox is FORCE-RLS'd — the raw owner connection genuinely
      // sees zero rows with no tenant context bound (fail-closed, by
      // design); read it the same scoped way every other test in this
      // file does.
      const outboxRow = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) =>
          manager.findOneOrFail(EmailOutbox, {
            where: { targetUserId: pending.userId, jobType: EmailOutboxJobType.ACCOUNT_INVITATION },
            order: { createdAt: 'DESC' },
          }),
      );
      const accountsUrl = environmentService.get('ACCOUNTS_URL');
      const appUrl = environmentService.get('APP_URL');
      expect(outboxRow.renderedHtml).toContain(`${accountsUrl}/activate-account?token=`);
      // Guards against regressing back to the Manager app's own domain —
      // meaningful only because the two differ in this test environment
      // (APP_URL comes from .env, ACCOUNTS_URL falls back to its own
      // distinct default) — see environment-variables.ts.
      if (appUrl !== accountsUrl) {
        expect(outboxRow.renderedHtml).not.toContain(`${appUrl}/activate-account?token=`);
      }
    });

    it('activating a Staff invitation returns applicationTarget "staff_app" and an absolute managerLoginUrl — never redirects Staff into the Manager app', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pending = await createPendingStaff(ownerToken);
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) => issueForTest(manager, organisation.id, pending.userId),
      );

      const activate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: 'staffActivation1!' });
      expect(activate.status).toBe(200);
      expect(activate.body.applicationTarget).toBe('staff_app');
      expect(activate.body.managerLoginUrl).toBe(`${environmentService.get('APP_URL')}/login`);
    });

    it('activating an Internal Manager invitation returns applicationTarget "manager_web" with the absolute Manager Portal URL', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pendingManager = await createPendingManager(ownerToken, 'internal');
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pendingManager.userId, role: '' },
        (manager) => issueForTest(manager, organisation.id, pendingManager.userId),
      );

      const activate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: 'managerActivation1!' });
      expect(activate.status).toBe(200);
      expect(activate.body.applicationTarget).toBe('manager_web');
      expect(activate.body.managerLoginUrl).toBe(`${environmentService.get('APP_URL')}/login`);
    });

    it('activating a Venue Manager invitation returns applicationTarget "venue_manager_app" — never "manager_web"', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pendingVenueManager = await createPendingManager(ownerToken, 'venue');
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pendingVenueManager.userId, role: '' },
        (manager) => issueForTest(manager, organisation.id, pendingVenueManager.userId),
      );

      const activate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: 'venueMgrActivation1!' });
      expect(activate.status).toBe(200);
      expect(activate.body.applicationTarget).toBe('venue_manager_app');
    });

    it('a valid token sets a real password but does NOT activate — only a subsequent successful login does', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pending = await createPendingStaff(ownerToken);

      // Read the raw token straight off the just-issued invite via a direct
      // AccountInviteService call — the raw value is never persisted or
      // returned by the HTTP API (by design), so this mirrors exactly how
      // account-lifecycle-abuse-cases.integration.spec.ts already handles
      // PasswordResetTokenService for the equivalent limitation.
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) => issueForTest(manager, organisation.id, pending.userId),
      );

      const activate = await request(app.getHttpServer())
        .post('/rest/v1/auth/activate-account')
        .send({ token, newPassword: 'a totally different S3cret!' });
      expect(activate.status).toBe(200);

      // Password is set, but status is still INVITED — activation now
      // happens only at first successful login, never at password-set time.
      const afterActivate = await adminDataSource.manager.findOneByOrFail(User, { id: pending.userId });
      expect(afterActivate.status).toBe('invited');
      expect(afterActivate.passwordHash).not.toBeNull();
      expect(afterActivate.mustResetPassword).toBe(false);
      expect(afterActivate.emailVerifiedAt).not.toBeNull();

      const invitedAudit = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) => manager.query(`SELECT action FROM core.audit_log WHERE organisation_id = $1 AND target_user_id = $2 ORDER BY created_at`, [organisation.id, pending.userId]),
      );
      expect((invitedAudit as { action: string }[]).map((r) => r.action)).toContain('user.invite_accepted');
      expect((invitedAudit as { action: string }[]).map((r) => r.action)).not.toContain('user.activated');

      const login = await request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email: pending.email, password: 'a totally different S3cret!' , applicationTarget: 'staff_app' });
      expect(login.status).toBe(200);

      const afterLogin = await adminDataSource.manager.findOneByOrFail(User, { id: pending.userId });
      expect(afterLogin.status).toBe('active');

      const activatedAudit = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) => manager.query(`SELECT action FROM core.audit_log WHERE organisation_id = $1 AND target_user_id = $2 ORDER BY created_at`, [organisation.id, pending.userId]),
      );
      expect((activatedAudit as { action: string }[]).map((r) => r.action)).toContain('user.activated');
    });

    it('login with an INVITED account that has no password set yet still fails generically', async () => {
      const { ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pending = await createPendingStaff(ownerToken);

      const login = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: pending.email, password: 'anything-at-all-123!' , applicationTarget: 'staff_app' });
      expect(login.status).toBe(401);

      const userRow = await adminDataSource.manager.findOneByOrFail(User, { id: pending.userId });
      expect(userRow.status).toBe('invited');
    });

    it('concurrent first-logins for the same freshly-activated account activate exactly once (no duplicate audit)', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pending = await createPendingStaff(ownerToken);
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) => issueForTest(manager, organisation.id, pending.userId),
      );
      const password = 'concurrentLogin1S3cret!';
      const activate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: password });
      expect(activate.status).toBe(200);

      const [a, b] = await Promise.all([
        request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email: pending.email, password , applicationTarget: 'staff_app' }),
        request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email: pending.email, password , applicationTarget: 'staff_app' }),
      ]);
      // Both succeed as logins (password is valid either way) — what must
      // be exactly-once is the ACTIVATION side effect, not the login itself.
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);

      const userRow = await adminDataSource.manager.findOneByOrFail(User, { id: pending.userId });
      expect(userRow.status).toBe('active');

      const rows = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) => manager.query(`SELECT action FROM core.audit_log WHERE organisation_id = $1 AND target_user_id = $2 AND action = 'user.activated'`, [organisation.id, pending.userId]),
      );
      expect(rows).toHaveLength(1);
    });

    it.each(['invite_expired', 'suspended', 'deactivated'])(
      'login is still rejected for a %s account even with a leftover non-null passwordHash from a prior real activation',
      async (status) => {
        const { organisation, ownerEmail } = await seedOrgWithOwner();
        const ownerToken = await loginOwner(ownerEmail);
        const pending = await createPendingStaff(ownerToken);
        const { token } = await tenantContext.runInTenantContext(
          { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
          (manager) => issueForTest(manager, organisation.id, pending.userId),
        );
        const password = `leftoverHash-${status}-1!`;
        const activate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: password });
        expect(activate.status).toBe(200);

        // Force the account into the target status directly — proves
        // login()'s new branch checks status === INVITED exactly, not
        // "any status with a non-null passwordHash".
        await adminDataSource.manager.update(User, pending.userId, { status: status as UserStatusType });

        const login = await request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email: pending.email, password , applicationTarget: 'staff_app' });
        expect(login.status).toBe(401);

        const userRow = await adminDataSource.manager.findOneByOrFail(User, { id: pending.userId });
        expect(userRow.status).toBe(status);
      },
    );

    it('the same activate-account token cannot be used twice — concurrent double-activation is race-safe (exactly one succeeds)', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pending = await createPendingStaff(ownerToken);
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) => issueForTest(manager, organisation.id, pending.userId),
      );

      const [a, b] = await Promise.all([
        request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: 'firstPassw0rd!!' }),
        request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: 'secondPassw0rd!!' }),
      ]);
      const statuses = [a.status, b.status].sort();
      expect(statuses).toEqual([200, 400]);

      // Activation via token-consumption alone never reaches ACTIVE, win or
      // lose — only a real login does (proven by a separate test above).
      const userRow = await adminDataSource.manager.findOneByOrFail(User, { id: pending.userId });
      expect(userRow.status).toBe('invited');
      expect(userRow.passwordHash).not.toBeNull();
    });

    it('an unknown/garbage token is rejected with the same generic message as expired/used/revoked (no enumeration)', async () => {
      const res = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token: 'not-a-real-token', newPassword: 'whatever12345!!' });
      expect(res.status).toBe(400);
    });

    it('a revoked token (e.g. superseded by a resend) cannot activate', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pending = await createPendingStaff(ownerToken);
      const { token: firstToken } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) => issueForTest(manager, organisation.id, pending.userId),
      );
      // Resend via the real endpoint — revokes firstToken, issues a new one.
      await request(app.getHttpServer())
        .post(`/rest/v1/staff/${pending.profileId}/resend-invite`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(201);

      const res = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token: firstToken, newPassword: 'whatever12345!!' });
      expect(res.status).toBe(400);
    });

    it('an expired token cannot activate', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pending = await createPendingStaff(ownerToken);
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) => issueForTest(manager, organisation.id, pending.userId),
      );
      await adminDataSource.manager.query(`UPDATE core.account_invite SET expires_at = now() - interval '1 hour' WHERE token_hash = $1`, [hashToken(token)]);

      const res = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: 'whatever12345!!' });
      expect(res.status).toBe(400);
    });

    it('a client-supplied userId/organisationId/role in the activation body is rejected by DTO whitelisting, never applied', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const pending = await createPendingStaff(ownerToken);
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: pending.userId, role: '' },
        (manager) => issueForTest(manager, organisation.id, pending.userId),
      );

      const res = await request(app.getHttpServer())
        .post('/rest/v1/auth/activate-account')
        .send({ token, newPassword: 'whatever12345!!', userId: randomUUID(), organisationId: randomUUID(), role: 'super_admin' });
      expect(res.status).toBe(400); // forbidNonWhitelisted rejects the unknown fields outright
    });
  });

  describe('3-attempt resend semantics', () => {
    it('attempt 1 = creation, first resend = 2, second resend = 3, a 4th resend is rejected — each new attempt revokes the previous token', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const email = `staff-${randomUUID()}@example.test`;
      const create = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email, firstName: 'A', lastName: 'B' });
      expect(create.body.invite.sendNumber).toBe(1);
      const profileId = create.body.id as string;
      const userRow = await adminDataSource.manager.findOneByOrFail(User, { email });

      // Each resend's sendNumber only advances once the PRIOR attempt's
      // outbox job is worker-confirmed SENT (A7/A8) — no worker runs
      // against this test DB, so each step simulates that confirmation
      // directly, exactly like a real worker run would.
      await markLatestOutboxSent(organisation.id, userRow.id);
      const resend2 = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/resend-invite`).set('Authorization', `Bearer ${ownerToken}`);
      expect(resend2.status).toBe(201);
      expect(resend2.body.sendNumber).toBe(2);

      await markLatestOutboxSent(organisation.id, userRow.id);
      const resend3 = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/resend-invite`).set('Authorization', `Bearer ${ownerToken}`);
      expect(resend3.status).toBe(201);
      expect(resend3.body.sendNumber).toBe(3);

      await markLatestOutboxSent(organisation.id, userRow.id);
      const resend4 = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/resend-invite`).set('Authorization', `Bearer ${ownerToken}`);
      expect(resend4.status).toBe(409);

      // Exactly one active (unrevoked, unaccepted) invite row exists — attempt 3's.
      const rows = await adminDataSource.manager.find(AccountInvite, { where: { userId: userRow.id } });
      expect(rows).toHaveLength(3);
      const active = rows.filter((r) => !r.revokedAt && !r.acceptedAt);
      expect(active).toHaveLength(1);
      expect(active[0]!.sendNumber).toBe(3);
      expect(active[0]!.cleanupAt).not.toBeNull(); // only the 3rd (final) attempt gets a cleanup deadline
    });

    it('cross-workspace: Manager B cannot resend/change-email/cancel Manager A\'s pending Staff invite (404, not 403)', async () => {
      const ownerA = await seedOrgWithOwner();
      const ownerAToken = await loginOwner(ownerA.ownerEmail);
      const ownerB = await seedOrgWithOwner();
      const ownerBToken = await loginOwner(ownerB.ownerEmail);

      const create = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
      const profileId = create.body.id as string;

      const resend = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/resend-invite`).set('Authorization', `Bearer ${ownerBToken}`);
      expect(resend.status).toBe(404);
      const cancel = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/cancel-invite`).set('Authorization', `Bearer ${ownerBToken}`);
      expect(cancel.status).toBe(404);
      const changeEmail = await request(app.getHttpServer())
        .patch(`/rest/v1/staff/${profileId}/pending-email`)
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ email: `other-${randomUUID()}@example.test` });
      expect(changeEmail.status).toBe(404);
    });
  });

  describe('change pending email', () => {
    it('revokes the old token (old email can never activate again), issues a fresh one to the new email, keeps the attempt count cumulative', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const oldEmail = `staff-${randomUUID()}@example.test`;
      const create = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: oldEmail, firstName: 'A', lastName: 'B' });
      const profileId = create.body.id as string;
      const userRow = await adminDataSource.manager.findOneByOrFail(User, { email: oldEmail });
      // Confirm attempt 1 (the create() above) SENT before issuing attempt
      // 2 directly — otherwise issueForTest's own prepare() would also
      // compute sendNumber=1 (see markLatestOutboxSent's own doc comment).
      await markLatestOutboxSent(organisation.id, userRow.id);
      const { token: oldToken } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' },
        (manager) => issueForTest(manager, organisation.id, userRow.id),
      );

      const newEmail = `corrected-${randomUUID()}@example.test`;
      const change = await request(app.getHttpServer())
        .patch(`/rest/v1/staff/${profileId}/pending-email`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: newEmail });
      expect(change.status).toBe(200);
      expect(change.body.sendNumber).toBe(3); // cumulative: 1 (create) + 1 (the direct issue() above) + 1 (this change)

      const staleActivate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token: oldToken, newPassword: 'whatever12345!!' });
      expect(staleActivate.status).toBe(400);

      const updatedUser = await adminDataSource.manager.findOneByOrFail(User, { id: userRow.id });
      expect(updatedUser.email).toBe(newEmail);
    });

    it('rejects changing to an email already in use within the org', async () => {
      const { ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const create = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
      const profileId = create.body.id as string;

      const change = await request(app.getHttpServer())
        .patch(`/rest/v1/staff/${profileId}/pending-email`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: ownerEmail });
      expect(change.status).toBe(409);
    });
  });

  describe('cancel invitation', () => {
    it('revokes the active token WITHOUT touching User.status (never SUSPENDED/DEACTIVATED — a cancelled invite is not an account state)', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const create = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
      const profileId = create.body.id as string;
      const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: create.body.email });

      const cancel = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/cancel-invite`).set('Authorization', `Bearer ${ownerToken}`);
      expect(cancel.status).toBe(204);

      // Account state untouched — still INVITED, not SUSPENDED/DEACTIVATED.
      const updated = await adminDataSource.manager.findOneByOrFail(User, { id: userRow.id });
      expect(updated.status).toBe('invited');

      // The old (create-time) token is dead — cancel revoked it.
      const get = await request(app.getHttpServer()).get(`/rest/v1/staff/${profileId}`).set('Authorization', `Bearer ${ownerToken}`);
      expect(get.body.invitationStatus).toBe('cancelled');
      expect(get.body.accountStatus).toBe('invited');
      expect(get.body.pendingInvite).not.toBeNull(); // still exposes sendNumber/etc for the "was invitation N of 3" UI copy
    });

    it('a cancelled invitation token can never be accepted', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const create = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
      const profileId = create.body.id as string;
      const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: create.body.email });
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' },
        (manager) => issueForTest(manager, organisation.id, userRow.id),
      );

      const cancel = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/cancel-invite`).set('Authorization', `Bearer ${ownerToken}`);
      expect(cancel.status).toBe(204);

      const activate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: 'whatever12345!!' });
      expect(activate.status).toBe(400);
    });

    it('Re-invite (the existing resend-invite endpoint) issues a brand-new token and returns the account to PENDING — the old cancelled token remains permanently invalid', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const create = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
      const profileId = create.body.id as string;
      const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: create.body.email });
      const { token: cancelledToken } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' },
        (manager) => issueForTest(manager, organisation.id, userRow.id),
      );

      const cancel = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/cancel-invite`).set('Authorization', `Bearer ${ownerToken}`);
      expect(cancel.status).toBe(204);

      const reinvite = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/resend-invite`).set('Authorization', `Bearer ${ownerToken}`);
      expect(reinvite.status).toBe(201);
      expect(reinvite.body.queued).toBe(true);

      const afterReinvite = await request(app.getHttpServer()).get(`/rest/v1/staff/${profileId}`).set('Authorization', `Bearer ${ownerToken}`);
      // Freshly re-invited — durably committed and queued, not yet
      // worker-confirmed SENT (no worker is running against this test DB).
      expect(afterReinvite.body.invitationStatus).toBe('queued');
      expect(afterReinvite.body.accountStatus).toBe('invited');

      // The pre-cancel token is still dead after re-invite (a new token, never a resurrected old one).
      const staleActivate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token: cancelledToken, newPassword: 'whatever12345!!' });
      expect(staleActivate.status).toBe(400);

      // The brand-new token from Re-invite works.
      const newRow = await adminDataSource.manager.findOne(AccountInvite, {
        where: { userId: userRow.id },
        order: { createdAt: 'DESC' },
      });
      expect(newRow!.revokedAt).toBeNull();
      expect(newRow!.acceptedAt).toBeNull();
    });

    it('cancelling twice is a safe no-op the second time (idempotent-safe, never an ambiguous partial state)', async () => {
      const { ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const create = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
      const profileId = create.body.id as string;

      const first = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/cancel-invite`).set('Authorization', `Bearer ${ownerToken}`);
      expect(first.status).toBe(204);
      const second = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/cancel-invite`).set('Authorization', `Bearer ${ownerToken}`);
      expect(second.status).toBe(204);

      const get = await request(app.getHttpServer()).get(`/rest/v1/staff/${profileId}`).set('Authorization', `Bearer ${ownerToken}`);
      expect(get.body.invitationStatus).toBe('cancelled');
      expect(get.body.accountStatus).toBe('invited');
    });

    it('cancelling AFTER the staff already set a password (but before their first login) invalidates that password too — revoking the token alone is not enough', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const email = `staff-${randomUUID()}@example.test`;
      const create = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email, firstName: 'A', lastName: 'B' });
      const profileId = create.body.id as string;
      const userRow = await adminDataSource.manager.findOneByOrFail(User, { email });

      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' },
        (manager) => issueForTest(manager, organisation.id, userRow.id),
      );
      const password = 'cancelledAfterSetup1!';
      const activate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: password });
      expect(activate.status).toBe(200);

      // Activation alone (no login yet) already leaves the account exactly
      // in the target state for this test: status still INVITED, a real
      // password set. Confirmed directly rather than assumed. password_hash
      // has `select: false`, so this must be a raw query, not a plain
      // find() (which would return the property absent, not null, making
      // a `.not.toBeNull()` assertion pass vacuously either way).
      const beforeCancel = await adminDataSource.manager.findOneByOrFail(User, { id: userRow.id });
      expect(beforeCancel.status).toBe('invited');
      const [{ password_hash: passwordHashBeforeCancel }] = await adminDataSource.manager.query<[{ password_hash: string | null }]>(
        'SELECT password_hash FROM core."user" WHERE id = $1',
        [userRow.id],
      );
      expect(passwordHashBeforeCancel).not.toBeNull();

      const cancel = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/cancel-invite`).set('Authorization', `Bearer ${ownerToken}`);
      expect(cancel.status).toBe(204);

      const afterCancel = await adminDataSource.manager.findOneByOrFail(User, { id: userRow.id });
      expect(afterCancel.status).toBe('invited');
      // password_hash has `select: false` — a plain find() never returns it
      // (property absent, not null) regardless of the column's own value; a
      // raw query (as rab_owner, which is unaffected by the rab_app-only
      // SELECT revoke) is the only way to actually see it.
      const [{ password_hash: passwordHashAfterCancel }] = await adminDataSource.manager.query<[{ password_hash: string | null }]>(
        'SELECT password_hash FROM core."user" WHERE id = $1',
        [userRow.id],
      );
      expect(passwordHashAfterCancel).toBeNull();

      const postCancelLogin = await request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email, password , applicationTarget: 'staff_app' });
      expect(postCancelLogin.status).toBe(401);
    });
  });

  describe('reactivate (a genuinely SUSPENDED account, never a cancelled invite)', () => {
    it('an ACTIVE Manager can be suspended then reactivated, and reactivation is rejected on an account that was never activated', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);

      const create = await request(app.getHttpServer())
        .post('/rest/v1/managers')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `mgr-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B', type: 'internal' });
      const managerId = create.body.id as string;
      const userRow = await adminDataSource.manager.findOneByOrFail(User, { organisationId: organisation.id, email: create.body.email });

      // Reactivating a never-activated (still INVITED) account is rejected —
      // INVITED -> ACTIVE is only reachable via real invitation acceptance.
      const prematureReactivate = await request(app.getHttpServer())
        .post(`/rest/v1/managers/${managerId}/reactivate`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(prematureReactivate.status).toBe(409);

      // Activate for real, then suspend, then reactivate.
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' },
        (manager) => issueForTest(manager, organisation.id, userRow.id),
      );
      const realPassword = 'a totally different S3cret!';
      const activate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword: realPassword });
      expect(activate.status).toBe(200);

      // Activation alone no longer reaches ACTIVE — only a real login does
      // (see auth.service.ts's login()). Suspend requires ACTIVE (INVITED
      // has no direct transition to SUSPENDED), so log in first.
      const firstLogin = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        // A manager account may only ever request manager_web (Phase 10's
        // application-target escalation fix) — staff_app here was an
        // incidental leftover from before that restriction existed.
        .send({ email: create.body.email, password: realPassword , applicationTarget: 'manager_web' });
      expect(firstLogin.status).toBe(200);

      const suspend = await request(app.getHttpServer()).post(`/rest/v1/managers/${managerId}/deactivate`).set('Authorization', `Bearer ${ownerToken}`);
      expect(suspend.status).toBe(201);
      expect(suspend.body.accountStatus).toBe('suspended');

      const reactivate = await request(app.getHttpServer()).post(`/rest/v1/managers/${managerId}/reactivate`).set('Authorization', `Bearer ${ownerToken}`);
      expect(reactivate.status).toBe(201);
      expect(reactivate.body.accountStatus).toBe('active');
      expect(reactivate.body.invitationStatus).toBeNull();

      // The existing password (set at activation) still works — reactivate never resets it.
      const login = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: create.body.email, password: realPassword , applicationTarget: 'manager_web' });
      expect(login.status).toBe(200);

      // Suspend/Reactivate are both auditable actions (§17) — previously
      // neither wrote any audit_log row at all.
      const rows = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: userRow.id, role: '' },
        (manager) => manager.query(`SELECT action, actor_user_id FROM core.audit_log WHERE organisation_id = $1 AND target_user_id = $2 ORDER BY created_at`, [organisation.id, userRow.id]),
      );
      const actions = rows.map((r: { action: string }) => r.action);
      expect(actions).toContain('user.suspended');
      expect(actions).toContain('user.reactivated');
    });
  });

  describe('reset-password guard on a pending account', () => {
    it('rejects an admin "reset password" attempt on a not-yet-activated account', async () => {
      const { ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const create = await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' });
      const profileId = create.body.id as string;

      const res = await request(app.getHttpServer()).post(`/rest/v1/staff/${profileId}/reset-password`).set('Authorization', `Bearer ${ownerToken}`);
      expect(res.status).toBe(409);
    });
  });

  // The account-invite-cleanup WORKER JOB's own behaviour (expire at
  // send_number=3/expires_at, retain-vs-delete after the grace period,
  // dependency-blocking, idempotency) lives in
  // `packages/rab-worker/src/__tests__/integration/account-invite-cleanup.integration.spec.ts`
  // (verified present, not just claimed — 2026-09-27) as part of the
  // rab-worker package migration: `runAccountInviteCleanupCycle` now lives
  // in `@rab/worker`, which `rab-server` must not depend on (the dependency
  // already runs the other way). Every test that stays in THIS file tests
  // rab-server's own API/service behaviour only.

  /**
   * The state the October 15 screenshots showed: a Venue Manager who used the activation link (password set) but has not
   * signed in yet. User.status is still INVITED (first login is the only INVITED→ACTIVE transition), so the server must
   * report "accepted" — never "no invitation" — and keep refusing actions that need an activated account.
   */
  describe('accepted invitation awaiting first sign-in', () => {
    async function acceptedVenueManager() {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      const email = `mgr-${randomUUID()}@example.test`;
      const created = await request(app.getHttpServer()).post('/rest/v1/managers').set('Authorization', `Bearer ${ownerToken}`).send({ email, firstName: 'Issac', lastName: 'N', type: 'venue' });
      expect(created.status).toBe(201);
      const user = await adminDataSource.manager.findOneByOrFail(User, { email });
      const { token } = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: user.id, role: '' },
        (manager) => issueForTest(manager, organisation.id, user.id),
      );
      const newPassword = 'venueMgrActivation1!';
      const activate = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token, newPassword });
      expect(activate.status).toBe(200);
      return { organisation, ownerToken, profileId: created.body.id as string, email, token, newPassword, activate };
    }

    it('reports invitationStatus "accepted" with the real type, not "invite not sent", and the mobile destination', async () => {
      const s = await acceptedVenueManager();
      expect(s.activate.body.applicationTarget).toBe('venue_manager_app');
      const detail = await request(app.getHttpServer()).get(`/rest/v1/managers/${s.profileId}`).set('Authorization', `Bearer ${s.ownerToken}`);
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({ accountStatus: 'invited', invitationStatus: 'accepted', type: 'venue', isInitialManager: false });
      const list = await request(app.getHttpServer()).get('/rest/v1/managers').set('Authorization', `Bearer ${s.ownerToken}`);
      const row = (list.body.data as Array<{ id: string; invitationStatus: string }>).find((m) => m.id === s.profileId);
      expect(row?.invitationStatus).toBe('accepted');
    });

    it('still refuses reactivate and reset-password (409) — those need an activated account; nothing changes', async () => {
      const s = await acceptedVenueManager();
      const auth = { Authorization: `Bearer ${s.ownerToken}` };
      const reactivate = await request(app.getHttpServer()).post(`/rest/v1/managers/${s.profileId}/reactivate`).set(auth);
      expect(reactivate.status).toBe(409);
      expect(reactivate.body.message).toMatch(/not been activated yet/);
      const reset = await request(app.getHttpServer()).post(`/rest/v1/managers/${s.profileId}/reset-password`).set(auth);
      expect(reset.status).toBe(409);
      const after = await adminDataSource.manager.findOneByOrFail(User, { email: s.email });
      expect(after.status).toBe('invited');
    });

    it('a replayed activation link is refused and does not change the password', async () => {
      const s = await acceptedVenueManager();
      const before = await adminDataSource.manager.findOneByOrFail(User, { email: s.email });
      const replay = await request(app.getHttpServer()).post('/rest/v1/auth/activate-account').send({ token: s.token, newPassword: 'attackerChosen9!x' });
      expect(replay.status).toBe(400);
      const after = await adminDataSource.manager.findOneByOrFail(User, { email: s.email });
      expect(after.passwordHash).toBe(before.passwordHash);
    });

    it('first successful sign-in in the mobile app activates the account; the summary then reports Active with no invitation', async () => {
      const s = await acceptedVenueManager();
      const login = await request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email: s.email, password: s.newPassword, applicationTarget: 'venue_manager_app' });
      if (login.status !== 200) throw new Error(`login ${login.status}: ${JSON.stringify(login.body)}`);
      expect(login.status).toBe(200);
      const detail = await request(app.getHttpServer()).get(`/rest/v1/managers/${s.profileId}`).set('Authorization', `Bearer ${s.ownerToken}`);
      expect(detail.body).toMatchObject({ accountStatus: 'active', invitationStatus: null });
    });

    it('DELETE needs no password since owner decision H87: an unknown body field is 400 and untouched; an ignored wrong password still deletes', async () => {
      const s = await acceptedVenueManager();
      const auth = { Authorization: `Bearer ${s.ownerToken}` };
      const extra = await request(app.getHttpServer()).delete(`/rest/v1/managers/${s.profileId}`).set(auth).send({ organisationId: s.organisation.id });
      expect(extra.status).toBe(400);
      expect(await adminDataSource.manager.findOneBy(User, { email: s.email })).not.toBeNull();
      const ignored = await request(app.getHttpServer()).delete(`/rest/v1/managers/${s.profileId}`).set(auth).send({ currentPassword: 'not-the-owner-password' });
      expect(ignored.status).toBe(204);
      const again = await request(app.getHttpServer()).delete(`/rest/v1/managers/${s.profileId}`).set(auth);
      expect(again.status).toBe(404);
    });
  });

  describe('RLS', () => {
    it('a query against account_invite with no tenant context bound returns zero rows', async () => {
      const { organisation, ownerEmail } = await seedOrgWithOwner();
      const ownerToken = await loginOwner(ownerEmail);
      await request(app.getHttpServer())
        .post('/rest/v1/staff')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ email: `staff-${randomUUID()}@example.test`, firstName: 'A', lastName: 'B' })
        .expect(201);

      const rows = await dataSource.manager.query(`SELECT * FROM core.account_invite WHERE organisation_id = $1`, [organisation.id]);
      expect(rows).toHaveLength(0);
    });
  });
});
