import 'reflect-metadata';

// BUG-001 (owner decision, option c) through the REAL HTTP stack: the API behind the edge Worker (packages/rab-edge).
// The Worker forwards /rest/v1 from every workspace host with X-Forwarded-Host, X-Forwarded-For and the shared secret
// X-Crewflow-Proxy-Secret; production cookies are host-only `__Host-` cookies on the workspace address. Booted in edge
// mode (CREWFLOW_EDGE_PROXY_SECRET set, validated once at load) with host routing, registry trust, the login handoff and
// the `__Host-` prefix on, and a test base domain. Real Postgres (host-label functions, sessions), real Redis.
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const EDGE_SECRET = randomBytes(32).toString('hex');
const ORIGINAL = Object.fromEntries(
  [
    'WORKSPACE_BASE_DOMAIN',
    'CORS_ORIGINS',
    'WORKSPACE_HOST_ROUTING_ENABLED',
    'WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED',
    'AUTH_LOGIN_HANDOFF_ENABLED',
    'AUTH_COOKIE_HOST_PREFIX_ENABLED',
    'CREWFLOW_EDGE_PROXY_SECRET',
  ].map((k) => [k, process.env[k]]),
);
process.env.WORKSPACE_BASE_DOMAIN = 'rab.test';
process.env.CORS_ORIGINS = 'http://localhost:5173';
process.env.WORKSPACE_HOST_ROUTING_ENABLED = 'true';
process.env.WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED = 'true';
process.env.AUTH_LOGIN_HANDOFF_ENABLED = 'true';
process.env.AUTH_COOKIE_HOST_PREFIX_ENABLED = 'true';
process.env.CREWFLOW_EDGE_PROXY_SECRET = EDGE_SECRET;

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { isWellFormedWebSessionToken, WEB_SESSION_TOKEN_PREFIX } from '../../engine/core-modules/auth/constants/web-session-cookie.constants';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const DEFAULT_ORIGIN = 'http://localhost:5173';
const SESSION = '__Host-crewflow_session';
const REFRESH = '__Host-rab_rt';

