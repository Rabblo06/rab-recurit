import './helpers/email-reliability-env'; // FIRST: env is frozen when AppModule is imported
import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Job } from 'bullmq';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { AppModule } from '@rab/server/app.module';
import { PasswordHashingService } from '@rab/server/engine/core-modules/auth/services/password-hashing.service';
import { AuditService } from '@rab/server/engine/core-modules/audit/audit.service';
import { EmailService } from '@rab/server/engine/core-modules/email/email.service';
import { EmailOutboxService } from '@rab/server/engine/core-modules/email/email-outbox.service';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { AuthContext } from '@rab/server/engine/core-modules/tenant/auth-context.interface';
import { EmailOutbox, Organisation } from '@rab/server/modules/identity/entities/index';
import { MemberInvitationService } from '@rab/server/modules/membership/services/member-invitation.service';
import { RoleService } from '@rab/server/modules/identity/services/role.service';
import { RoleDefinitionDto } from '@rab/server/modules/identity/dto/role-definition.dto';
import { EmailOutboxJobType, EmailOutboxStatus } from '@rab/shared';
import { createEmailSendProcessor } from '../../queues/rab-email/email-send.processor';
import { createAdminDataSource } from './helpers/admin-datasource';
import { scanKeys } from './helpers/test-redis-admin';
import { cancelLeftoverClaimableEmails } from './helpers/email-leftovers';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';

/**
 * Worker-side guarantees for email-first member invitations, against real PostgreSQL (RLS on) and the real send
 * processor — only the email provider is a counting fake:
 *  - only a CURRENT invitation is ever delivered (not revoked, superseded, accepted or expired; latest email only;
 *    organisation not suspended; workspace still active (S-W1); same workspace the row was enqueued for);
 *  - the "missing target user ⇒ cancel" safeguard is NOT broadened for any other job type;
 *  - retries never deliver twice.
 */
