/**
 * H119 (owner decision 27 Dec, option a, like Twenty's server commands): `mfa:break-glass-reset` resets two-factor for ONE
 * named, ACTIVE platform administrator, from the server shell only. Proven on the disposable database every suite runs on
 * (TEST_DATABASE_URL = crewflow_owner), through the real command class and its real services:
 *   - refused without the operator label, under any other login, and inside the API process (before any statement);
 *   - the dry run (default) writes nothing;
 *   - a user who is not an active platform admin, and an admin without two-factor, are refused and nothing changes; with
 *     --execute the refusal is audited (`user.mfa_reset_refused`, actor NULL, via server_cli);
 *   - --execute: the factor and every recovery code are gone, every session and refresh token is revoked
 *     (`mfa_reset_break_glass`), the old access token stops working, the security version moved, one audit row
 *     (`user.mfa_reset_by_admin`, actor NULL, actor server_cli, the operator label and the verified login) and one notice
 *     email in the outbox. The account signs in again with its password alone.
 * The command's process view is a real one-off's: role `cli`, PG_DATABASE_URL = crewflow_owner, no legacy variable.
 */
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { MfaBreakGlassResetCommand } from '../../command/mfa-break-glass-reset.command';
import { OpsRunError } from '../../command/ops/ops-run';
import { currentPgProcessRole, PgProcessRole, setPgProcessRole } from '../../database/postgres';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { AuditService } from '../../engine/core-modules/audit/audit.service';
import { MfaFactorService } from '../../engine/core-modules/auth/services/mfa-factor.service';
import { MfaSecurityNoticeService } from '../../engine/core-modules/auth/services/mfa-security-notice.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { SecurityVersionService } from '../../engine/core-modules/auth/services/security-version.service';
import { RefreshTokenService } from '../../engine/core-modules/auth/token/services/refresh-token.service';
import { AdminInspectService } from '../../engine/core-modules/platform-admin/admin-inspect.service';
import { PlatformAdminService } from '../../engine/core-modules/platform-admin/platform-admin.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { codeAt, secretFromOtpauth } from './helpers/mfa-test-kit';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

const RUN = integrationTestDatabaseReady();
jest.setTimeout(300_000);

const OWNER_LOGIN = 'crewflow_owner';
const LEGACY_NAMES = ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'DATABASE_DIRECT_URL', 'DB_POOL_MAX'] as const;
const CHANGE_REF = `H119-${randomBytes(4).toString('hex')}`;
const LABEL = { operator: 'H119 Integration', changeRef: CHANGE_REF };

const userOf = (url: string) => decodeURIComponent(new URL(url).username);

