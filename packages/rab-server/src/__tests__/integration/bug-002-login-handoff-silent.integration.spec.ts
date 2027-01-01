import 'reflect-metadata';

// BUG-002 (login-parity L2; owner L5 / L9, 2026-12-19): the cross-host login hand-over is a SILENT one-time token swap on
// arrival, like Twenty. The lane D "Continue as …?" confirmation and its pre-auth peek route are gone; the token's own
// controls stay (single use, ≤ 15 minutes (900 s), audience-bound to the workspace host, created only by an authenticated POST from a
// trusted Origin, dead with its source session). Same switches as login-handoff-wave4. THREAT-MODEL LD-3 (accepted risk).
const ORIGINAL = Object.fromEntries(
  ['WORKSPACE_BASE_DOMAIN', 'CORS_ORIGINS', 'WORKSPACE_HOST_ROUTING_ENABLED', 'WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED', 'AUTH_LOGIN_HANDOFF_ENABLED'].map((k) => [k, process.env[k]]),
);
process.env.WORKSPACE_BASE_DOMAIN = 'rab.test';
process.env.CORS_ORIGINS = 'http://localhost:5173';
process.env.WORKSPACE_HOST_ROUTING_ENABLED = 'true';
process.env.WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED = 'true';
process.env.AUTH_LOGIN_HANDOFF_ENABLED = 'true';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { LoginHandoffController } from '../../engine/core-modules/auth/login-handoff/login-handoff.controller';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { StepUpReauthService } from '../../engine/core-modules/auth/services/step-up-reauth.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { RATE_LIMIT_REQUIRED } from '../../engine/core-modules/throttler/rab-throttler.guard';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const DEFAULT_ORIGIN = 'http://localhost:5173';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describeIfDb('BUG-002 — silent login hand-over, no peek (integration, real functions)', () => {
  jest.setTimeout(300_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let stepUp: StepUpReauthService;
  let redis: AuthCacheRedisClientProvider;
  let a: TestIdentity;
  let b: TestIdentity;
  const labelA = `ldpa-${randomUUID().slice(0, 8)}`;
  const labelB = `ldpb-${randomUUID().slice(0, 8)}`;
  const http = () => request(app.getHttpServer());

  const setCookies = (res: request.Response): string[] => ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const sessionCookie = (res: request.Response): string | undefined => setCookies(res).find((c) => c.startsWith('crewflow_session='))?.split(';')[0];
  /** H142 (b2): the response only CLEARS the auth cookies (both names, empty value, expired); none carries a credential. */
  const expectOnlyClearedAuthCookies = (res: request.Response) => {
    const all = setCookies(res);
    expect(all.map((c) => c.split('=')[0]).sort()).toEqual(['crewflow_session', 'rab_rt']);
    for (const c of all) {
      expect(c.split(';')[0]).toMatch(/^[^=]+=$/);
      expect(c).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
    }
  };

  async function signInDefault(who: TestIdentity): Promise<string> {
    const res = await http().post('/rest/v1/auth/login').set('Origin', DEFAULT_ORIGIN).send({ email: who.email, password: who.password });
    expect(res.status).toBe(200);
    return sessionCookie(res)!;
  }
  const createHandoff = (cookie: string) => http().post('/rest/v1/auth/login-handoff').set('Origin', DEFAULT_ORIGIN).set('Cookie', cookie).send({});
  const tokenOf = (redirectUrl: string) => new URL(redirectUrl).hash.replace(/^#t=/, '');
  const mint = async (who: TestIdentity) => tokenOf((await createHandoff(await signInDefault(who))).body.redirectUrl);

  const onHost = (route: 'peek' | 'exchange', label: string | null, body: unknown, opts: { origin?: string | null } = {}) => {
    const req = http().post(`/rest/v1/auth/login-handoff/${route}`);
    if (label) req.set('Host', `${label}.rab.test`);
    const origin = opts.origin === undefined ? (label ? `http://${label}.rab.test` : DEFAULT_ORIGIN) : opts.origin;
    if (origin) req.set('Origin', origin);
    return req.send(body as object);
  };
  const handoffRow = async (token: string) =>
    (await owner.query(`SELECT consumed_at, expires_at FROM core.login_handoff WHERE token_hash = $1`, [sha256(token)]))[0] as { consumed_at: Date | null; expires_at: Date };

  async function readyWorkspace(who: TestIdentity, label: string, name: string): Promise<void> {
    const cookie = await signInDefault(who);
    const created = await http().post('/rest/v1/manager-workspaces').set('Origin', DEFAULT_ORIGIN).set('Cookie', cookie).send({ name, subdomain: label });
    expect(created.status).toBe(201);
    expect(created.body.schemaStatus).toBe('READY');
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    app.use(cookieParser());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    const [{ present }] = await owner.query(`SELECT to_regprocedure('core.login_handoff_consume(text,text)') IS NOT NULL AS present`);
    if (!present) throw new Error('core.login_handoff_* functions are missing: apply LoginHandoff1786719910000 before running this suite');
    stepUp = moduleRef.get(StepUpReauthService);
    redis = moduleRef.get(AuthCacheRedisClientProvider);
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource: owner, tenantContext: moduleRef.get(TenantContextService), passwordHashing: moduleRef.get(PasswordHashingService) });
    a = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: false, label: 'ldpa' })).managers[0]!;
    b = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: false, label: 'ldpb' })).managers[0]!;
    await readyWorkspace(a, labelA, `Alpha ${labelA}`);
    await readyWorkspace(b, labelB, `Bravo ${labelB}`);
  });

  afterEach(async () => {
    await owner.query(`UPDATE core.login_handoff SET consumed_at = now() WHERE consumed_at IS NULL AND user_id = ANY($1::uuid[])`, [[a.userId, b.userId]]);
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
    for (const [key, value] of Object.entries(ORIGINAL)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('the peek route is gone (404), sends no cookie, and reads nothing: the token stays unused and still exchanges once', async () => {
    const token = await mint(a);
    const before = await handoffRow(token);
    const peek = await onHost('peek', labelA, { token });
    expect(peek.status).toBe(404);
    expect(setCookies(peek)).toEqual([]);
    expect(JSON.stringify(peek.body)).not.toContain(a.email);
    expect(JSON.stringify(peek.body)).not.toContain(`Alpha ${labelA}`);
    const after = await handoffRow(token);
    expect(after.consumed_at).toBeNull();
    expect(new Date(after.expires_at).getTime()).toBe(new Date(before.expires_at).getTime());
    // The landing page's silent swap: one exchange, a brand-new host-only session.
    const done = await onHost('exchange', labelA, { token });
    expect(done.status).toBe(200);
    expect(sessionCookie(done)).toBeTruthy();
  });

  it('ABUSE: a used, expired, garbage or unknown token is the SAME 401 with no cookie, and so is a token for another organisation (no disclosure that it exists)', async () => {
    const uniform = (res: request.Response) => {
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('LOGIN_HANDOFF_INVALID');
      expect(res.body.message).toBe('This sign-in link has expired. Please sign in again.');
      expect(setCookies(res)).toEqual([]);
    };
    // Used: the first swap wins, a replay is refused.
    const used = await mint(a);
    expect((await onHost('exchange', labelA, { token: used })).status).toBe(200);
    uniform(await onHost('exchange', labelA, { token: used }));
    // Expired.
    const expired = await mint(a);
    await owner.query(`UPDATE core.login_handoff SET created_at = created_at - interval '20 minutes', expires_at = expires_at - interval '20 minutes' WHERE token_hash = $1`, [sha256(expired)]);
    uniform(await onHost('exchange', labelA, { token: expired }));
    // Garbage and well-formed-but-unknown.
    uniform(await onHost('exchange', labelA, { token: 'garbage' }));
    uniform(await onHost('exchange', labelA, { token: `lho_${randomBytes(32).toString('base64url')}` }));
    // Another organisation: organisation B's token presented on organisation A's workspace host. It answers exactly like
    // an unknown token (never 403, which would confirm it exists), issues nothing, and is burned.
    const victimSessions = async () => (await owner.query(`SELECT count(*)::int AS n FROM core.user_session WHERE user_id = $1 AND revoked_at IS NULL`, [a.userId]))[0].n as number;
    const sessionsBefore = await victimSessions();
    const foreign = await mint(b);
    uniform(await onHost('exchange', labelA, { token: foreign }));
    expect((await handoffRow(foreign)).consumed_at).not.toBeNull();
    uniform(await onHost('exchange', labelB, { token: foreign }));
    expect(await victimSessions()).toBe(sessionsBefore);
  });

  it('ABUSE (H142 b2 ordering): another organisation\'s token presented WITH the victim\'s live session cookie is refused first, by the audience binding: the plain uniform 401, no cookie at all (not even a clear), the victim stays signed in', async () => {
    const victimCookie = sessionCookie(await onHost('exchange', labelA, { token: await mint(a) }))!;
    const meOnA = (cookie: string) => http().get('/rest/v1/auth/me').set('Host', `${labelA}.rab.test`).set('Cookie', cookie);
    expect((await meOnA(victimCookie)).status).toBe(200);
    const foreign = await mint(b);
    const res = await http()
      .post('/rest/v1/auth/login-handoff/exchange')
      .set('Host', `${labelA}.rab.test`)
      .set('Origin', `http://${labelA}.rab.test`)
      .set('Cookie', victimCookie)
      .send({ token: foreign });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 'LOGIN_HANDOFF_INVALID', message: 'This sign-in link has expired. Please sign in again.' });
    expect(setCookies(res)).toEqual([]);
    expect(res.headers['clear-site-data']).toBeUndefined(); // a plain refusal signs nobody out (owner H113 b)
    expect((await handoffRow(foreign)).consumed_at).not.toBeNull();
    const still = await meOnA(victimCookie);
    expect(still.status).toBe(200);
    expect(JSON.stringify(still.body)).toContain(a.userId);
  });

  it('ABUSE (LD-3 accepted risk): an attacker-minted link signs the visitor into the ATTACKER\'s own workspace only, never into anyone else\'s, and only on the attacker\'s host', async () => {
    const victimSessions = async () => (await owner.query(`SELECT count(*)::int AS n FROM core.user_session WHERE user_id = $1 AND revoked_at IS NULL`, [a.userId]))[0].n as number;
    const before = await victimSessions();
    // On the victim's own workspace host the attacker's token is the uniform 401 (audience binding).
    expect((await onHost('exchange', labelA, { token: await mint(b) })).status).toBe(401);
    // On the attacker's host it gives a session for the ATTACKER's account (the residual LD-3 accepts; the identity
    // banner shows whose account it is). Nothing is written for the victim.
    const onAttackerHost = await onHost('exchange', labelB, { token: await mint(b) });
    expect(onAttackerHost.status).toBe(200);
    const cookie = sessionCookie(onAttackerHost)!;
    const me = await http().get('/rest/v1/auth/me').set('Host', `${labelB}.rab.test`).set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(JSON.stringify(me.body)).toContain(b.userId);
    expect(JSON.stringify(me.body)).not.toContain(a.userId);
    expect(await victimSessions()).toBe(before);
  });

  it('ABUSE (H142 b2), SAME organisation: a colleague\'s link on the SHARED workspace host is refused while the victim is signed in there; nothing is issued, the victim\'s session is ended and the cookies cleared (signed out, never swapped into the colleague)', async () => {
    const [{ id: workspaceId }] = (await owner.query(`SELECT id FROM core.manager_workspace WHERE subdomain::text = $1`, [labelA])) as Array<{ id: string }>;
    const colleague = await factory.createWorkspaceCoManager({ id: a.organisationId }, { workspaceId }, { permissions: 'production', label: 'ldpa2' });
    const latestSessionOf = async (userId: string) =>
      (await owner.query(`SELECT id FROM core.user_session WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [userId]))[0].id as string;
    const meOnA = (cookie: string) => http().get('/rest/v1/auth/me').set('Host', `${labelA}.rab.test`).set('Cookie', cookie);

    // The victim already works on the shared workspace host.
    const victimCookie = sessionCookie(await onHost('exchange', labelA, { token: await mint(a) }))!;
    const victimSessionId = await latestSessionOf(a.userId);
    const victimMe = await meOnA(victimCookie);
    expect(victimMe.status).toBe(200);
    expect(JSON.stringify(victimMe.body)).toContain(a.userId);

    // The colleague's link, opened in the victim's browser on that host (the victim's cookie is presented).
    const colleagueToken = await mint(colleague);
    const sessionsOf = async (userId: string) => (await owner.query(`SELECT count(*)::int AS n FROM core.user_session WHERE user_id = $1`, [userId]))[0].n as number;
    const colleagueSessions = await sessionsOf(colleague.userId);
    const swap = await http()
      .post('/rest/v1/auth/login-handoff/exchange')
      .set('Host', `${labelA}.rab.test`)
      .set('Origin', `http://${labelA}.rab.test`)
      .set('Cookie', victimCookie)
      .send({ token: colleagueToken });
    // The uniform 401 (the same body as every other refusal) ...
    expect(swap.status).toBe(401);
    expect(swap.body).toEqual({ code: 'LOGIN_HANDOFF_INVALID', message: 'This sign-in link has expired. Please sign in again.' });
    // ... and no cookie for the colleague: the only Set-Cookie headers clear the auth cookies (H142 b2).
    expect(sessionCookie(swap)).toBe('crewflow_session=');
    expectOnlyClearedAuthCookies(swap);
    // The colleague's token is burned, and no session of the colleague was issued on that host.
    expect((await handoffRow(colleagueToken)).consumed_at).not.toBeNull();
    expect(await sessionsOf(colleague.userId)).toBe(colleagueSessions);
    // H142 (b2): the victim's session there is ended too, so the landing page's sign-in redirect is a real sign-in, never
    // a silent continuation as anyone.
    const [{ revoked_at: revokedAt }] = await owner.query(`SELECT revoked_at FROM core.user_session WHERE id = $1`, [victimSessionId]);
    expect(revokedAt).not.toBeNull();
    expect((await meOnA(victimCookie)).status).toBe(401);
  });

  it('ABUSE: login CSRF / transport on the exchange — untrusted or missing Origin → 403, a form body is refused, a body cannot pick the audience; none of it consumes', async () => {
    const token = await mint(a);
    expect((await onHost('exchange', labelA, { token }, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await onHost('exchange', labelA, { token }, { origin: null })).status).toBe(403);
    const form = await http().post('/rest/v1/auth/login-handoff/exchange').set('Host', `${labelA}.rab.test`).set('Origin', `http://${labelA}.rab.test`).type('form').send({ token });
    expect([400, 403, 415]).toContain(form.status);
    // A body cannot pick the audience: an extra `host` field is a validation failure (forbidNonWhitelisted), not a hint.
    expect((await onHost('exchange', labelB, { token, host: labelA })).status).toBe(400);
    expect((await handoffRow(token)).consumed_at).toBeNull();
    expect((await onHost('exchange', labelA, { token })).status).toBe(200);
  });

  it('the exchange is per-IP throttled and marked rate-limit-required (fails closed with 503 if the limiter store is down); no peek handler exists', () => {
    const handler = LoginHandoffController.prototype.exchange;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(20);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
    expect(Reflect.getMetadata(RATE_LIMIT_REQUIRED, handler)).toBe(true);
    expect((LoginHandoffController.prototype as unknown as Record<string, unknown>).peek).toBeUndefined();
  });

  it('step-up (M10-2): the handed-off session carries the source session\'s fresh sign-in grant (never a new one) — without it, step-up is required', async () => {
    const latestSession = async () => (await owner.query(`SELECT id FROM core.user_session WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`, [a.userId]))[0].id as string;
    const ctxFor = (sessionId: string) => ({ organisationId: a.organisationId, workspaceId: null, userId: a.userId, sessionId });

    // Fresh sign-in on the default host → that session holds a grant → handed over to the workspace-host session.
    const token = await mint(a);
    expect((await onHost('exchange', labelA, { token })).status).toBe(200);
    await expect(stepUp.assertRecentStepUp(ctxFor(await latestSession()))).resolves.toBeUndefined();

    // Source session whose grant is gone (older than the window): the handoff does NOT mint one.
    const source = await signInDefault(a);
    const sourceId = await latestSession();
    await redis.client.del(`crewflow:test:step-up:${sha256(sourceId)}`);
    const token2 = tokenOf((await createHandoff(source)).body.redirectUrl);
    expect((await onHost('exchange', labelA, { token: token2 })).status).toBe(200);
    await expect(stepUp.assertRecentStepUp(ctxFor(await latestSession()))).rejects.toMatchObject({ response: { code: 'STEP_UP_REQUIRED' } });
  });
});
