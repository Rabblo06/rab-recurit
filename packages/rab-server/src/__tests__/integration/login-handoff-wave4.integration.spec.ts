import 'reflect-metadata';

// Wave 4 lane MFA × wave 3 lane H — cross-host login handoff on the REAL functions of lane DB5 (LoginHandoff1786719910000)
// and lane S2 (host-label registry). Host routing + registry-backed origin trust + the handoff are switched on for this
// suite only, with a test base domain.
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
import { WEB_SESSION_TOKEN_PREFIX } from '../../engine/core-modules/auth/constants/web-session-cookie.constants';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { RefreshTokenService } from '../../engine/core-modules/auth/token/services/refresh-token.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import {
  currentUserSessionCacheInvalidatorForTests,
  registerUserSessionCacheInvalidator,
  unregisterUserSessionCacheInvalidator,
  UserSessionCacheInvalidator,
} from '../../engine/core-modules/auth/services/user-session-cache-invalidation';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const DEFAULT_ORIGIN = 'http://localhost:5173';

describeIfDb('wave 4 lane MFA — cross-host login handoff (integration, real functions)', () => {
  jest.setTimeout(300_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let tenantContext: TenantContextService;
  let refreshTokens: RefreshTokenService;
  let runtime: DataSource;
  let a: TestIdentity;
  let b: TestIdentity;
  const labelA = `w4ha-${randomUUID().slice(0, 8)}`;
  const labelB = `w4hb-${randomUUID().slice(0, 8)}`;
  const http = () => request(app.getHttpServer());

  const sessionCookie = (res: request.Response): string | undefined =>
    ([] as string[])
      .concat(res.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith('crewflow_session='))
      ?.split(';')[0];
  const rawSetCookie = (res: request.Response, name: string): string | undefined => ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`));
  /** H142 (b2): the response only CLEARS the auth cookies (both names, empty value, expired); none carries a credential. */
  const expectOnlyClearedAuthCookies = (res: request.Response) => {
    const all = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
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

  const createHandoff = (cookie: string, extra: Record<string, string> = {}) => {
    const req = http().post('/rest/v1/auth/login-handoff').set('Origin', DEFAULT_ORIGIN).set('Cookie', cookie);
    for (const [k, v] of Object.entries(extra)) req.set(k, v);
    return req.send({});
  };

  const exchange = (label: string | null, token: string, opts: { origin?: string | null; cookie?: string } = {}) => {
    const req = http().post('/rest/v1/auth/login-handoff/exchange');
    if (label) req.set('Host', `${label}.rab.test`);
    const origin = opts.origin === undefined ? (label ? `http://${label}.rab.test` : DEFAULT_ORIGIN) : opts.origin;
    if (origin) req.set('Origin', origin);
    if (opts.cookie) req.set('Cookie', opts.cookie);
    return req.send({ token });
  };

  const tokenOf = (redirectUrl: string) => new URL(redirectUrl).hash.replace(/^#t=/, '');

  async function readyWorkspace(who: TestIdentity, label: string): Promise<void> {
    const cookie = await signInDefault(who);
    const created = await http().post('/rest/v1/manager-workspaces').set('Origin', DEFAULT_ORIGIN).set('Cookie', cookie).send({ name: `Handoff ${label}`, subdomain: label });
    expect(created.status).toBe(201);
    expect(created.body.schemaStatus).toBe('READY');
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    app.use(cookieParser());
    await app.init();
    tenantContext = moduleRef.get(TenantContextService);
    refreshTokens = moduleRef.get(RefreshTokenService);
    runtime = moduleRef.get(DataSource);
    owner = createAdminDataSource();
    await owner.initialize();
    const [{ present }] = await owner.query(`SELECT to_regprocedure('core.login_handoff_consume(text,text)') IS NOT NULL AS present`);
    if (!present) throw new Error('core.login_handoff_* functions are missing: apply LoginHandoff1786719910000 before running this suite');
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    a = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: false, label: 'w4ha' })).managers[0]!;
    b = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: false, label: 'w4hb' })).managers[0]!;
    await readyWorkspace(a, labelA);
    await readyWorkspace(b, labelB);
  });

  // Tests deliberately leave unconsumed handoffs behind; retire them so the per-user live cap (5) only bites where tested.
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

  it('default host → handoff to the VERIFIED canonical host → exchange issues a NEW host-only session; the source session ends', async () => {
    const source = await signInDefault(a);
    const created = await createHandoff(source);
    expect(created.status).toBe(200);
    const url = new URL(created.body.redirectUrl);
    expect(url.origin).toBe(`http://${labelA}.rab.test`);
    expect(url.pathname).toBe('/auth/handoff');
    expect(url.search).toBe(''); // never in the query string (logs, Referer)
    const token = tokenOf(created.body.redirectUrl);
    expect(token).toMatch(/^lho_[A-Za-z0-9_-]{43}$/);
    // Stored hashed only; TTL ≤ 15 minutes (H65, TW-9).
    const [row] = await owner.query(`SELECT token_hash, extract(epoch FROM expires_at - created_at) AS ttl FROM core.login_handoff WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [a.userId]);
    expect(row.token_hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(Number(row.ttl)).toBeLessThanOrEqual(900);
    expect(JSON.stringify(await owner.query(`SELECT metadata FROM core.audit_log WHERE actor_user_id = $1`, [a.userId]))).not.toContain(token);

    const done = await exchange(labelA, token);
    expect(done.status).toBe(200);
    expect(Object.keys(done.body).sort()).toEqual(['mustResetPassword', 'sessionExpiresAt']); // no id, no token, no credential
    const fresh = sessionCookie(done)!;
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(source);
    expect(rawSetCookie(done, 'crewflow_session')).not.toMatch(/Domain=/i); // host-only
    expect(rawSetCookie(done, 'crewflow_session')).toMatch(/HttpOnly/i);
    // The new session works on its own host…
    expect((await http().get('/rest/v1/manager-workspaces/me').set('Host', `${labelA}.rab.test`).set('Cookie', fresh)).status).toBe(200);
    // …and the source session is gone.
    expect((await http().get('/rest/v1/auth/me').set('Cookie', source)).status).toBe(401);
    const exchanged = await owner.query(`SELECT action FROM core.audit_log WHERE actor_user_id = $1 AND action IN ('auth.login_handoff_created', 'auth.login_handoff_exchanged')`, [a.userId]);
    expect(exchanged.map((r: { action: string }) => r.action).sort()).toEqual(['auth.login_handoff_created', 'auth.login_handoff_exchanged']);
  });

  it('ABUSE: replay — a handoff is single use', async () => {
    const token = tokenOf((await createHandoff(await signInDefault(a))).body.redirectUrl);
    expect((await exchange(labelA, token)).status).toBe(200);
    const replay = await exchange(labelA, token);
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('LOGIN_HANDOFF_INVALID');
    expect(sessionCookie(replay)).toBeUndefined();
  });

  it('ABUSE: expiry — an expired handoff is refused', async () => {
    const token = tokenOf((await createHandoff(await signInDefault(a))).body.redirectUrl);
    await owner.query(
      `UPDATE core.login_handoff SET created_at = created_at - interval '20 minutes', expires_at = expires_at - interval '20 minutes' WHERE token_hash = $1`,
      [createHash('sha256').update(token).digest('hex')],
    );
    expect((await exchange(labelA, token)).status).toBe(401);
  });

  it('ABUSE: wrong audience / cross-workspace use — A\'s handoff on B\'s host (or the default host, or an unknown host) fails, and is burned', async () => {
    const token = tokenOf((await createHandoff(await signInDefault(a))).body.redirectUrl);
    const onB = await exchange(labelB, token);
    expect(onB.status).toBe(401);
    expect(sessionCookie(onB)).toBeUndefined();
    // Single use even when the audience was wrong: it cannot be retried on the right host afterwards.
    expect((await exchange(labelA, token)).status).toBe(401);

    const token2 = tokenOf((await createHandoff(await signInDefault(a))).body.redirectUrl);
    expect((await exchange(null, token2)).status).toBe(401); // default host
    expect((await exchange(`ghost-${randomUUID().slice(0, 6)}`, token2, { origin: DEFAULT_ORIGIN })).status).toBe(401); // unknown host
    // A body field can never choose the audience.
    const smuggled = await http().post('/rest/v1/auth/login-handoff/exchange').set('Host', `${labelB}.rab.test`).set('Origin', `http://${labelB}.rab.test`).send({ token: token2, host: labelA });
    expect(smuggled.status).toBe(400);
  });

  it('ABUSE: open redirect — the target comes only from the registry/DB, never from Host, X-Forwarded-Host or the body', async () => {
    const cookie = await signInDefault(a);
    const extras: Array<Record<string, string>> = [{ Host: 'evil.example' }, { 'X-Forwarded-Host': 'evil.example' }, { 'X-Forwarded-Host': `${labelB}.rab.test` }];
    for (const extra of extras) {
      const res = await createHandoff(cookie, extra);
      if (res.status === 200 && res.body.redirectUrl) expect(new URL(res.body.redirectUrl).origin).toBe(`http://${labelA}.rab.test`);
      else expect([200, 404]).toContain(res.status);
    }
    const withBody = await http().post('/rest/v1/auth/login-handoff').set('Origin', DEFAULT_ORIGIN).set('Cookie', cookie).send({ redirectUrl: 'https://evil.example/', workspaceId: randomUUID() });
    if (withBody.status === 200) expect(new URL(withBody.body.redirectUrl).origin).toBe(`http://${labelA}.rab.test`);
  });

  it('ABUSE: login CSRF — an untrusted or missing Origin, or a non-JSON body, cannot create or exchange a handoff', async () => {
    const cookie = await signInDefault(a);
    expect((await http().post('/rest/v1/auth/login-handoff').set('Origin', 'http://evil.example').set('Cookie', cookie).send({})).status).toBe(403);
    const token = tokenOf((await createHandoff(cookie)).body.redirectUrl);
    expect((await exchange(labelA, token, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await exchange(labelA, token, { origin: null })).status).toBe(403);
    const form = await http().post('/rest/v1/auth/login-handoff/exchange').set('Host', `${labelA}.rab.test`).set('Origin', `http://${labelA}.rab.test`).type('form').send({ token });
    expect([400, 403, 415]).toContain(form.status);
    // None of those refusals consumed it: the legitimate page still completes.
    expect((await exchange(labelA, token)).status).toBe(200);
  });

  it('ABUSE: session fixation, another user (H142 b2, SECURITY TRADE-OFF pinned): a live session of a DIFFERENT user on the target host refuses the hand-over, nothing is issued, and that session is ENDED and its cookies cleared (back to sign-in, signed out)', async () => {
    const planted = await signInDefault(b); // an attacker's own session value, or simply another account signed in there
    const plantedMe = await http().get('/rest/v1/auth/me').set('Cookie', planted);
    expect(plantedMe.status).toBe(200);
    const plantedSid = plantedMe.body.sessionId as string;
    const aSessions = async () => (await owner.query(`SELECT count(*)::int AS n FROM core.user_session WHERE user_id = $1`, [a.userId]))[0].n as number;
    const source = await signInDefault(a);
    const sourceSid = (await http().get('/rest/v1/auth/me').set('Cookie', source)).body.sessionId as string;
    const token = tokenOf((await createHandoff(source)).body.redirectUrl);
    const aBefore = await aSessions();
    const done = await exchange(labelA, token, { cookie: planted });
    expect(done.status).toBe(401);
    expect(done.body).toEqual({ code: 'LOGIN_HANDOFF_INVALID', message: 'This sign-in link has expired. Please sign in again.' });
    // No cookie for A: the only Set-Cookie headers clear the auth cookies.
    expect(sessionCookie(done)).toBe('crewflow_session=');
    expectOnlyClearedAuthCookies(done);
    // Owner H142 (b2): "refuse, issue nothing, and end the sessions the browser presented". The server cannot tell a
    // planted session from a colleague's, so it ends it either way (LD-3 SECURITY TRADE-OFF); a change here must come back
    // to the owner.
    expect((await http().get('/rest/v1/auth/me').set('Cookie', planted)).status).toBe(401);
    const [{ revoked_at: revokedAt }] = await owner.query(`SELECT revoked_at FROM core.user_session WHERE id = $1`, [plantedSid]);
    expect(revokedAt).not.toBeNull();
    // No session for the hand-over's user was created, and the token is burned.
    expect(await aSessions()).toBe(aBefore);
    const [{ consumed }] = await owner.query(`SELECT consumed_at IS NOT NULL AS consumed FROM core.login_handoff WHERE token_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')`, [token]);
    expect(consumed).toBe(true);
    // Item 16: the hand-over's source session was ended by the consume (one exchange per source session), refusal or not.
    expect((await http().get('/rest/v1/auth/me').set('Cookie', source)).status).toBe(401);
    const [ended] = await owner.query(`SELECT revoked_at, revoked_reason FROM core.user_session WHERE id = $1`, [sourceSid]);
    expect(ended.revoked_at).not.toBeNull();
    expect(ended.revoked_reason).toBe('login_handoff');
  });

  it('item 16 regression: an H142 (b2) refusal still finishes ending the consumed source session — with it the user\'s only session, their push device is deactivated and the source\'s cache entries are invalidated', async () => {
    const c = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: false, label: 'w4hc' })).managers[0]!;
    const labelC = `w4hc-${randomUUID().slice(0, 8)}`;
    await readyWorkspace(c, labelC);
    // Fixture through the real service call: end every session c has so far, so the source below is c's only session.
    await tenantContext.runInTenantContext({ organisationId: c.organisationId, workspaceId: null, userId: c.userId, role: '' }, (manager) =>
      refreshTokens.revokeAllForUser(manager, c.userId, 'test_fixture'),
    );
    const source = await signInDefault(c);
    const sourceSid = (await http().get('/rest/v1/auth/me').set('Cookie', source)).body.sessionId as string;
    const deviceId = randomUUID();
    const envelope = Buffer.concat([Buffer.from('RAB2'), Buffer.from([1]), Buffer.from('x'), Buffer.alloc(40, 7)]);
    await owner.query(`INSERT INTO core.push_device (id, organisation_id, user_id, device_id, platform, push_token_encrypted) VALUES ($1, $2, $3, $4, 'ios', $5)`, [
      deviceId,
      c.organisationId,
      c.userId,
      `pd-${deviceId}`,
      envelope,
    ]);
    const planted = await signInDefault(b); // a live session of ANOTHER user on the target host: H142 (b2) refuses
    const token = tokenOf((await createHandoff(source)).body.redirectUrl);

    const recorded: Array<{ target: unknown; reason: string }> = [];
    const previous = currentUserSessionCacheInvalidatorForTests();
    const recorder: UserSessionCacheInvalidator = {
      afterCommit: (manager, target, reason) => {
        recorded.push({ target, reason });
        previous?.afterCommit(manager, target, reason);
      },
    };
    registerUserSessionCacheInvalidator(recorder);
    const done = await (async () => {
      try {
        return await exchange(labelC, token, { cookie: planted });
      } finally {
        if (previous) registerUserSessionCacheInvalidator(previous);
        else unregisterUserSessionCacheInvalidator(recorder);
      }
    })();
    expect(done.status).toBe(401);
    expect(done.body).toEqual({ code: 'LOGIN_HANDOFF_INVALID', message: 'This sign-in link has expired. Please sign in again.' });
    expectOnlyClearedAuthCookies(done);

    const [ended] = await owner.query(`SELECT revoked_at, revoked_reason FROM core.user_session WHERE id = $1`, [sourceSid]);
    expect(ended.revoked_at).not.toBeNull();
    expect(ended.revoked_reason).toBe('login_handoff');
    const [{ live }] = await owner.query(`SELECT count(*)::int AS live FROM core.user_session WHERE user_id = $1 AND revoked_at IS NULL`, [c.userId]);
    expect(live).toBe(0);
    const [device] = await owner.query(`SELECT active, deactivated_at, deactivated_reason FROM core.push_device WHERE id = $1`, [deviceId]);
    expect(device.active).toBe(false);
    expect(device.deactivated_at).not.toBeNull();
    expect(device.deactivated_reason).toBe('session_revoked:login_handoff');
    expect(recorded).toContainEqual({ target: { kind: 'session', sessionId: sourceSid }, reason: 'login_handoff' });
    expect((await http().get('/rest/v1/auth/me').set('Cookie', source)).status).toBe(401);
  });

  it('session fixation, same user — an older session of the SAME user the target host already holds is ended; the browser gets a brand-new one', async () => {
    const older = await signInDefault(a);
    const token = tokenOf((await createHandoff(await signInDefault(a))).body.redirectUrl);
    const done = await exchange(labelA, token, { cookie: older });
    expect(done.status).toBe(200);
    const fresh = sessionCookie(done)!;
    expect(fresh).not.toBe(older);
    expect((await http().get('/rest/v1/auth/me').set('Cookie', older)).status).toBe(401);
    const me = await http().get('/rest/v1/auth/me').set('Host', `${labelA}.rab.test`).set('Cookie', fresh);
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(a.userId);
  });

  it('a DEAD session of another user (signed out) does not block the hand-over (only a live one does)', async () => {
    const dead = await signInDefault(b);
    expect((await http().post('/rest/v1/auth/logout').set('Origin', DEFAULT_ORIGIN).set('Cookie', dead).send({})).status).toBeLessThan(300);
    expect((await http().get('/rest/v1/auth/me').set('Cookie', dead)).status).toBe(401);
    const token = tokenOf((await createHandoff(await signInDefault(a))).body.redirectUrl);
    const done = await exchange(labelA, token, { cookie: dead });
    expect(done.status).toBe(200);
    const me = await http().get('/rest/v1/auth/me').set('Host', `${labelA}.rab.test`).set('Cookie', sessionCookie(done)!);
    expect(me.body.id).toBe(a.userId);
  });

  // #571 review L-1 (CF-14 on the exchange): a tossed second copy of the session cookie must not hide the real one from the
  // H142 check. Refused before consume, like the guard refuses it: the token is NOT burned (decided: nothing about the
  // hand-over is decided while the request is ambiguous; the same link still works once the browser sends one copy).
  it('ABUSE (CF-14): a duplicated session cookie name refuses the exchange with the uniform 401 before consume; the victim stays signed in', async () => {
    const victim = await signInDefault(b);
    const token = tokenOf((await createHandoff(await signInDefault(a))).body.redirectUrl);
    const tossed = `crewflow_session=${WEB_SESSION_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const done = await exchange(labelA, token, { cookie: `${tossed}; ${victim}` });
    expect(done.status).toBe(401);
    expect(done.body).toMatchObject({ code: 'LOGIN_HANDOFF_INVALID', message: 'This sign-in link has expired. Please sign in again.' });
    expect(done.headers['set-cookie']).toBeUndefined();
    const kept = await http().get('/rest/v1/auth/me').set('Cookie', victim);
    expect(kept.status).toBe(200);
    expect(kept.body.id).toBe(b.userId);
    const [{ consumed }] = await owner.query(`SELECT consumed_at IS NOT NULL AS consumed FROM core.login_handoff WHERE token_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')`, [token]);
    expect(consumed).toBe(false);
    // With a single, live other-user cookie the H142 (b2) refusal then applies (burns it and ends that session), as pinned above.
    const second = await exchange(labelA, token, { cookie: victim });
    expect(second.status).toBe(401);
    expectOnlyClearedAuthCookies(second);
    expect((await http().get('/rest/v1/auth/me').set('Cookie', victim)).status).toBe(401);
  });

  // #571 review L-2: every kind of "not live" other-user session is superseded, never blocks, and is never revived.
  describe('a session of another user that is NOT live does not block, and stays dead (not revived)', () => {
    async function sessionOf(who: TestIdentity): Promise<{ cookie: string; sid: string }> {
      const cookie = await signInDefault(who);
      const me = await http().get('/rest/v1/auth/me').set('Cookie', cookie);
      expect(me.status).toBe(200);
      expect(me.body.sessionId).toEqual(expect.any(String));
      return { cookie, sid: me.body.sessionId as string };
    }

    async function handOverPast(deadCookie: string): Promise<void> {
      expect((await http().get('/rest/v1/auth/me').set('Cookie', deadCookie)).status).toBe(401);
      const token = tokenOf((await createHandoff(await signInDefault(a))).body.redirectUrl);
      const done = await exchange(labelA, token, { cookie: deadCookie });
      expect(done.status).toBe(200);
      const me = await http().get('/rest/v1/auth/me').set('Host', `${labelA}.rab.test`).set('Cookie', sessionCookie(done)!);
      expect(me.body.id).toBe(a.userId);
      // Not revived: still refused afterwards.
      expect((await http().get('/rest/v1/auth/me').set('Cookie', deadCookie)).status).toBe(401);
    }

    it('idle-expired: the hand-over goes ahead, and the liveness read never moved its idle clock', async () => {
      const { cookie, sid } = await sessionOf(b);
      await owner.query(`UPDATE core.user_session SET last_seen_at = now() - interval '31 days', idle_expires_at = now() - interval '1 minute' WHERE id = $1`, [sid]);
      const [before] = await owner.query(`SELECT idle_expires_at FROM core.user_session WHERE id = $1`, [sid]);
      await handOverPast(cookie);
      const [after] = await owner.query(`SELECT idle_expires_at FROM core.user_session WHERE id = $1`, [sid]);
      expect(new Date(after.idle_expires_at).getTime()).toBe(new Date(before.idle_expires_at).getTime());
    });

    it('absolutely expired (created expired, as bug-001-one-address does: the deadline is immutable): the hand-over goes ahead', async () => {
      const { sid } = await sessionOf(b);
      const id = randomUUID();
      const raw = `${WEB_SESSION_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      const absolute = `now() - interval '1 minute'`;
      await owner.query(
        `INSERT INTO core.user_session (id, organisation_id, user_id, workspace_id, application_target, user_agent, created_at, last_seen_at, idle_expires_at, absolute_expires_at, security_version, web_session_token_hash, auth_provider)
           SELECT $2, organisation_id, user_id, workspace_id, application_target, user_agent, now() - interval '181 days', now(), NULL, ${absolute}, security_version, $3, auth_provider
           FROM core.user_session WHERE id = $1`,
        [sid, id, createHash('sha256').update(raw).digest('hex')],
      );
      await owner.query(
        `INSERT INTO core.refresh_token (id, organisation_id, user_id, token_hash, application_target, family_id, created_at, expires_at, family_expires_at)
           SELECT gen_random_uuid(), organisation_id, user_id, $2, application_target, id, created_at, LEAST(now() + interval '1 hour', absolute_expires_at), absolute_expires_at
           FROM core.user_session WHERE id = $1`,
        [id, randomBytes(32).toString('hex')],
      );
      await handOverPast(`crewflow_session=${raw}`);
    });

    it('revoked by an admin password reset (every family of the user ended, the real service call): the hand-over goes ahead', async () => {
      const { cookie } = await sessionOf(b);
      await tenantContext.runInTenantContext({ organisationId: b.organisationId, workspaceId: null, userId: b.userId, role: '' }, (manager) =>
        refreshTokens.revokeAllForUser(manager, b.userId, 'admin_password_reset'),
      );
      await handOverPast(cookie);
    });
  });

  it('no handoff when it does not apply: already on the own workspace host, no workspace (platform admin), Bearer mobile credential', async () => {
    const onOwn = await http().post('/rest/v1/auth/login').set('Host', `${labelA}.rab.test`).set('Origin', `http://${labelA}.rab.test`).send({ email: a.email, password: a.password });
    expect(onOwn.status).toBe(200);
    const ownCookie = sessionCookie(onOwn)!;
    const stay = await http().post('/rest/v1/auth/login-handoff').set('Host', `${labelA}.rab.test`).set('Origin', `http://${labelA}.rab.test`).set('Cookie', ownCookie).send({});
    expect(stay.status).toBe(200);
    expect(stay.body.redirectUrl).toBeNull();

    const admin = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: false, firstIsPlatformAdmin: true, label: 'w4hadm' })).managers[0]!;
    const adminStay = await createHandoff(await signInDefault(admin));
    expect(adminStay.status).toBe(200);
    expect(adminStay.body.redirectUrl).toBeNull();

    const mobile = await http().post('/rest/v1/auth/login').set('x-client-platform', 'mobile').send({ email: a.email, password: a.password, applicationTarget: 'staff_app' });
    expect(mobile.status).toBe(200);
    const fromMobile = await http().post('/rest/v1/auth/login-handoff').set('Authorization', `Bearer ${mobile.body.accessToken}`).send({});
    expect(fromMobile.status).toBe(403);
  });

  // Item 16 (owner approval 2 Jan 05:30): one stolen source session must never become several live sessions. Five
  // hand-overs (the per-user live cap) minted from ONE session, exchanged in parallel: exactly one wins, because
  // core.login_handoff_consume ends the source session in the transaction that burns the token
  // (LoginHandoffSingleExchange1786725160000).
  describe('ABUSE (item 16): parallel exchanges of hand-overs minted from one source session', () => {
    const UNIFORM = { code: 'LOGIN_HANDOFF_INVALID', message: 'This sign-in link has expired. Please sign in again.' };
    const sha256 = (token: string) => createHash('sha256').update(token).digest('hex');
    const sessionsOf = async (userId: string) => (await owner.query(`SELECT count(*)::int AS n FROM core.user_session WHERE user_id = $1`, [userId]))[0].n as number;

    async function fiveFromOneSession(): Promise<{ source: string; sid: string; tokens: string[] }> {
      const source = await signInDefault(a);
      const me = await http().get('/rest/v1/auth/me').set('Cookie', source);
      expect(me.status).toBe(200);
      const tokens: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const created = await createHandoff(source);
        expect(created.status).toBe(200);
        tokens.push(tokenOf(created.body.redirectUrl));
      }
      return { source, sid: me.body.sessionId as string, tokens };
    }

    async function expectSourceEnded(sid: string): Promise<void> {
      const [session] = await owner.query(`SELECT revoked_at, revoked_reason FROM core.user_session WHERE id = $1`, [sid]);
      expect(session.revoked_at).not.toBeNull();
      expect(session.revoked_reason).toBe('login_handoff');
      const [{ live }] = await owner.query(`SELECT count(*)::int AS live FROM core.refresh_token WHERE family_id = $1 AND revoked_at IS NULL`, [sid]);
      expect(live).toBe(0);
    }

    async function expectAllBurned(tokens: string[]): Promise<void> {
      const [{ n }] = await owner.query(`SELECT count(*)::int AS n FROM core.login_handoff WHERE token_hash = ANY($1::text[]) AND consumed_at IS NOT NULL`, [tokens.map(sha256)]);
      expect(n).toBe(tokens.length);
    }

    it('over HTTP: exactly one exchange issues a session; the source is ended; the other four get the uniform refusal and no cookie', async () => {
      const { source, sid, tokens } = await fiveFromOneSession();
      const before = await sessionsOf(a.userId);
      const results = await Promise.all(tokens.map((token) => exchange(labelA, token)));
      const won = results.filter((r) => r.status === 200);
      const lost = results.filter((r) => r.status !== 200);
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(4);
      for (const r of lost) {
        expect(r.status).toBe(401);
        expect(r.body).toEqual(UNIFORM);
        expect(r.headers['set-cookie']).toBeUndefined();
      }
      expect(await sessionsOf(a.userId)).toBe(before + 1);
      await expectSourceEnded(sid);
      await expectAllBurned(tokens);
      expect((await http().get('/rest/v1/auth/me').set('Cookie', source)).status).toBe(401);
      const me = await http().get('/rest/v1/auth/me').set('Host', `${labelA}.rab.test`).set('Cookie', sessionCookie(won[0]!)!);
      expect(me.status).toBe(200);
      expect(me.body.id).toBe(a.userId);
    });

    it('in the database, as the runtime role: five consumes held in flight behind the source session row lock → exactly one row back', async () => {
      const { sid, tokens } = await fiveFromOneSession();
      // No tenant context bound: the runtime role sees none of the rows involved (FORCE RLS; on core.login_handoff the
      // separated runtime role holds no privilege at all, so the read is refused outright). Only the definer reaches them.
      const rowsWithoutContext = async (table: string): Promise<number> => {
        try {
          return (await runtime.query(`SELECT count(id)::int AS n FROM core.${table}`))[0].n as number;
        } catch (error) {
          if (/permission denied/.test(String((error as Error).message))) return 0;
          throw error;
        }
      };
      for (const t of ['login_handoff', 'user_session', 'refresh_token']) expect(await rowsWithoutContext(t)).toBe(0);
      // Test-only fixture statement (admin connection): hold the source session row, so all five consumes are in flight
      // together (one waits for this lock, the other four for the first one's refresh-token row locks).
      const hold = owner.createQueryRunner();
      await hold.connect();
      let results: Array<Array<{ user_id: string; source_session_id: string }>> = [];
      try {
        await hold.startTransaction();
        await hold.query(`SELECT id FROM core.user_session WHERE id = $1 FOR UPDATE`, [sid]);
        const inFlight = Promise.all(tokens.map((token) => runtime.query(`SELECT * FROM core.login_handoff_consume($1::text, $2::text)`, [sha256(token), labelA])));
        let waiting = 0;
        for (let i = 0; i < 100 && waiting < 5; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          waiting = (await owner.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%core.login_handoff_consume(%'`))[0].n;
        }
        expect(waiting).toBe(5);
        await hold.commitTransaction();
        results = await inFlight;
      } finally {
        if (hold.isTransactionActive) await hold.rollbackTransaction();
        await hold.release();
      }
      const rows = results.flat();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ user_id: a.userId, source_session_id: sid });
      expect(results.filter((r) => r.length === 0)).toHaveLength(4);
      await expectSourceEnded(sid);
      await expectAllBurned(tokens);
    });

    it('the function kept its owner, SECURITY DEFINER, search_path and grants (no PUBLIC EXECUTE)', async () => {
      const [fn] = await owner.query(
        `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, array_to_string(p.proconfig, ';') AS config,
                has_function_privilege('crewflow_app', p.oid, 'EXECUTE') AS app,
                (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS public_execute
           FROM pg_proc p WHERE p.oid = 'core.login_handoff_consume(text, text)'::regprocedure`,
      );
      expect(fn).toEqual({ owner: 'rab_secure_owner', definer: true, config: 'search_path=pg_catalog, pg_temp', app: true, public_execute: false });
    });
  });

  it('ABUSE: flooding — at most 5 live handoffs per user (6th → 429), no unbounded token minting', async () => {
    const cookie = await signInDefault(b);
    for (let i = 0; i < 5; i += 1) expect((await createHandoff(cookie)).status).toBe(200);
    const sixth = await createHandoff(cookie);
    expect(sixth.status).toBe(429);
    expect(sixth.body.code).toBe('LOGIN_HANDOFF_RATE_LIMITED');
  });

  it('ABUSE: a handoff dies with its source session (logout) and with an account change (security version)', async () => {
    const source = await signInDefault(a);
    const token = tokenOf((await createHandoff(source)).body.redirectUrl);
    expect((await http().post('/rest/v1/auth/logout').set('Origin', DEFAULT_ORIGIN).set('Cookie', source).send({})).status).toBe(204);
    expect((await exchange(labelA, token)).status).toBe(401);

    const token2 = tokenOf((await createHandoff(await signInDefault(a))).body.redirectUrl);
    await owner.query(`UPDATE core."user" SET security_version = security_version + 1 WHERE id = $1`, [a.userId]);
    expect((await exchange(labelA, token2)).status).toBe(401);
  });
});