describeIfDb('BUG-001 — one address: the API behind the edge Worker (integration)', () => {
  jest.setTimeout(300_000);

  let app: INestApplication;
  let owner: DataSource;
  let a: TestIdentity;
  let b: TestIdentity;
  let pa: TestIdentity;
  const labelA = `b1a-${randomUUID().slice(0, 8)}`;
  const labelB = `b1b-${randomUUID().slice(0, 8)}`;
  const labelP = `b1p-${randomUUID().slice(0, 8)}`;
  const http = () => request(app.getHttpServer());

  const setCookieLines = (res: request.Response): string[] => ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const cookiePair = (res: request.Response, name: string): string | undefined =>
    setCookieLines(res)
      .find((c) => c.startsWith(`${name}=`))
      ?.split(';')[0];

  /** A request exactly as the edge Worker forwards it from `<label>.rab.test` (secret, forwarded host and client IP). */
  const viaEdge = (req: request.Test, label: string, origin: string | null = `http://${label}.rab.test`) => {
    req.set('X-Forwarded-Host', `${label}.rab.test`).set('X-Forwarded-For', '198.51.100.7').set('X-Crewflow-Proxy-Secret', EDGE_SECRET);
    if (origin) req.set('Origin', origin);
    return req;
  };

  async function signInDefault(who: TestIdentity): Promise<request.Response> {
    const res = await http().post('/rest/v1/auth/login').set('Origin', DEFAULT_ORIGIN).send({ email: who.email, password: who.password });
    expect(res.status).toBe(200);
    return res;
  }

  async function readyWorkspace(who: TestIdentity, label: string): Promise<void> {
    const cookie = cookiePair(await signInDefault(who), SESSION)!;
    const created = await http().post('/rest/v1/manager-workspaces').set('Origin', DEFAULT_ORIGIN).set('Cookie', cookie).send({ name: `BUG-001 ${label}`, subdomain: label });
    expect(created.status).toBe(201);
    expect(created.body.schemaStatus).toBe('READY');
  }

  /** Default-host sign-in → login handoff → exchange on `label`'s address through the edge: the workspace session cookie. */
  async function workspaceSession(who: TestIdentity, label: string): Promise<{ cookie: string; raw: string }> {
    const source = cookiePair(await signInDefault(who), SESSION)!;
    const created = await http().post('/rest/v1/auth/login-handoff').set('Origin', DEFAULT_ORIGIN).set('Cookie', source).send({});
    expect(created.status).toBe(200);
    const url = new URL(created.body.redirectUrl);
    expect(url.origin).toBe(`http://${label}.rab.test`);
    const token = url.hash.replace(/^#t=/, '');
    const done = await viaEdge(http().post('/rest/v1/auth/login-handoff/exchange'), label).send({ token });
    expect(done.status).toBe(200);
    const raw = setCookieLines(done).find((c) => c.startsWith(`${SESSION}=`))!;
    return { cookie: raw.split(';')[0], raw };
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
    const factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    a = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: false, label: 'b1a' })).managers[0]!;
    b = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: false, label: 'b1b' })).managers[0]!;
    pa = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: false, label: 'b1p', firstIsPlatformAdmin: true })).managers[0]!;
    await readyWorkspace(a, labelA);
    await readyWorkspace(b, labelB);
    await readyWorkspace(pa, labelP);
  });

  afterEach(async () => {
    await owner.query(`UPDATE core.login_handoff SET consumed_at = now() WHERE consumed_at IS NULL AND user_id = ANY($1::uuid[])`, [[a.userId, b.userId, pa.userId]]);
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
    for (const [key, value] of Object.entries(ORIGINAL)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  describe('which workspace a request addresses', () => {
    it('the edge Worker with the matching secret: its X-Forwarded-Host names the workspace', async () => {
      const res = await viaEdge(http().get('/rest/v1/public/workspace-host'), labelA, null);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ state: 'workspace', canonicalUrl: `http://${labelA}.rab.test` });
    });

    it('ABUSE: a forged X-Forwarded-Host WITHOUT the secret is ignored (no workspace)', async () => {
      const res = await http().get('/rest/v1/public/workspace-host').set('X-Forwarded-Host', `${labelA}.rab.test`).set('X-Forwarded-For', '198.51.100.7');
      expect(res.status).toBe(200);
      expect(res.body.state).toBe('default');
    });

    it('ABUSE: a direct call to the API origin cannot pick a workspace by spoofing Host', async () => {
      const res = await http().get('/rest/v1/public/workspace-host').set('Host', `${labelA}.rab.test`);
      expect(res.status).toBe(200);
      expect(res.body.state).toBe('default');
    });

    it.each([
      ['a wrong secret', 'f'.repeat(64)],
      ['a truncated secret', EDGE_SECRET.slice(0, 32)],
    ])('ABUSE: %s is refused (403 UNTRUSTED_PROXY) before any route runs, never downgraded to a direct request', async (_label, secret) => {
      const probe = await http().get('/rest/v1/public/workspace-host').set('X-Forwarded-Host', `${labelA}.rab.test`).set('X-Crewflow-Proxy-Secret', secret);
      expect(probe.status).toBe(403);
      expect(probe.body.code).toBe('UNTRUSTED_PROXY');
      const login = await http()
        .post('/rest/v1/auth/login')
        .set('Origin', `http://${labelA}.rab.test`)
        .set('X-Forwarded-Host', `${labelA}.rab.test`)
        .set('X-Crewflow-Proxy-Secret', secret)
        .send({ email: a.email, password: a.password });
      expect(login.status).toBe(403);
      expect(setCookieLines(login)).toEqual([]);
      expect(JSON.stringify(login.body)).not.toContain(secret);
    });
  });

  describe('the workspace session: host-only __Host- cookies on the workspace address', () => {
    it('the handoff exchange through the edge issues __Host-crewflow_session: Secure, HttpOnly, Path=/, SameSite=Lax, no Domain', async () => {
      const { raw } = await workspaceSession(a, labelA);
      expect(raw).toMatch(/;\s*Path=\/(;|$)/i);
      expect(raw).toMatch(/;\s*Secure/i);
      expect(raw).toMatch(/;\s*HttpOnly/i);
      expect(raw).toMatch(/;\s*SameSite=Lax/i);
      expect(raw).not.toMatch(/Domain=/i);
    });

    it('the session works on its own address through the edge, and not on another workspace address (wrong host → 404)', async () => {
      const { cookie } = await workspaceSession(a, labelA);
      expect((await viaEdge(http().get('/rest/v1/manager-workspaces/me'), labelA).set('Cookie', cookie)).status).toBe(200);
      expect((await viaEdge(http().get('/rest/v1/manager-workspaces/me'), labelB).set('Cookie', cookie)).status).toBe(404);
    });

    it('ABUSE: a legacy-named (sibling-plantable) session cookie is never a credential on the workspace address', async () => {
      const { cookie } = await workspaceSession(b, labelB);
      const value = cookie.slice(`${SESSION}=`.length);
      const res = await viaEdge(http().get('/rest/v1/manager-workspaces/me'), labelB).set('Cookie', `crewflow_session=${value}`);
      expect(res.status).toBe(401);
    });
  });

  describe('ABUSE: forged cross-site requests carrying the cookies are refused (Origin, cookie-csrf.util.ts)', () => {
    // Cross-SITE origins only. A sibling workspace origin (`http://<labelB>.rab.test`) is SAME-site and, with
    // WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED=true, trusted, but only for its own address: see the BUG-002 test below.
    const forgedOrigins = (label: string) => ['https://evil.example', 'null', `http://${label}.rab.test.evil.example`];

    it('POST /auth/logout and a mutation (PATCH /manager-workspaces/me) from another site: 403, the session survives', async () => {
      const { cookie } = await workspaceSession(a, labelA);
      for (const origin of forgedOrigins(labelA)) {
        expect((await viaEdge(http().post('/rest/v1/auth/logout'), labelA, origin).set('Cookie', cookie).send({})).status).toBe(403);
        expect((await viaEdge(http().patch('/rest/v1/manager-workspaces/me'), labelA, origin).set('Cookie', cookie).send({ name: 'forged' })).status).toBe(403);
      }
      expect((await viaEdge(http().post('/rest/v1/auth/logout'), labelA, null).set('Cookie', cookie).send({})).status).toBe(403); // no Origin
      expect((await viaEdge(http().get('/rest/v1/manager-workspaces/me'), labelA).set('Cookie', cookie)).status).toBe(200);
    });

    // BUG-002 (was the KNOWN GAP `it.failing`): with WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED=true every READY workspace
    // origin is trusted, but only for its OWN address. A page on workspace B is same-site with workspace A, so the
    // browser sends A's Lax cookie; the Origin check now binds the origin to the addressed workspace
    // (originMayActOnRequestHost), so B can neither mutate nor log out A's session.
    it('BUG-002: a sibling workspace origin is refused (403) for a cookie mutation and for logout on another workspace address; the session survives', async () => {
      const { cookie } = await workspaceSession(a, labelA);
      const sibling = `http://${labelB}.rab.test`;
      expect((await viaEdge(http().patch('/rest/v1/manager-workspaces/me'), labelA, sibling).set('Cookie', cookie).send({ name: 'forged' })).status).toBe(403);
      expect((await viaEdge(http().post('/rest/v1/auth/logout'), labelA, sibling).set('Cookie', cookie).send({})).status).toBe(403);
      // The session is still alive, and its own address may still act on it.
      expect((await viaEdge(http().get('/rest/v1/manager-workspaces/me'), labelA).set('Cookie', cookie)).status).toBe(200);
      const own = await viaEdge(http().patch('/rest/v1/manager-workspaces/me'), labelA, `http://${labelA}.rab.test`).set('Cookie', cookie).send({});
      expect(own.status).not.toBe(403);
    });

    // #584 review L-1: the OAuth handoff routes take a simple (no-preflight) POST with only the handoff cookie, so they
    // get the same binding. The Origin check runs before the cookie is read, so a placeholder cookie is enough to show
    // the refusal; a real pending handoff is covered by google-oauth-handoff.integration.spec.ts.
    it('BUG-002: a sibling workspace origin gets 403 on POST /auth/oauth/complete and /cancel on another workspace address; its own origin is not refused', async () => {
      const sibling = `http://${labelB}.rab.test`;
      const handoffCookie = '__Host-crewflow_oauth_handoff=placeholder';
      for (const path of ['/rest/v1/auth/oauth/complete', '/rest/v1/auth/oauth/cancel']) {
        const refused = await viaEdge(http().post(path), labelA, sibling).set('Cookie', handoffCookie).send();
        expect({ path, status: refused.status }).toEqual({ path, status: 403 });
        expect(setCookieLines(refused).some((c) => c.includes('crewflow_oauth_handoff') || c.includes(SESSION))).toBe(false);
        const own = await viaEdge(http().post(path), labelA).set('Cookie', handoffCookie).send();
        expect({ path, refused: own.status === 403 }).toEqual({ path, refused: false });
      }
    });

    it('POST /auth/refresh with the refresh cookie from another site (or no Origin): 403, nothing renewed', async () => {
      const login = await signInDefault(a);
      const rt = cookiePair(login, REFRESH)!;
      expect(rt).toBeTruthy();
      for (const origin of ['https://evil.example', 'null', 'http://localhost:5173.evil.example']) {
        const res = await http().post('/rest/v1/auth/refresh').set('Origin', origin).set('Cookie', rt);
        expect(res.status).toBe(403);
        expect(cookiePair(res, REFRESH)).toBeUndefined();
      }
      expect((await http().post('/rest/v1/auth/refresh').set('Cookie', rt)).status).toBe(403);
      // The real one still renews (the refused attempts never reached it).
      expect((await http().post('/rest/v1/auth/refresh').set('Origin', DEFAULT_ORIGIN).set('Cookie', rt)).status).toBe(200);
    });
  });
  describe('session expiry through the edge (test fixtures move the deadlines; the API decides)', () => {
    const meViaEdge = (label: string, cookie: string) => viaEdge(http().get('/rest/v1/auth/me'), label).set('Cookie', cookie);

    /** An edge-issued workspace session and its core.user_session id (read through /auth/me on the same address). */
    async function edgeSession(who: TestIdentity, label: string): Promise<{ cookie: string; sid: string }> {
      const { cookie } = await workspaceSession(who, label);
      const res = await meViaEdge(label, cookie);
      expect(res.status).toBe(200);
      expect(res.body.sessionId).toEqual(expect.any(String));
      return { cookie, sid: res.body.sessionId as string };
    }

    it('an idle-expired session is refused through the edge (401), and stays refused', async () => {
      const { cookie, sid } = await edgeSession(a, labelA);
      await owner.query(`UPDATE core.user_session SET last_seen_at = now() - interval '31 days', idle_expires_at = now() - interval '1 minute' WHERE id = $1`, [sid]);
      expect((await meViaEdge(labelA, cookie)).status).toBe(401);
      expect((await meViaEdge(labelA, cookie)).status).toBe(401);
    });

    it('an absolutely expired session is refused through the edge (401), however recently it was used', async () => {
      // absolute_expires_at and created_at are immutable after creation (user_session guard trigger), so the expired
      // session is CREATED expired: a copy of a real edge-issued session row (same user, organisation, workspace,
      // target and security version) under a fresh cookie, created 181 days ago, used just now. A twin whose deadline
      // is still ahead proves the copy is an otherwise valid session, so the 401 is the absolute deadline and nothing else.
      // Its refresh-token family is created with the same deadline, exactly as a real sign-in creates it.
      const { sid } = await edgeSession(a, labelA);
      const backdated = async (absolute: string): Promise<string> => {
        const id = randomUUID();
        const token = `${WEB_SESSION_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
        expect(isWellFormedWebSessionToken(token)).toBe(true);
        await owner.query(
          `INSERT INTO core.user_session (id, organisation_id, user_id, workspace_id, application_target, user_agent, created_at, last_seen_at, idle_expires_at, absolute_expires_at, security_version, web_session_token_hash, auth_provider)
           SELECT $2, organisation_id, user_id, workspace_id, application_target, user_agent, now() - interval '181 days', now(), NULL, ${absolute}, security_version, $3, auth_provider
           FROM core.user_session WHERE id = $1`,
          [sid, id, createHash('sha256').update(token).digest('hex')],
        );
        // A session is live only with a live refresh-token family of the same id (session-validity.service.ts); a real
        // session's family shares its absolute deadline, created with it (both immutable).
        await owner.query(
          `INSERT INTO core.refresh_token (id, organisation_id, user_id, token_hash, application_target, family_id, created_at, expires_at, family_expires_at)
           SELECT gen_random_uuid(), organisation_id, user_id, $2, application_target, id, created_at, LEAST(now() + interval '1 hour', absolute_expires_at), absolute_expires_at
           FROM core.user_session WHERE id = $1`,
          [id, randomBytes(32).toString('hex')],
        );
        return `${SESSION}=${token}`;
      };
      const stillValid = await backdated(`now() + interval '1 day'`);
      expect((await meViaEdge(labelA, stillValid)).status).toBe(200);
      const expired = await backdated(`now() - interval '1 minute'`);
      expect((await meViaEdge(labelA, expired)).status).toBe(401);
    });

    it('a platform admin session issued through the edge carries the one policy (30 d idle, 180 d absolute; owner row 7) and closes once its idle deadline passes', async () => {
      const { cookie, sid } = await edgeSession(pa, labelP);
      const [row] = await owner.query(
        `SELECT extract(epoch FROM idle_expires_at - now())::float AS idle_s, extract(epoch FROM absolute_expires_at - created_at)::float AS absolute_s FROM core.user_session WHERE id = $1`,
        [sid],
      );
      expect(row.idle_s).toBeGreaterThan(30 * 24 * 3600 - 300);
      expect(row.idle_s).toBeLessThanOrEqual(30 * 24 * 3600 + 5);
      expect(Math.abs(row.absolute_s - 180 * 24 * 3600)).toBeLessThan(60);
      // The same row a manager_web manager gets: one policy for every session.
      const manager = await edgeSession(b, labelB);
      const [m] = await owner.query(`SELECT extract(epoch FROM absolute_expires_at - created_at)::float AS absolute_s FROM core.user_session WHERE id = $1`, [manager.sid]);
      expect(Math.abs(m.absolute_s - row.absolute_s)).toBeLessThan(60);
      // Its idle deadline passed (fixture): the platform admin session is over.
      await owner.query(`UPDATE core.user_session SET last_seen_at = now() - interval '31 days', idle_expires_at = now() - interval '1 minute' WHERE id = $1`, [sid]);
      expect((await meViaEdge(labelP, cookie)).status).toBe(401);
    });
  });
});
