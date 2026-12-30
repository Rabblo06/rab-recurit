import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { OrganisationAuthProvidersService } from '../../engine/core-modules/auth/services/organisation-auth-providers.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Owner decision H71 (a), 2026-12-26: a password sign-in racing a platform admin turning "password sign-in" OFF can no
 * longer leave a live password session behind. The session transaction re-reads
 * `SELECT password_auth_enabled FROM core.organisation WHERE id = $1 FOR SHARE`, and the switch-off UPDATEs that row
 * before it revokes the organisation's password sessions (one transaction). Two connections, both orders:
 *
 *  1. the switch-off holds the row first: the login waits on the share lock (seen in pg_stat_activity), then sees `false`
 *     and is refused with the uniform 401; no live password session exists afterwards; the refusal is audited;
 *  2. a share holder (a login in flight) holds the row first: the switch-off waits for it, then revokes the session
 *     committed before it got the lock.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

const LOCKED_READ = 'SELECT password_auth_enabled FROM core.organisation WHERE id = $1 FOR SHARE';

describeIfDb('H71: the password sign-in switch and a racing login (two connections, integration)', () => {
  jest.setTimeout(180_000);

  let app: INestApplication;
  let owner: DataSource;
  let providers: OrganisationAuthProvidersService;
  let factory: TestIdentityFactory;
  let platformAdmin: TestIdentity;
  const http = () => request(app.getHttpServer());

  const livePasswordSessions = async (userId: string): Promise<number> =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.user_session WHERE user_id = $1 AND auth_provider = 'password' AND revoked_at IS NULL`, [userId]))[0].n;

  /** Polls until a backend is waiting on a lock while running a statement matching the ILIKE `pattern` (fails after ~10 s). */
  const waitForLockWait = async (pattern: string): Promise<void> => {
    for (let i = 0; i < 200; i += 1) {
      const [row] = await owner.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE $1 AND pid <> pg_backend_pid()`,
        [pattern],
      );
      if (row.n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`no backend waited on a lock for: ${pattern}`);
  };

  const newOrganisation = async (label: string): Promise<{ orgId: string; manager: TestIdentity }> => {
    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label });
    // Google stays on, so turning password off is not a lockout.
    await owner.query(`UPDATE core.organisation SET google_auth_enabled = true WHERE id = $1`, [seeded.organisation.id]);
    return { orgId: seeded.organisation.id, manager: seeded.managers[0]! };
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    providers = moduleRef.get(OrganisationAuthProvidersService);
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    platformAdmin = await factory.createOrgAdmin(await factory.createOrganisation('h71Admin'), { platformAdmin: true });
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it('switch-off first: the login waits on the share lock, then is refused (uniform 401), leaves no live session, and is audited', async () => {
    const { orgId, manager } = await newOrganisation('h71a');
    expect(await livePasswordSessions(manager.userId)).toBe(0);
    const switchOff = owner.createQueryRunner();
    await switchOff.connect();
    try {
      await switchOff.startTransaction();
      // The first statement of OrganisationAuthProvidersService.update's write, uncommitted: the row is locked.
      await switchOff.query(`UPDATE core.organisation SET password_auth_enabled = false WHERE id = $1`, [orgId]);
      // The pre-check (outside any transaction) still reads the committed `true`, so the login reaches the locked read.
      const login = http()
        .post('/rest/v1/auth/login')
        .set('x-client-platform', 'mobile')
        .send({ email: manager.email, password: manager.password, applicationTarget: 'manager_web' })
        .then((r) => r);
      await waitForLockWait('%password_auth_enabled FROM core.organisation WHERE id = $1 FOR SHARE%');
      await switchOff.commitTransaction();
      const res = await login;
      expect(res.status).toBe(401);
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.body.refreshToken).toBeUndefined();
    } finally {
      if (switchOff.isTransactionActive) await switchOff.rollbackTransaction();
      await switchOff.release();
    }
    expect(await livePasswordSessions(manager.userId)).toBe(0);
    const [audit] = await owner.query(
      `SELECT count(*)::int AS n FROM core.audit_log WHERE organisation_id = $1 AND action = 'auth.password_sign_in_provider_disabled'`,
      [orgId],
    );
    expect(audit.n).toBe(1);
    // The rolled-back session transaction wrote no success row.
    const [history] = await owner.query(`SELECT count(*)::int AS n FROM core.login_history WHERE user_id = $1 AND success`, [manager.userId]);
    expect(history.n).toBe(0);
    // Uniform: the same body as a wrong password.
    const again = await http().post('/rest/v1/auth/login').send({ email: manager.email, password: manager.password });
    const wrong = await http().post('/rest/v1/auth/login').send({ email: manager.email, password: 'not-the-password' });
    expect(again.status).toBe(401);
    expect(again.body).toEqual(wrong.body);
  });

  it('a login in flight first: the switch-off waits for its share lock, then revokes the session committed before it', async () => {
    const { orgId, manager } = await newOrganisation('h71b');
    const loggedIn = await http().post('/rest/v1/auth/login').set('x-client-platform', 'mobile').send({ email: manager.email, password: manager.password, applicationTarget: 'manager_web' });
    expect(loggedIn.status).toBe(200);
    expect(await livePasswordSessions(manager.userId)).toBe(1);
    const inFlight = owner.createQueryRunner();
    await inFlight.connect();
    let settled = false;
    try {
      await inFlight.startTransaction();
      // Stands in for a second login's session transaction, holding the same share lock the login takes.
      await inFlight.query(LOCKED_READ, [orgId]);
      const actor = await factory.signedInContext(platformAdmin);
      const switchOff = providers.update(actor, orgId, { passwordAuthEnabled: false, googleAuthEnabled: true }).finally(() => {
        settled = true;
      });
      await waitForLockWait('%UPDATE%organisation%SET%password_auth_enabled%');
      expect(settled).toBe(false);
      await inFlight.commitTransaction();
      await switchOff;
    } finally {
      if (inFlight.isTransactionActive) await inFlight.rollbackTransaction();
      await inFlight.release();
    }
    expect(await livePasswordSessions(manager.userId)).toBe(0);
    const [row] = await owner.query(`SELECT password_auth_enabled FROM core.organisation WHERE id = $1`, [orgId]);
    expect(row.password_auth_enabled).toBe(false);
    // And a new attempt now is refused.
    expect((await http().post('/rest/v1/auth/login').send({ email: manager.email, password: manager.password })).status).toBe(401);
  });

  it('the ordinary path is unchanged: password on, the login takes the share lock and succeeds', async () => {
    const { manager } = await newOrganisation('h71c');
    const res = await http().post('/rest/v1/auth/login').set('x-client-platform', 'mobile').send({ email: manager.email, password: manager.password, applicationTarget: 'manager_web' });
    expect(res.status).toBe(200);
    expect(await livePasswordSessions(manager.userId)).toBe(1);
  });
});
