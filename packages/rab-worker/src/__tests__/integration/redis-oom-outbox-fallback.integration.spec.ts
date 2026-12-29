import { OOM_REDIS_URL } from './helpers/redis-oom-env'; // FIRST: env is frozen when AppModule is imported
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { AppModule } from '@rab/server/app.module';
import { integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';
import { PasswordHashingService } from '@rab/server/engine/core-modules/auth/services/password-hashing.service';
import { EmailOutboxService } from '@rab/server/engine/core-modules/email/email-outbox.service';
import { EMAIL_QUEUE_NAME } from '@rab/server/engine/core-modules/email/email-queue.constants';
import { EmailQueueService } from '@rab/server/engine/core-modules/email/email-queue.service';
import { EmailService } from '@rab/server/engine/core-modules/email/email.service';
import { AuthContext } from '@rab/server/engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { EmailOutboxJobType } from '@rab/shared';
import { runEmailDispatchCycle } from '../../queues/rab-email/email-dispatch.job';
import { createAdminDataSource } from './helpers/admin-datasource';
import { cancelLeftoverClaimableEmails } from './helpers/email-leftovers';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Step 6, owner decision 5c (#430): at maxmemory Redis REFUSES writes (noeviction). This suite proves that an enqueue
 * refused that way falls back to the durable PostgreSQL path: the outbox row commits, its fast publish fails (and is
 * swallowed, the request succeeds), and once Redis accepts writes again the dispatcher's safety sweep publishes the row.
 * Real PostgreSQL (FORCE RLS), a REAL Redis driven into its limit (its own disposable instance, TEST_REDIS_OOM_URL, never the
 * shared one), the real AppModule services and the real dispatch cycle.
 *
 * Covered paths: the e-mail outbox (the other outboxes, push / realtime / report export / statements, share the same
 * after-commit wake + safety sweep machinery, outbox-sweep.spec.ts). Security audit events have their own durable path
 * (#432, audit-ship-durable.integration.spec.ts). Excluded by owner decision 3b: AI assistant turns (they fail visibly and
 * the user retries). Sign-ins fail closed (503) while Redis refuses writes: no row, nothing to recover.
 */
jest.setTimeout(180_000);
const DB_READY = integrationTestDatabaseReady();
const RUN = DB_READY && OOM_REDIS_URL !== null;
const describeIfReady = RUN ? describe : describe.skip;

// A missing OOM Redis in CI is missing evidence, never a silent skip.
(process.env.CI && DB_READY ? it : it.skip)('CI provides the disposable OOM Redis (TEST_REDIS_OOM_URL) for this suite', () => {
  expect(OOM_REDIS_URL).not.toBeNull();
});

describeIfReady('Redis at maxmemory refuses writes: the e-mail outbox falls back to PostgreSQL (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let admin: DataSource;
  let tenantContext: TenantContextService;
  let outbox: EmailOutboxService;
  let emailQueue: EmailQueueService;
  let emailService: EmailService;
  let owner: TestIdentity;
  let ctx: AuthContext;
  let redis: Redis;
  const fillerKey = `redis-oom-filler:${randomUUID()}`;

  const enterOom = async () => {
    await redis.config('SET', 'maxmemory-policy', 'noeviction');
    await redis.set(fillerKey, 'x'.repeat(2 * 1024 * 1024));
    const used = Number(/used_memory:(\d+)/.exec(await redis.info('memory'))?.[1]);
    expect(used).toBeGreaterThan(2 * 1024 * 1024);
    await redis.config('SET', 'maxmemory', String(used - 1024 * 1024));
    await expect(redis.set(`redis-oom-probe:${randomUUID()}`, '1')).rejects.toThrow(/OOM/);
  };
  const leaveOom = async () => {
    await redis.config('SET', 'maxmemory', '0');
    await redis.del(fillerKey); // only this suite's own key, never a flush
  };

  beforeAll(async () => {
    redis = new Redis(OOM_REDIS_URL!, { maxRetriesPerRequest: 1 });
    await leaveOom();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    outbox = moduleRef.get(EmailOutboxService);
    emailQueue = moduleRef.get(EmailQueueService);
    emailService = moduleRef.get(EmailService);
    admin = createAdminDataSource();
    await admin.initialize();
    const factory = new TestIdentityFactory({ app, dataSource, adminDataSource: admin, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    const org = await factory.createOrganisation('redisoom');
    owner = await factory.createInternalManager(org, { permissions: 'production' });
    ctx = { ...(await factory.signedInContext(owner)), workspaceId: owner.workspaceId!, role: '' };
    // Other suites' leftover claimable rows must not be what this suite's dispatch cycle publishes.
    await cancelLeftoverClaimableEmails(dataSource, tenantContext);
  });

  afterAll(async () => {
    await leaveOom().catch(() => undefined);
    const queue = new Queue(EMAIL_QUEUE_NAME, { connection: new Redis(OOM_REDIS_URL!, { maxRetriesPerRequest: null }) });
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    await redis?.quit();
    await app?.close();
    await admin?.destroy();
  });

  // Fail closed around every case: with no tenant context bound the runtime login sees no outbox row.
  const assertNoContextZeroRows = async () => expect(await dataSource.query('SELECT id FROM core.email_outbox')).toEqual([]);
  beforeEach(assertNoContextZeroRows);
  afterEach(assertNoContextZeroRows);

  it('the row commits while Redis refuses writes; its publish fails without failing the request; after recovery the dispatcher publishes it', async () => {
    const marker = `oom-${randomUUID()}`;
    await enterOom();
    let rowId: string;
    try {
      const started = Date.now();
      rowId = await tenantContext.runInTenantContext(ctx, async (m) => {
        const row = await outbox.enqueue(m, {
          organisationId: ctx.organisationId!,
          jobType: EmailOutboxJobType.NOTIFICATION,
          recipientEmail: owner.email,
          targetUserId: ctx.userId,
          rendered: { subject: marker, text: 'Redis OOM fallback test' },
        });
        outbox.publishAfterCommit(m, (id, org) => emailQueue.publish(id, org), row);
        return row.id;
      });
      expect(Date.now() - started).toBeLessThan(5_000); // the request is not held by the refused publish
      await new Promise((r) => setTimeout(r, 4_000)); // the bounded publish (3 s) has failed by now
      const [row] = await admin.query<Array<{ status: string }>>('SELECT status FROM core.email_outbox WHERE id = $1', [rowId]);
      expect(row).toEqual({ status: 'PENDING' }); // durable in PostgreSQL, not published
      expect(await emailQueue.isLive(rowId, 0)).toBe(false); // Redis refused the job
    } finally {
      await leaveOom();
    }

    // Recovery: the dispatcher's safety sweep (the same cycle the scan processor runs) publishes the row.
    const result = await runEmailDispatchCycle(
      dataSource,
      tenantContext,
      (id, org) => emailQueue.publish(id, org),
      (id, org, generation) => emailQueue.republish(id, org, generation),
      emailService.ambiguousDeliverySafeToRetry,
      (id, generation) => emailQueue.isLive(id, generation),
    );
    expect(result.published).toBeGreaterThanOrEqual(1);
    expect(await emailQueue.isLive(rowId!, 0)).toBe(true);
    const [after] = await admin.query<Array<{ status: string }>>('SELECT status FROM core.email_outbox WHERE id = $1', [rowId!]);
    expect(after).toEqual({ status: 'QUEUED' });
  });
});
