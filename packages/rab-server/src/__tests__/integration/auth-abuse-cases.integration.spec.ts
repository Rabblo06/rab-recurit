import 'reflect-metadata';
import { MAX_PASSWORD_LENGTH, PermissionFlag, UserStatus } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import {
  Organisation,
  Permission,
  Role,
  RolePermission,
  User,
  UserRole,
} from '../../modules/identity/entities';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { generateFixturePassword } from './helpers/fixture-password';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

const FIXTURE_PASSWORD = generateFixturePassword();

/**
 * Integration tests (rab-workforce-architecture.md §1.2 abuse-case suite):
 * real Postgres, RLS on, no mocks. Needs DATABASE_URL — ci-server.yaml
 * provides it (postgres-init bootstraps rab_owner/rab_app so this runs
 * against the real role model, not a bare superuser). Skips locally if
 * unset rather than failing a plain `yarn test` for a dev without Postgres
 * running.
 */
const RUN = integrationTestDatabaseReady();

/** The session id (`sid`) an access token carries — read from the payload only; the server verified it when it issued it. */
const accessTokenSid = (jwt: string): string => (JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('auth abuse cases (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let passwordHashing: PasswordHashingService;
  let tenantContext: TenantContextService;
  let webOrigin: string;

  const password = FIXTURE_PASSWORD;
  let orgA: Organisation;
  let orgB: Organisation;
  let orgAAdminEmail: string;

  async function seedOrgWithAdmin(
    overrides: { email?: string; password?: string } = {},
  ): Promise<{ organisation: Organisation; adminEmail: string }> {
    const slug = `test-${randomUUID()}`;
    const email = overrides.email ?? `admin-${randomUUID()}@example.test`;
    const adminPassword = overrides.password ?? password;

    const insertResult = await adminDataSource.manager.insert(Organisation, { name: slug, slug });
    const organisation = await adminDataSource.manager.findOneByOrFail(Organisation, {
      id: insertResult.identifiers[0]!.id as string,
    });

    await tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' },
      async (manager) => {
        let permission = await manager.findOne(Permission, {
          where: { key: PermissionFlag.PAYROLL_APPROVE },
        });
        if (!permission) {
          permission = await manager.save(Permission, {
            key: PermissionFlag.PAYROLL_APPROVE,
            resource: 'payroll',
            action: 'approve',
          });
        }

        const roleResult = await manager.insert(Role, {
          organisationId: organisation.id,
          key: 'org_admin',
          name: 'Org Admin',
          isSystem: true,
        });
        const roleId = roleResult.identifiers[0]!.id as string;
        await manager.insert(RolePermission, {
          roleId,
          permissionId: permission.id,
          organisationId: organisation.id,
        });

        const passwordHash = await passwordHashing.hash(adminPassword);
        const userResult = await manager.insert(User, {
          organisationId: organisation.id,
          email,
          passwordHash,
          firstName: 'Test',
          lastName: 'Admin',
          status: UserStatus.ACTIVE,
        });
        await manager.insert(UserRole, {
          userId: userResult.identifiers[0]!.id as string,
          roleId,
          organisationId: organisation.id,
        });
      },
    );

    return { organisation, adminEmail: email };
  }

  /** Adds a second, roleless user to an already-seeded org — for identity-resolution tests that don't need any permission, just a distinct real account in the same org. */
  async function seedPlainUserInOrg(
    organisation: Organisation,
    overrides: { email?: string; password?: string; firstName?: string } = {},
  ): Promise<{ userId: string; email: string }> {
    const email = overrides.email ?? `user-${randomUUID()}@example.test`;
    const passwordHash = await passwordHashing.hash(overrides.password ?? password);

    const userResult = await adminDataSource.manager.insert(User, {
      organisationId: organisation.id,
      email,
      passwordHash,
      firstName: overrides.firstName ?? 'Plain',
      lastName: 'User',
      status: UserStatus.ACTIVE,
    });
    const userId = userResult.identifiers[0]!.id as string;
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId, role: '' }, async manager => {
      const role = await manager.findOneByOrFail(Role, { organisationId: organisation.id, key: 'org_admin' });
      await manager.insert(UserRole, { organisationId: organisation.id, userId, roleId: role.id });
    });
    return { userId, email };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();

    dataSource = moduleRef.get(DataSource);
    passwordHashing = moduleRef.get(PasswordHashingService);
    tenantContext = moduleRef.get(TenantContextService);
    webOrigin = moduleRef.get(EnvironmentService).corsOrigins[0]!;
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();

    const a = await seedOrgWithAdmin();
    orgA = a.organisation;
    orgAAdminEmail = a.adminEmail;
    const b = await seedOrgWithAdmin();
    orgB = b.organisation;
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  describe('login', () => {
    it('succeeds with correct email/password — no organisation slug required', async () => {
      const res = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: orgAAdminEmail, password });
      expect(res.status).toBe(200);
      expect(res.body.accessToken).toEqual(expect.any(String));
      // A plain (non-mobile-flagged) login gets the refresh token as an
      // HttpOnly cookie, never in the JSON body — see the dedicated
      // "web session cookie" describe block below for that behavior.
      expect(res.body.refreshToken).toBeUndefined();
      const cookie = res.headers['set-cookie']?.[0] as string;
      expect(cookie).toMatch(/^rab_rt=.+/);
      expect(cookie).toContain('Path=/rest/v1/auth');
      expect(cookie).toContain('HttpOnly');
    });

    it('wrong password → 401 with the generic message', async () => {
      const res = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: orgAAdminEmail, password: 'wrong' });
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Invalid email or password.');
    });

    it('unknown email → the SAME message as wrong password (no enumeration)', async () => {
      const res = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: 'nobody@example.test', password });
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Invalid email or password.');
    });

    it('the same email registered under two different orgs with different passwords resolves to the matching org, not the other one', async () => {
      const sharedEmail = `shared-${randomUUID()}@example.test`;
      const passwordForOrgA = generateFixturePassword();
      const passwordForOrgC = generateFixturePassword();
      const seededA = await seedOrgWithAdmin({ email: sharedEmail, password: passwordForOrgA });
      // New accounts can no longer share an address across organisations (EmailUniqueAcrossOrganisationsForNewAccounts), so the
      // second account is a HISTORICAL (pre-policy) duplicate: created with its own address, then given the shared one with the
      // live trigger off for that single statement — exactly the legacy data this login behaviour still has to handle.
      const seededC = await seedOrgWithAdmin({ password: passwordForOrgC });
      await adminDataSource.transaction(async (m) => {
        await m.query(`SET LOCAL session_replication_role = replica`);
        await m.query(`UPDATE core."user" SET email = $1 WHERE email = $2`, [sharedEmail, seededC.adminEmail]);
      });

      const loginA = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: sharedEmail, password: passwordForOrgA });
      expect(loginA.status).toBe(200);

      const meA = await request(app.getHttpServer())
        .get('/rest/v1/auth/me')
        .set('Authorization', `Bearer ${loginA.body.accessToken}`);
      expect(meA.body.organisationId).toBe(seededA.organisation.id);
      expect(meA.body.organisationId).not.toBe(seededC.organisation.id);

      const loginC = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: sharedEmail, password: passwordForOrgC });
      expect(loginC.status).toBe(200);
      const meC = await request(app.getHttpServer())
        .get('/rest/v1/auth/me')
        .set('Authorization', `Bearer ${loginC.body.accessToken}`);
      expect(meC.body.organisationId).toBe(seededC.organisation.id);

      // A password that's valid for neither of the two org accounts still 401s.
      const wrongForBoth = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: sharedEmail, password: 'neither of the above' });
      expect(wrongForBoth.status).toBe(401);
    });

    it('rejects a request body carrying unknown fields (e.g. organisationId/organisationSlug injection attempt)', async () => {
      const res = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: orgAAdminEmail, password, organisationId: orgB.id });
      expect(res.status).toBe(400);

      const legacySlug = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ organisationSlug: orgA.slug, email: orgAAdminEmail, password });
      expect(legacySlug.status).toBe(400);
    });

    it('rejects a syntactically invalid email with 400, before any password check runs', async () => {
      for (const badEmail of ['not-an-email', '@test.com', 'user@test', '']) {
        const res = await request(app.getHttpServer())
          .post('/rest/v1/auth/login')
          .send({ email: badEmail, password });
        expect(res.status).toBe(400);
      }
    });

    it('trims leading/trailing whitespace from the email before lookup, so a padded email still logs in', async () => {
      const res = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: `  ${orgAAdminEmail}  `, password });
      expect(res.status).toBe(200);
      expect(res.body.accessToken).toEqual(expect.any(String));
    });

    it('rejects a password longer than the maximum with 400, including against an unknown email (dummy-hash path)', async () => {
      const oversizedPassword = 'x'.repeat(MAX_PASSWORD_LENGTH + 1);

      const knownEmail = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: orgAAdminEmail, password: oversizedPassword });
      expect(knownEmail.status).toBe(400);

      const unknownEmail = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: 'nobody@example.test', password: oversizedPassword });
      expect(unknownEmail.status).toBe(400);
    });
  });

  describe('GET /auth/me — same-org identity resolution (mobile Staff Auth Foundation increment)', () => {
    it('resolves the specific authenticated user, not another user in the same org, when two accounts share an organisation', async () => {
      const userA = await seedPlainUserInOrg(orgA, { firstName: 'Alice' });
      const userB = await seedPlainUserInOrg(orgA, { firstName: 'Bob' });

      const loginA = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: userA.email, password });
      expect(loginA.status).toBe(200);
      const loginB = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .send({ email: userB.email, password });
      expect(loginB.status).toBe(200);

      const meA = await request(app.getHttpServer())
        .get('/rest/v1/auth/me')
        .set('Authorization', `Bearer ${loginA.body.accessToken}`);
      expect(meA.status).toBe(200);
      expect(meA.body.id).toBe(userA.userId);
      expect(meA.body.email).toBe(userA.email);
      expect(meA.body.id).not.toBe(userB.userId);
      expect(meA.body.email).not.toBe(userB.email);

      const meB = await request(app.getHttpServer())
        .get('/rest/v1/auth/me')
        .set('Authorization', `Bearer ${loginB.body.accessToken}`);
      expect(meB.status).toBe(200);
      expect(meB.body.id).toBe(userB.userId);
      expect(meB.body.email).toBe(userB.email);
      expect(meB.body.id).not.toBe(userA.userId);

      // Both share the same org — this test isolates identity resolution from organisation resolution (already covered above).
      expect(meA.body.organisationId).toBe(orgA.id);
      expect(meB.body.organisationId).toBe(orgA.id);
    });
  });

  describe('forgot password', () => {
    it('rejects a syntactically invalid email with 400', async () => {
      const res = await request(app.getHttpServer())
        .post('/rest/v1/auth/forgot-password')
        .send({ email: 'not-an-email' });
      expect(res.status).toBe(400);
    });
  });

  // A10 (owner 2026-12-26, Twenty parity — renew-token.service.ts:28-63): refresh RENEWS the session, it does not rotate.
  // Exercised via Mobile's body transport (`X-Client-Platform: mobile`); the web cookie path is the "web session cookie"
  // block below. Abuse cases: a revoked token never renews, and no presentation revokes anything as a side effect.
  describe('refresh renews without rotating', () => {
    const mobileRefresh = (refreshToken: string) =>
      request(app.getHttpServer()).post('/rest/v1/auth/refresh').set('X-Client-Platform', 'mobile').send({ refreshToken });

    it('returns the SAME refresh token, writes no successor row, and the token keeps working', async () => {
      const login = await request(app.getHttpServer()).post('/rest/v1/auth/login').set('X-Client-Platform', 'mobile').send({ email: orgAAdminEmail, password });
      expect(login.status).toBe(200);
      const presented = login.body.refreshToken as string;
      const sid = accessTokenSid(login.body.accessToken);
      const before = await adminDataSource.query(`SELECT count(*)::int AS n FROM core.refresh_token WHERE family_id = $1`, [sid]);

      const first = await mobileRefresh(presented);
      expect(first.status).toBe(200);
      expect(first.body.refreshToken).toBe(presented);
      expect(first.body.accessToken).toEqual(expect.any(String));
      const second = await mobileRefresh(presented);
      expect(second.status).toBe(200);
      expect(second.body.refreshToken).toBe(presented);

      const after = await adminDataSource.query(`SELECT count(*)::int AS n, bool_or(replaced_by IS NOT NULL) AS replaced, bool_or(revoked_at IS NOT NULL) AS revoked FROM core.refresh_token WHERE family_id = $1`, [sid]);
      expect(after[0]).toEqual({ n: before[0].n, replaced: false, revoked: false });
    });

    it('two concurrent renewals of the same token both succeed (shared locks), with one row and nothing revoked', async () => {
      const login = await request(app.getHttpServer()).post('/rest/v1/auth/login').set('X-Client-Platform', 'mobile').send({ email: orgAAdminEmail, password });
      const presented = login.body.refreshToken as string;
      const results = await Promise.all([mobileRefresh(presented), mobileRefresh(presented), mobileRefresh(presented)]);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      for (const r of results) expect(r.body.refreshToken).toBe(presented);
      const [row] = await adminDataSource.query(`SELECT count(*)::int AS n, bool_or(revoked_at IS NOT NULL) AS revoked FROM core.refresh_token WHERE family_id = $1`, [accessTokenSid(login.body.accessToken)]);
      expect(row).toEqual({ n: 1, revoked: false });
    });

    it('a revoked session never renews; the refusal revokes nothing else and writes no reuse audit', async () => {
      const a = await request(app.getHttpServer()).post('/rest/v1/auth/login').set('X-Client-Platform', 'mobile').send({ email: orgAAdminEmail, password });
      const b = await request(app.getHttpServer()).post('/rest/v1/auth/login').set('X-Client-Platform', 'mobile').send({ email: orgAAdminEmail, password });
      const sidA = accessTokenSid(a.body.accessToken);
      const sidB = accessTokenSid(b.body.accessToken);
      const logout = await request(app.getHttpServer())
        .post('/rest/v1/auth/logout')
        .set('X-Client-Platform', 'mobile')
        .set('Authorization', `Bearer ${a.body.accessToken}`)
        .send({ refreshToken: a.body.refreshToken });
      expect(logout.status).toBe(204);

      expect((await mobileRefresh(a.body.refreshToken)).status).toBe(401);
      expect((await mobileRefresh(a.body.refreshToken)).status).toBe(401);
      // The other session of the same user is untouched (no family-wide or user-wide side effect).
      expect((await mobileRefresh(b.body.refreshToken)).status).toBe(200);
      const [sessionB] = await adminDataSource.query(`SELECT revoked_at FROM core.user_session WHERE id = $1`, [sidB]);
      expect(sessionB.revoked_at).toBeNull();
      const audits = await tenantContext.runInTenantContext(
        { organisationId: orgA.id, workspaceId: null, userId: randomUUID(), role: '' },
        (manager) => manager.query(`SELECT 1 FROM core.audit_log WHERE organisation_id = $1 AND action = 'auth.refresh_reuse_detected' AND metadata->>'familyId' IN ($2, $3)`, [orgA.id, sidA, sidB]),
      );
      expect(audits).toHaveLength(0);
    });
  });

  describe('logout', () => {
    it('requires a bearer token', async () => {
      const res = await request(app.getHttpServer())
        .post('/rest/v1/auth/logout')
        .send({ refreshToken: 'whatever' });
      expect(res.status).toBe(401);
    });

    it('revokes the refresh token so it cannot be used again', async () => {
      const login = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .set('X-Client-Platform', 'mobile')
        .send({ email: orgAAdminEmail, password });

      const logoutRes = await request(app.getHttpServer())
        .post('/rest/v1/auth/logout')
        .set('Authorization', `Bearer ${login.body.accessToken}`)
        .send({ refreshToken: login.body.refreshToken });
      expect(logoutRes.status).toBe(204);

      const afterLogout = await request(app.getHttpServer())
        .post('/rest/v1/auth/refresh')
        .set('X-Client-Platform', 'mobile')
        .send({ refreshToken: login.body.refreshToken });
      expect(afterLogout.status).toBe(401);
    });

    // -------------------------------------------------------------------------------------------- P0.2 (FULL-ARCHITECTURE-UPGRADE-PLAN.md §8A.2)
    it("the exact exploit this closes: an authenticated user presenting a DIFFERENT (same-org) user's refresh token at logout cannot revoke it", async () => {
      const victim = await seedPlainUserInOrg(orgA);
      const victimLogin = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .set('X-Client-Platform', 'mobile')
        .send({ email: victim.email, password });
      expect(victimLogin.status).toBe(200);

      // The attacker is a real, independently-authenticated user in the SAME org (RLS alone,
      // being org-scoped not user-scoped on refresh_token, does not close this — the ownership
      // check inside revokeByToken is what does).
      const attackerLogin = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .set('X-Client-Platform', 'mobile')
        .send({ email: orgAAdminEmail, password });
      expect(attackerLogin.status).toBe(200);

      // Authenticated as the attacker, presenting the victim's own refresh token.
      const maliciousLogout = await request(app.getHttpServer())
        .post('/rest/v1/auth/logout')
        .set('Authorization', `Bearer ${attackerLogin.body.accessToken}`)
        .send({ refreshToken: victimLogin.body.refreshToken });
      expect(maliciousLogout.status).toBe(401);

      // The victim's session is untouched — their own refresh token still works.
      const victimRefresh = await request(app.getHttpServer())
        .post('/rest/v1/auth/refresh')
        .set('X-Client-Platform', 'mobile')
        .send({ refreshToken: victimLogin.body.refreshToken });
      expect(victimRefresh.status).toBe(200);

      // The attacker's OWN logout still works normally — this isn't a blanket logout failure.
      const attackerOwnLogout = await request(app.getHttpServer())
        .post('/rest/v1/auth/logout')
        .set('Authorization', `Bearer ${attackerLogin.body.accessToken}`)
        .send({ refreshToken: attackerLogin.body.refreshToken });
      expect(attackerOwnLogout.status).toBe(204);
    });
  });

  // ---------------------------------------------------------------------------------------------- P0.3 (FULL-ARCHITECTURE-UPGRADE-PLAN.md §8.2)
  describe('platform admin session lifetime — the target cannot change the session class', () => {
    it('a platform admin with NO manager-tier role on a mobile target gets the one policy (180 d), like every session', async () => {
      const email = `platform-admin-${randomUUID()}@example.test`;
      const passwordHash = await passwordHashing.hash(password);
      const userResult = await adminDataSource.manager.insert(User, {
        organisationId: orgA.id,
        email,
        passwordHash,
        firstName: 'Platform',
        lastName: 'Admin',
        status: UserStatus.ACTIVE,
      });
      const userId = userResult.identifiers[0]!.id as string;
      // Deliberately NO UserRole at all — core.platform_admin is keyed by user id, independent of
      // roles (PlatformAdminService.isPlatformAdmin), which is exactly the gap §8.2 closes.
      await adminDataSource.manager.query(`INSERT INTO core.platform_admin (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`, [userId]);

      const login = await request(app.getHttpServer())
        .post('/rest/v1/auth/login')
        .set('X-Client-Platform', 'mobile')
        .send({ email, password, applicationTarget: 'staff_app' });

      expect(login.status).toBe(200);
      const ttlMs = new Date(login.body.sessionExpiresAt).getTime() - Date.now();
      // Owner decision 2026-12-26 (row 7, "for everyone, admins included", like Twenty): one policy, 180 days absolute,
      // whatever the target or the admin flag, so a mobile target cannot change a platform admin's session class.
      expect(ttlMs).toBeLessThanOrEqual(180 * 24 * 60 * 60 * 1000 + 5000);
      expect(ttlMs).toBeGreaterThan(179 * 24 * 60 * 60 * 1000);
    });
  });

  describe('web session cookie', () => {
    it('login sets an HttpOnly refresh cookie and never returns the refresh token in the body; refresh re-sets the SAME value (A10)', async () => {
      const agent = request.agent(app.getHttpServer()); // persists Set-Cookie across requests, like a real browser

      const login = await agent.post('/rest/v1/auth/login').send({ email: orgAAdminEmail, password });
      expect(login.status).toBe(200);
      expect(login.body.refreshToken).toBeUndefined();
      expect(login.body.accessToken).toEqual(expect.any(String));

      // No body, no explicit header — the cookie the agent captured above
      // is what authenticates this call, matching a real browser exactly.
      const refreshed = await agent.post('/rest/v1/auth/refresh').set('Origin', webOrigin).send();
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.refreshToken).toBeUndefined();
      expect(refreshed.body.accessToken).toEqual(expect.any(String));
      // A10: the refresh cookie is re-set with the same value (no rotation); only its Max-Age moves with the clock.
      const cookieValue = (header: string | undefined) => /^rab_rt=([^;]+)/.exec(header ?? '')?.[1];
      const loginRt = ([] as string[]).concat(login.headers['set-cookie'] ?? []).find((c) => c.startsWith('rab_rt='));
      expect(refreshed.headers['set-cookie']?.[0]).toMatch(/^rab_rt=.+/);
      expect(cookieValue(refreshed.headers['set-cookie']?.[0])).toBe(cookieValue(loginRt));

      const logoutRes = await agent
        .post('/rest/v1/auth/logout')
        .set('Origin', webOrigin) // P1C.1C: the agent now also carries crewflow_session, so this unsafe call is cookie-authenticated and needs the same trusted-Origin check /refresh already required.
        .set('Authorization', `Bearer ${refreshed.body.accessToken}`)
        .send();
      expect(logoutRes.status).toBe(204);
      expect(logoutRes.headers['set-cookie']?.[0]).toMatch(/^rab_rt=;/); // cleared

      // The now-revoked-and-cleared cookie can't refresh again.
      const afterLogout = await agent.post('/rest/v1/auth/refresh').set('Origin', webOrigin).send();
      expect(afterLogout.status).toBe(401);
    });

    it('rejects a cookie-authenticated refresh from an untrusted Origin', async () => {
      const agent = request.agent(app.getHttpServer());
      await agent.post('/rest/v1/auth/login').send({ email: orgAAdminEmail, password });

      const forged = await agent.post('/rest/v1/auth/refresh').set('Origin', 'https://evil.example').send();
      expect(forged.status).toBe(403);

      // The same cookie still works from the real, trusted origin — the
      // forged attempt didn't consume or damage it (no rotation happened).
      const legitimate = await agent.post('/rest/v1/auth/refresh').set('Origin', webOrigin).send();
      expect(legitimate.status).toBe(200);
    });

    it('a request with no refresh cookie and no body token is denied, not treated as an empty-but-valid session', async () => {
      const res = await request(app.getHttpServer()).post('/rest/v1/auth/refresh').set('Origin', webOrigin).send();
      expect(res.status).toBe(401);
    });

    it('the refresh cookie\'s Max-Age reflects the real remaining time to the absolute session deadline, not a flat 30 days', async () => {
      const agent = request.agent(app.getHttpServer());
      const login = await agent.post('/rest/v1/auth/login').send({ email: orgAAdminEmail, password });
      expect(login.status).toBe(200);

      const cookies = ([] as string[]).concat(login.headers['set-cookie'] ?? []);
      const maxAge = (name: string) => Number(/Max-Age=(\d+)/i.exec(cookies.find((c) => c.startsWith(`${name}=`)) ?? '')?.[1]);

      // Twenty-parity sessions: the session cookie lives as long as the 180-day absolute deadline, and since A10
      // (2026-12-26, no rotation) the one refresh-token row does too, so the refresh cookie matches it (was 30 days).
      const day = 24 * 60 * 60;
      expect(maxAge('crewflow_session')).toBeGreaterThan(179 * day);
      expect(maxAge('crewflow_session')).toBeLessThanOrEqual(180 * day);
      expect(maxAge('rab_rt')).toBeGreaterThan(179 * day);
      expect(maxAge('rab_rt')).toBeLessThanOrEqual(180 * day);
      expect(maxAge('rab_rt')).toBeLessThanOrEqual(maxAge('crewflow_session'));
    });

    it('a session past its absolute deadline cannot refresh even though it was renewed recently — this is the actual fix for the unbounded-session bug', async () => {
      const agent = request.agent(app.getHttpServer());
      const login = await agent.post('/rest/v1/auth/login').send({ email: orgAAdminEmail, password });
      expect(login.status).toBe(200);

      // Simulates a session that has been alive, and repeatedly renewed, for longer than its absolute ceiling (180 days).
      // Directly aging the row is the standard way to test a time-based ceiling without waiting it out.
      await adminDataSource.query(
        `UPDATE core.refresh_token SET expires_at = now() - interval '1 minute', family_expires_at = now() - interval '1 minute' WHERE user_id = (SELECT id FROM core."user" WHERE email = $1)`,
        [orgAAdminEmail],
      );

      const refreshed = await agent.post('/rest/v1/auth/refresh').set('Origin', webOrigin).send();
      expect(refreshed.status).toBe(401);
    });
  });

  describe('row-level security — the fail-closed guarantee', () => {
    it('a query with no tenant context bound returns zero rows, not all rows', async () => {
      // Direct query, no runInTenantContext — `core.role` is FORCEd, and
      // `rab.organisation_id` is unset on this connection.
      const rows = await dataSource.manager.find(Role);
      expect(rows).toEqual([]);
    });

    it("org A's bound context cannot see org B's roles", async () => {
      const rows = await tenantContext.runInTenantContext(
        { organisationId: orgA.id, workspaceId: null, userId: randomUUID(), role: '' },
        (manager) => manager.find(Role, { where: { organisationId: orgB.id } }),
      );
      expect(rows).toEqual([]);
    });

    it("org A's bound context CAN see org A's own roles", async () => {
      const rows = await tenantContext.runInTenantContext(
        { organisationId: orgA.id, workspaceId: null, userId: randomUUID(), role: '' },
        (manager) => manager.find(Role, { where: { organisationId: orgA.id } }),
      );
      expect(rows.length).toBeGreaterThan(0);
    });
  });
});