(RUN ? describe : describe.skip)('H119: mfa:break-glass-reset, server shell only (disposable database)', () => {
  const { appUrl, adminUrl } = resolveIntegrationTestDatabase(process.env);
  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let command: MfaBreakGlassResetCommand;
  let admin: TestIdentity;
  let adminWithoutFactor: TestIdentity;
  let plain: TestIdentity;
  let orgSlug: string;

  const http = () => request(app.getHttpServer());

  /** The process view of a one-off `node dist/command/main.js mfa:break-glass-reset` under the owner login. */
  async function asOneOffCli<T>(fn: () => Promise<T>, url: string = appUrl): Promise<T> {
    const saved: Record<string, string | undefined> = {};
    for (const name of ['PG_DATABASE_URL', ...LEGACY_NAMES]) saved[name] = process.env[name];
    const savedRole: PgProcessRole = currentPgProcessRole();
    for (const name of LEGACY_NAMES) delete process.env[name];
    process.env.PG_DATABASE_URL = url;
    setPgProcessRole('cli');
    try {
      return await fn();
    } finally {
      setPgProcessRole(savedRole);
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  const run = (options: Record<string, unknown>, url?: string) => asOneOffCli(() => command.run([], options as never), url);
  const labelledAudits = async (userId: string) =>
    (await owner.query(
      `SELECT action, actor_user_id, metadata FROM core.audit_log
        WHERE target_user_id = $1 AND metadata->'operationalLabel'->>'changeRef' = $2 ORDER BY created_at`,
      [userId, CHANGE_REF],
    )) as Array<{ action: string; actor_user_id: string | null; metadata: Record<string, any> }>;
  const factorOf = async (userId: string) =>
    (
      await owner.query(
        `SELECT u.totp_enabled, u.totp_secret_encrypted IS NULL AS no_secret, u.security_version::int AS sv,
                (SELECT count(*)::int FROM core.user_mfa_recovery_code c WHERE c.user_id = u.id) AS codes,
                (SELECT count(*)::int FROM core.user_session s WHERE s.user_id = u.id AND s.revoked_at IS NULL) AS live_sessions,
                (SELECT count(*)::int FROM core.refresh_token r WHERE r.user_id = u.id AND r.revoked_at IS NULL) AS live_refresh
           FROM core."user" u WHERE u.id = $1`,
        [userId],
      )
    )[0] as { totp_enabled: boolean; no_secret: boolean; sv: number; codes: number; live_sessions: number; live_refresh: number };

  /** Enrols an authenticator through the real routes and signs in through the challenge; returns that session's token. */
  async function enrolAndSignIn(identity: TestIdentity): Promise<string> {
    const first = await factory.login(identity, { applicationTarget: 'manager_web' });
    const started = await http().post('/rest/v1/auth/mfa/enrolment').set('Authorization', `Bearer ${first}`).send({ currentPassword: identity.password });
    expect(started.status).toBe(200);
    const secret = secretFromOtpauth(started.body.otpauthUri as string);
    const confirmed = await http().post('/rest/v1/auth/mfa/enrolment/confirm').set('Authorization', `Bearer ${first}`).send({ code: codeAt(secret, -1) });
    expect(confirmed.status).toBe(200);
    const challenged = await factory.loginRaw(identity, { applicationTarget: 'manager_web' });
    expect(challenged.status).toBe(409);
    const verified = await http()
      .post('/rest/v1/auth/mfa/challenge/verify')
      .set('Origin', 'http://localhost:5173')
      .send({ challengeToken: challenged.body.challengeToken, code: (confirmed.body.recoveryCodes as string[])[0] });
    expect(verified.status).toBe(200);
    return verified.body.accessToken as string;
  }

  beforeAll(async () => {
    expect(userOf(appUrl)).toBe(OWNER_LOGIN); // the suites run on the owner-login build
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    const dataSource = moduleRef.get(DataSource);
    const tenantContext = moduleRef.get(TenantContextService);
    owner = createAdminDataSource();
    await owner.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource: owner, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    command = new MfaBreakGlassResetCommand(
      dataSource,
      tenantContext,
      moduleRef.get(PlatformAdminService),
      moduleRef.get(AdminInspectService),
      moduleRef.get(RefreshTokenService),
      moduleRef.get(SecurityVersionService),
      moduleRef.get(AuditService),
      // #580 review L2: the command looks AuthModule's private MfaFactorService / MfaSecurityNoticeService up itself.
      moduleRef.get(ModuleRef),
    );
    // The lookup returns the app's own instances (not exported from AuthModule, still reachable from the CLI graph).
    const lookup = (command as unknown as { authPrivate<T>(token: new (...args: never[]) => T): T }).authPrivate.bind(command);
    expect(lookup(MfaFactorService)).toBe(moduleRef.get(MfaFactorService));
    expect(lookup(MfaSecurityNoticeService)).toBe(moduleRef.get(MfaSecurityNoticeService));

    const org = await factory.createOrganisationWithManagers(3, { permissions: 'production', workspace: true, firstIsPlatformAdmin: true, label: 'h119' });
    [admin, adminWithoutFactor, plain] = org.managers as [TestIdentity, TestIdentity, TestIdentity];
    orgSlug = org.organisation.slug;
    await factory.grantPlatformAdmin(adminWithoutFactor.userId);
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it('ABUSE: refused without the operator label, under another login, and inside the API process; nothing is written', async () => {
    await expect(run({ email: admin.email, execute: true })).rejects.toThrow(/requires the operator label --operator, --change-ref/);
    expect(userOf(adminUrl)).not.toBe(OWNER_LOGIN);
    await expect(run({ email: admin.email, execute: true, ...LABEL }, adminUrl)).rejects.toBeInstanceOf(OpsRunError);
    await expect(
      asOneOffCli(async () => {
        setPgProcessRole('api');
        return command.run([], { email: admin.email, execute: true, ...LABEL } as never);
      }),
    ).rejects.toThrow(/never inside the api process/);
    expect(await labelledAudits(admin.userId)).toEqual([]);
  });

  it('ABUSE: a plain manager is refused (not a platform admin); with --execute the refusal is audited and nothing changes', async () => {
    const before = await factorOf(plain.userId);
    await expect(run({ email: plain.email, execute: true, ...LABEL })).rejects.toThrow(/not an active platform administrator/);
    expect(await factorOf(plain.userId)).toEqual(before);
    const rows = await labelledAudits(plain.userId);
    expect(rows.map((r) => [r.action, r.actor_user_id, r.metadata.refusal, r.metadata.via])).toEqual([['user.mfa_reset_refused', null, 'not_platform_admin', 'server_cli']]);
  });

  it('ABUSE: an admin without two-factor is refused; an unknown email is refused; nothing changes', async () => {
    const before = await factorOf(adminWithoutFactor.userId);
    await expect(run({ email: adminWithoutFactor.email, execute: true, ...LABEL })).rejects.toThrow(/two-factor is not on/);
    expect(await factorOf(adminWithoutFactor.userId)).toEqual(before);
    await expect(run({ email: `nobody-${randomBytes(4).toString('hex')}@example.com`, execute: true, ...LABEL })).rejects.toThrow(/no live user has that email/);
  });

  it('dry run, then --execute: the factor and codes are gone, every session ends, audited with no actor, notice queued; password sign-in works again', async () => {
    const token = await enrolAndSignIn(admin);
    expect((await http().get('/rest/v1/auth/me').set('Authorization', `Bearer ${token}`)).status).toBe(200);
    const enrolled = await factorOf(admin.userId);
    expect(enrolled).toMatchObject({ totp_enabled: true, no_secret: false });
    expect(enrolled.codes).toBeGreaterThan(0);
    expect(enrolled.live_sessions).toBeGreaterThan(0);

    // Dry run (the default): nothing written.
    await run({ email: admin.email.toUpperCase(), ...LABEL });
    // §160 (S8-1 statement 4 at the shared CLI lookup): an upper-case --org still matches (citext, OPERATOR(public.=)).
    await run({ email: admin.email.toUpperCase(), org: orgSlug.toUpperCase(), ...LABEL });
    expect(await factorOf(admin.userId)).toEqual(enrolled);
    expect(await labelledAudits(admin.userId)).toEqual([]);

    await run({ email: admin.email, execute: true, ...LABEL });
    const after = await factorOf(admin.userId);
    expect(after).toMatchObject({ totp_enabled: false, no_secret: true, codes: 0, live_sessions: 0, live_refresh: 0 });
    expect(after.sv).toBeGreaterThan(enrolled.sv);
    const [{ n: reasonRows }] = await owner.query(`SELECT count(*)::int AS n FROM core.user_session WHERE user_id = $1 AND revoked_reason = 'mfa_reset_break_glass'`, [admin.userId]);
    expect(reasonRows).toBeGreaterThan(0);
    expect((await http().get('/rest/v1/auth/me').set('Authorization', `Bearer ${token}`)).status).toBe(401);

    const rows = await labelledAudits(admin.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action).toBe('user.mfa_reset_by_admin');
    expect(rows[0]!.actor_user_id).toBeNull();
    expect(rows[0]!.metadata).toMatchObject({
      via: 'server_cli',
      actor: 'server_cli',
      command: 'mfa:break-glass-reset',
      operationalLabel: { actorId: LABEL.operator, changeRef: CHANGE_REF, command: 'mfa:break-glass-reset', mode: 'execute', path: 'owner-login' },
      databaseVerified: { appLogin: OWNER_LOGIN },
    });
    expect(JSON.stringify(rows[0]!.metadata)).not.toMatch(/otpauth|secret|password|recoveryCode/i);

    const mail = await owner.query(
      `SELECT rendered_subject FROM core.email_outbox WHERE target_user_id = $1 AND rendered_subject = 'Two-factor authentication was reset on your Crewflow account'`,
      [admin.userId],
    );
    expect(mail).toHaveLength(1);

    // The account signs in with its password alone again (no two-factor challenge).
    expect((await factory.loginRaw(admin, { applicationTarget: 'manager_web' })).status).toBe(200);

    // Nothing left to reset: refused, audited, nothing changes.
    await expect(run({ email: admin.email, execute: true, ...LABEL })).rejects.toThrow(/two-factor is not on/);
    expect((await labelledAudits(admin.userId)).map((r) => r.action)).toEqual(['user.mfa_reset_by_admin', 'user.mfa_reset_refused']);
  });
});