jest.setTimeout(60_000);
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('member invitation delivery (worker revalidation)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let admin: DataSource;
  let tenantContext: TenantContextService;
  let auditService: AuditService;
  let invitations: MemberInvitationService;
  let factory: TestIdentityFactory;
  let org: Organisation;
  let owner: TestIdentity;
  let ctx: AuthContext;
  let roles: RoleService;
  let roleId: string;
  // The current RoleDefinitionDto shape (custom roles are object rules, not raw permission keys): a member role that can
  // "See" Staff only — the same effective grant (staff.view) the old `permissionKeys: ['staff.view']` fixture asked for.
  const staffViewerRole = (name: string): RoleDefinitionDto => ({
    name,
    assignableToMembers: true,
    readAllObjects: false,
    objects: [{ object: 'staff', read: 'grant' }],
  });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    await cancelLeftoverClaimableEmails(dataSource, tenantContext);
    auditService = moduleRef.get(AuditService);
    invitations = moduleRef.get(MemberInvitationService);
    roles = moduleRef.get(RoleService);
    admin = createAdminDataSource();
    await admin.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource: admin, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    const redis = new Redis(process.env.REDIS_URL!);
    const keys = await scanKeys(redis, 'crewflow:*:invite-rate:*'); // SCAN: the restricted crewflow user may not run KEYS
    if (keys.length) await redis.del(...keys);
    await redis.quit();
    org = await factory.createOrganisation('inv-deliv');
    owner = await factory.createInternalManager(org, { permissions: 'production' });
    // A real signed-in session (RoleService.create no longer needs a step-up since owner decision H87).
    ctx = { ...(await factory.signedInContext(owner)), workspaceId: owner.workspaceId!, role: '' };
    roleId = (await roles.create(ctx, staffViewerRole('Delivery member'))).id;
  });

  it('W0 (abuse): since owner decision H87 the role needs no step-up, but without role.manage it is refused 403 and nothing is created', async () => {
    const noSession: AuthContext = { organisationId: org.id, workspaceId: owner.workspaceId!, userId: owner.userId, role: '' };
    const allowed = `No step-up ${randomUUID().slice(0, 6)}`;
    // Owner H87, like Twenty: no session and no recent step-up are needed any more; role.manage is.
    await expect(roles.create(noSession, staffViewerRole(allowed))).resolves.toMatchObject({ name: allowed });
    const refused = `No flag ${randomUUID().slice(0, 6)}`;
    await admin.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect)
       SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = 'role.manage'`,
      [owner.userId, org.id],
    );
    await admin.query(`UPDATE core."user" SET security_version = security_version + 1 WHERE id = $1`, [owner.userId]);
    try {
      await expect(roles.create(noSession, staffViewerRole(refused))).rejects.toMatchObject({ status: 403 });
    } finally {
      await admin.query(`DELETE FROM core.user_permission_override WHERE user_id = $1 AND permission_id = (SELECT id FROM core.permission WHERE key = 'role.manage')`, [owner.userId]);
      await admin.query(`UPDATE core."user" SET security_version = security_version + 1 WHERE id = $1`, [owner.userId]);
    }
    const [{ n }] = await admin.query(`SELECT count(*)::int AS n FROM core.role WHERE organisation_id = $1 AND name = $2`, [org.id, refused]);
    expect(n).toBe(0);
  });

  afterAll(async () => {
    await app.close();
    await admin.destroy();
  });

  const fakeJob = (outboxId: string, organisationId = org.id) =>
    ({ id: outboxId, data: { emailOutboxId: outboxId, organisationId }, attemptsMade: 0, opts: { attempts: 5 } }) as unknown as Job;
  function countingProvider() {
    const calls: string[] = [];
    const service = { send: async (o: { to: string }) => { calls.push(o.to); return { provider: 'RESEND', providerMessageId: `msg_${calls.length}` }; }, ambiguousDeliverySafeToRetry: true } as unknown as EmailService;
    return { calls, service };
  }
  const processorWith = (emailService: EmailService) => createEmailSendProcessor({ tenantContext, emailService, auditService });

  async function invite(address = `w-${randomUUID().slice(0, 8)}@example.test`): Promise<{ id: string; address: string }> {
    const { results } = await invitations.send(ctx, [address], roleId);
    expect(results[0]!.outcome).toBe('invited');
    return { id: results[0]!.invitation!.id, address };
  }
  async function outboxRows(invitationId: string): Promise<Array<{ id: string; status: string }>> {
    return admin.query(`SELECT id, status FROM core.email_outbox WHERE member_invitation_id = $1 ORDER BY created_at, id`, [invitationId]);
  }
  const statusOf = async (id: string) => (await admin.query(`SELECT status, last_error_message_sanitized FROM core.email_outbox WHERE id = $1`, [id]))[0];

  it('W1: a current invitation is delivered once, with no target user, and later shows as Sent', async () => {
    const { id, address } = await invite();
    const [row] = await outboxRows(id);
    const provider = countingProvider();
    await processorWith(provider.service)(fakeJob(row!.id));
    expect(provider.calls).toEqual([address]);
    expect((await statusOf(row!.id)).status).toBe(EmailOutboxStatus.SENT);
    const listed = await invitations.list(ctx, 1, 100);
    expect(listed.data.find((i) => i.id === id)?.status).toBe('sent');
  });

  it('W2: a retried job after delivery never sends a second email (idempotent)', async () => {
    const { id } = await invite();
    const [row] = await outboxRows(id);
    const provider = countingProvider();
    await processorWith(provider.service)(fakeJob(row!.id));
    await processorWith(provider.service)(fakeJob(row!.id));
    expect(provider.calls).toHaveLength(1);
  });

  it('W3: a revoked invitation is never delivered', async () => {
    const { id } = await invite();
    const [row] = await outboxRows(id);
    // Simulate the worker picking up a row whose cancellation it raced: put it back to QUEUED, then revoke.
    await invitations.revoke(ctx, id);
    await admin.query(`UPDATE core.email_outbox SET status = 'QUEUED', cancelled_at = NULL WHERE id = $1`, [row!.id]);
    const provider = countingProvider();
    await processorWith(provider.service)(fakeJob(row!.id));
    expect(provider.calls).toHaveLength(0);
    expect(await statusOf(row!.id)).toMatchObject({ status: EmailOutboxStatus.CANCELLED, last_error_message_sanitized: 'Invitation was revoked before delivery.' });
  });

  it('W4: after a resend, the older email (dead link) is never delivered; the newest one is', async () => {
    const { id } = await invite();
    await invitations.resend(ctx, id);
    const [older, newer] = await outboxRows(id);
    await admin.query(`UPDATE core.email_outbox SET status = 'QUEUED', cancelled_at = NULL WHERE id = $1`, [older!.id]);
    const provider = countingProvider();
    await processorWith(provider.service)(fakeJob(older!.id));
    expect(provider.calls).toHaveLength(0);
    expect((await statusOf(older!.id)).last_error_message_sanitized).toBe('A newer invitation email supersedes this one.');
    await processorWith(provider.service)(fakeJob(newer!.id));
    expect(provider.calls).toHaveLength(1);
  });

  it('W5: an expired invitation is not delivered', async () => {
    const { id } = await invite();
    const [row] = await outboxRows(id);
    await admin.query(`UPDATE core.member_invitation SET expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    const provider = countingProvider();
    await processorWith(provider.service)(fakeJob(row!.id));
    expect(provider.calls).toHaveLength(0);
    expect((await statusOf(row!.id)).last_error_message_sanitized).toBe('Invitation expired before delivery.');
  });

  it('W6: a row re-pointed at another workspace is cancelled (scope is checked, not assumed)', async () => {
    const other = await factory.createInternalManager(org, { permissions: 'production' });
    const { id } = await invite();
    const [row] = await outboxRows(id);
    await admin.query(`UPDATE core.email_outbox SET workspace_id = $2 WHERE id = $1`, [row!.id, other.workspaceId]);
    const provider = countingProvider();
    await processorWith(provider.service)(fakeJob(row!.id));
    expect(provider.calls).toHaveLength(0);
    expect((await statusOf(row!.id)).status).toBe(EmailOutboxStatus.CANCELLED);
  });

  it('W7: a suspended organisation receives no invitation email', async () => {
    const suspendedOrg = await factory.createOrganisation('inv-susp');
    const m = await factory.createInternalManager(suspendedOrg, { permissions: 'production' });
    const sctx: AuthContext = { ...(await factory.signedInContext(m)), workspaceId: m.workspaceId!, role: '' }; // fresh session ⇒ step-up grant for role.create
    const suspendedRole = await roles.create(sctx, staffViewerRole('Suspended member'));
    const { results } = await invitations.send(sctx, [`s-${randomUUID().slice(0, 8)}@example.test`], suspendedRole.id);
    const [row] = await outboxRows(results[0]!.invitation!.id);
    await admin.query(`UPDATE core.organisation SET suspended_at = now(), suspended_by = $2 WHERE id = $1`, [suspendedOrg.id, m.userId]);
    const provider = countingProvider();
    await processorWith(provider.service)(fakeJob(row!.id, suspendedOrg.id));
    expect(provider.calls).toHaveLength(0);
    expect((await statusOf(row!.id)).last_error_message_sanitized).toBe('The organisation is suspended.');
  });

  /**
   * S-W1: the Worker's pre-send check uses the SAME liveness rule as acceptance (`member-invitation-liveness.ts`), which
   * includes "the workspace is active". Each case gets its own workspace (a second internal manager in `org`) so changing
   * its status never affects the other tests; an invitation queued while the workspace was active must not be emailed
   * once the workspace is suspended or archived, and its outbox row is settled exactly like any other no-longer-valid
   * invitation (CANCELLED with a sanitized reason, no provider call). The active control proves the new condition does
   * not over-block.
   */
  async function inviteInOwnWorkspace(label: string): Promise<{ row: { id: string; status: string }; workspaceId: string; address: string }> {
    const m = await factory.createInternalManager(org, { permissions: 'production' });
    const mctx: AuthContext = { ...(await factory.signedInContext(m)), workspaceId: m.workspaceId!, role: '' }; // fresh session ⇒ step-up grant for role.create
    const role = await roles.create(mctx, staffViewerRole(`${label} member`));
    const address = `ws-${randomUUID().slice(0, 8)}@example.test`;
    const { results } = await invitations.send(mctx, [address], role.id);
    expect(results[0]!.outcome).toBe('invited');
    const [row] = await outboxRows(results[0]!.invitation!.id);
    return { row: row!, workspaceId: m.workspaceId!, address };
  }

  it.each(['suspended', 'archived'])('W10 (abuse, S-W1): a %s workspace receives no invitation email; the row is cancelled like any invalid invitation', async (status: string) => {
    const { row, workspaceId } = await inviteInOwnWorkspace(`Ws ${status}`);
    await admin.query(`UPDATE core.manager_workspace SET status = $2 WHERE id = $1`, [workspaceId, status]);
    const provider = countingProvider();
    await processorWith(provider.service)(fakeJob(row.id));
    expect(provider.calls).toHaveLength(0);
    expect(await statusOf(row.id)).toMatchObject({ status: EmailOutboxStatus.CANCELLED, last_error_message_sanitized: 'The workspace is no longer active.' });
    // A retried job for the settled row sends nothing either (CANCELLED is terminal).
    await processorWith(provider.service)(fakeJob(row.id));
    expect(provider.calls).toHaveLength(0);
  });

  it('W11 (S-W1 control): the same setup with the workspace still active is delivered once', async () => {
    const { row, address } = await inviteInOwnWorkspace('Ws active');
    const provider = countingProvider();
    await processorWith(provider.service)(fakeJob(row.id));
    expect(provider.calls).toEqual([address]);
    expect((await statusOf(row.id)).status).toBe(EmailOutboxStatus.SENT);
  });

  it('W8: the missing-target-user safeguard is unchanged for every other job type', async () => {
    const row = await tenantContext.runInTenantContext(ctx, (m) =>
      new EmailOutboxService().enqueue(m, { organisationId: org.id, jobType: EmailOutboxJobType.NOTIFICATION, recipientEmail: 'nobody@example.test', rendered: { subject: 'x', text: 'x' } }),
    );
    const provider = countingProvider();
    await processorWith(provider.service)(fakeJob(row.id));
    expect(provider.calls).toHaveLength(0);
    expect((await statusOf(row.id)).last_error_message_sanitized).toMatch(/Target user reference is missing/);
  });

  it('W9: an invitation email without an invitation link is unrepresentable (schema CHECK)', async () => {
    await expect(
      tenantContext.runInTenantContext(ctx, (m) =>
        m.save(m.create(EmailOutbox, { organisationId: org.id, jobType: EmailOutboxJobType.MEMBER_INVITATION, status: EmailOutboxStatus.PENDING, recipientEmail: 'x@example.test', renderedSubject: 'x' })),
      ),
    ).rejects.toThrow(/email_outbox_member_invitation_link/);
  });
});
