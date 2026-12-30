import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { PasswordResetTokenPurpose } from '@rab/shared';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { businessTableOf } from './helpers/hws-fixtures';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * CF-04 (October 15 audit): an email change is a credential change, applied only when the new address confirms it.
 * H103 (owner, 27 Dec 04:15, like Twenty): no one starts a change of SOMEONE ELSE's email any more (the manager, Venue
 * Manager and staff routes are gone), so these tests seed the pending request directly and cover what stays: the
 * pre-auth confirmation (POST /email-change/confirm), which the own-email change reuses. Real PostgreSQL with RLS, real
 * HTTP.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('CF-04 email change cannot take over an account (integration)', () => {
  jest.setTimeout(180_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let manager: TestIdentity;
  let organisationId: string;

  const http = () => request(app.getHttpServer());
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const freshEmail = (label: string) => `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const userRow = async (userId: string) =>
    (await owner.query(`SELECT email, security_version::int AS v FROM core."user" WHERE id = $1`, [userId]))[0] as { email: string; v: number };
  /** A pending request as the own-email flow will write it; only the token's SHA-256 is stored. Returns the token. */
  const seedRequest = async (who: TestIdentity, newEmail: string, opts: { expired?: boolean } = {}): Promise<string> => {
    const token = randomBytes(32).toString('hex');
    await owner.query(
      `INSERT INTO core.email_change_request (organisation_id, user_id, new_email, token_hash, requested_by, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $2, now() - interval '2 hours', now() + ($5 || ' hours')::interval)`,
      [organisationId, who.userId, newEmail, createHash('sha256').update(token).digest('hex'), opts.expired ? '-1' : '1'],
    );
    return token;
  };
  const confirm = (token: string) => http().post('/rest/v1/email-change/confirm').send({ token });
  const newStaff = (label: string) => factory.createStaff({ id: organisationId } as never, { owner: manager, label });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'cf04' });
    manager = seeded.managers[0]!;
    organisationId = seeded.organisation.id;
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it('confirmation by the new address applies atomically: email changes, every session ends, version bumps, provider links and reset tokens are voided', async () => {
    const staff = await newStaff('cf04c');
    const staffToken = await factory.login(staff);
    const before = await userRow(staff.userId);
    const target = freshEmail('verified');
    await owner.query(
      `INSERT INTO core.user_auth_identity (organisation_id, user_id, provider, provider_subject, verified_email_snapshot) VALUES ($1, $2, 'google', $3, $4)`,
      [organisationId, staff.userId, `sub-${randomUUID()}`, before.email],
    );
    await owner.query(
      `INSERT INTO core.password_reset_token (organisation_id, user_id, token_hash, purpose, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')`,
      [organisationId, staff.userId, randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''), PasswordResetTokenPurpose.FORGOT_PASSWORD],
    );

    const done = await confirm(await seedRequest(staff, target));
    expect(done.status).toBe(200);

    const after = await userRow(staff.userId);
    expect(after.email).toBe(target);
    expect(after.v).toBe(before.v + 1);
    expect((await http().get('/rest/v1/auth/me').set(as(staffToken))).status).toBe(401);
    expect((await owner.query(`SELECT count(*)::int AS n FROM core.user_auth_identity WHERE user_id = $1`, [staff.userId]))[0].n).toBe(0);
    expect((await owner.query(`SELECT count(*)::int AS n FROM core.password_reset_token WHERE user_id = $1 AND used_at IS NULL`, [staff.userId]))[0].n).toBe(0);
    const [completed] = await owner.query(
      `SELECT 1 FROM core.email_outbox WHERE recipient_email = $1 AND rendered_subject = 'Your Crewflow sign-in email was changed'`,
      [before.email],
    );
    expect(completed).toBeDefined();
    // The account now signs in with the new address.
    expect((await http().post('/rest/v1/auth/login').set('x-client-platform', 'mobile').send({ email: target, password: staff.password })).status).toBe(200);
  });

  it('a token is single-use and expires; malformed tokens are refused', async () => {
    const staff = await newStaff('cf04d');
    const first = freshEmail('first');
    const firstToken = await seedRequest(staff, first);
    expect((await confirm(firstToken)).status).toBe(200);
    expect((await confirm(firstToken)).status).toBe(400); // single use

    const staff2 = await newStaff('cf04e');
    const third = freshEmail('third');
    expect((await confirm(await seedRequest(staff2, third, { expired: true }))).status).toBe(400);
    expect((await userRow(staff2.userId)).email).not.toBe(third);
    expect((await confirm('f'.repeat(64))).status).toBe(400);
    expect((await confirm('not-a-token')).status).toBe(400);
  });

  it('an address taken between request and confirmation cancels the change (no duplicate, nothing applied)', async () => {
    const staff = await newStaff('cf04f');
    const contested = freshEmail('contested');
    const token = await seedRequest(staff, contested);
    const other = await newStaff('cf04g');
    await owner.query(`UPDATE core."user" SET email = $2 WHERE id = (SELECT user_id FROM ${await businessTableOf(owner, 'staff_profile', other.profileId)} WHERE id = $1)`, [
      other.profileId,
      contested,
    ]);
    expect((await confirm(token)).status).toBe(400);
    expect((await userRow(staff.userId)).email).not.toBe(contested);
    const [req] = await owner.query(`SELECT cancel_reason FROM core.email_change_request WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [staff.userId]);
    expect(req.cancel_reason).toBe('email_unavailable');
  });

  it('a platform administrator’s pending change is cancelled at confirmation (400, the email is unchanged)', async () => {
    const target = await factory.createInternalManager({ id: organisationId } as never, { permissions: 'production', platformAdmin: true, label: 'cf04pa' });
    expect((await confirm(await seedRequest(target, freshEmail('pa')))).status).toBe(400);
    expect(await userRow(target.userId)).toMatchObject({ email: target.email });
    const [req] = await owner.query(`SELECT cancel_reason FROM core.email_change_request WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [target.userId]);
    expect(req.cancel_reason).toBe('protected_account');
  });

  it('the confirm endpoint refuses forged browser requests', async () => {
    const forged = await http().post('/rest/v1/email-change/confirm').set('Origin', 'https://evil.example').send({ token: 'f'.repeat(64) });
    expect(forged.status).toBe(403);
  });
});
