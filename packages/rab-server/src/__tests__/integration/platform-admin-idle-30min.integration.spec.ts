/**
 * The real-time gateway must be ON for the SSE half (heartbeat 5 s, the class's own @Min floor). Set BEFORE any import:
 * ConfigModule validates the environment when it is first loaded (same convention as realtime-gateway.integration.spec.ts).
 * NOTIFICATION_UNREAD_CACHE_ENABLED is deliberately left unset here: the default (on since 1 Jan 2027) is what production runs.
 */
process.env.REALTIME_ENABLED = 'true';
process.env.REALTIME_HEARTBEAT_INTERVAL_MS = '5000';

import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'node:http';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { authCookieModeFromEnv, authCookieName } from '../../engine/core-modules/auth/constants/auth-cookie-policy';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { SessionValidityService } from '../../engine/core-modules/auth/services/session-validity.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Owner pre-merge condition (2) for PR #439 (SQL-REVIEW-DB-PRS.md §85.8, OWNER-DECISIONS-2026-12-19): background polls,
 * 304 replies, SSE heartbeats and automatic token refreshes must not move `core.user_session.idle_expires_at`; tested for
 * a platform administrator on each client, with the exact headers that client sends. Owner 2026-12-26 (sessions like
 * Twenty, ADMIN-SIGNIN-LIKE-TWENTY.md row 7): the administrator's idle limit is now the same 30 DAYS as everyone's (it was
 * a 30-minute class); the file keeps its name so CI history lines up. The rule under test is unchanged:
 *   - web (rab-front): cookie session, `X-Application-Target: manager_web`, `X-Crewflow-Expected-Session-Id`, Origin;
 *     every automatic request (owner I1: polls whatever the input timing, catch-ups, the automatic identity re-check and
 *     token refresh) and every SSE connect carry `X-Crewflow-Background: 1` (shared/lib/user-activity.ts,
 *     shared/lib/automatic-queries.ts, shared/lib/realtime-client.ts); the browser's HTTP cache sends `If-None-Match`
 *     (the 304 path);
 *   - Flutter (rab-mobile): Bearer, `X-Client-Platform: mobile`, `X-Client-Capabilities: mfa-verify`, body refresh token;
 *     timer polls and the stream carry the marker (core/api/api_client.dart);
 *   - Swift (rab-iphone): the same mobile headers plus `Accept: application/json`; `.backgroundPoll` and the stream carry
 *     the marker (Core/Networking/APIClient.swift). Neither mobile client sends `If-None-Match` today (Swift disables its
 *     URL cache, Flutter's http client has none); the 304 is exercised with their headers anyway, as a future client would.
 * A platform administrator signing in from a mobile app lands on `staff_app`; the same 30-day limit applies there.
 *
 * Not vacuous: the bump only runs when `last_seen_at` is older than LAST_SEEN_BUMP_THRESHOLD (5 minutes), so the session is
 * aged to "last seen 10 minutes ago, 20 days left" first, and the SAME aged session is then extended by one real user
 * action (back to the full 30 days). "30 idle days later" moves the session's own timestamps back instead of waiting (the
 * existing controlled-clock idiom: idle_expires_at is the column every check reads).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const ORIGIN = 'http://localhost:5173';
const IDLE_WINDOW_S = 30 * 24 * 60 * 60;

type ClientName = 'web' | 'flutter' | 'swift';

interface ClientSession {
  sid: string;
  /** Headers this client sends on an ordinary API request; `background` adds the client's own poll marker. */
  headers(background: boolean): Record<string, string>;
  /** Headers this client sends when it opens the SSE stream (always marked background, in all three clients). */
  streamHeaders(): Record<string, string>;
  /** The client's automatic token refresh; returns the HTTP status. */
  refresh(): Promise<number>;
}

interface Stream {
  status: number;
  close: () => void;
}

function sidOf(accessToken: string): string {
  return (JSON.parse(Buffer.from(accessToken.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
}

function setCookieValue(res: request.Response, name: string): string | undefined {
  const raw = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  const line = raw.find((c) => c.startsWith(`${name}=`));
  return line ? decodeURIComponent(line.split(';')[0]!.slice(name.length + 1)) : undefined;
}

describeIfDb('platform admin 30-day idle (same as everyone): polls, 304s, SSE heartbeats and token refreshes never extend idle_expires_at', () => {
  jest.setTimeout(240_000);

  let app: INestApplication;
  let baseUrl: string;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let sessionValidity: SessionValidityService;
  let sessionCookie: string;
  let refreshCookie: string;
  let org: { id: string };
  const streams: Stream[] = [];
  const http_ = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    await app.listen(0); // a real port: the SSE stream is read with a raw http client
    baseUrl = await app.getUrl();
    owner = createAdminDataSource();
    await owner.initialize();
    sessionValidity = app.get(SessionValidityService);
    const mode = authCookieModeFromEnv(app.get(EnvironmentService));
    sessionCookie = authCookieName('session', mode);
    refreshCookie = authCookieName('refresh', mode);
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    org = await factory.createOrganisation('pa-idle-30');
  });

  afterEach(() => {
    while (streams.length) streams.pop()!.close();
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
  });

  // ---------------------------------------------------------------------------------------------------- the three clients

  async function signIn(client: ClientName, admin: TestIdentity): Promise<ClientSession> {
    if (client === 'web') {
      const res = await factory.loginRaw(admin, { applicationTarget: 'manager_web' });
      expect(res.status).toBe(200);
      let session = setCookieValue(res, sessionCookie);
      let refreshToken = setCookieValue(res, refreshCookie);
      expect({ session: !!session, refresh: !!refreshToken }).toEqual({ session: true, refresh: true });
      const sid = sidOf(res.body.accessToken as string);
      const base = (): Record<string, string> => ({
        Cookie: `${sessionCookie}=${session}`,
        'X-Application-Target': 'manager_web',
        'X-Crewflow-Expected-Session-Id': sid,
        Origin: ORIGIN,
      });
      return {
        sid,
        headers: (background) => ({ ...base(), ...(background ? { 'X-Crewflow-Background': '1' } : {}) }),
        streamHeaders: () => ({ ...base(), Accept: 'text/event-stream', 'X-Crewflow-Background': '1' }),
        refresh: async () => {
          // shared/api.ts refreshAccessToken: the refresh cookie only, withCredentials, X-Application-Target, and (I1) the
          // background marker when the refresh is automatic (behind a marked request's 401).
          const r = await http_()
            .post('/rest/v1/auth/refresh')
            .set('Origin', ORIGIN)
            .set('X-Application-Target', 'manager_web')
            .set('X-Crewflow-Background', '1')
            .set('Cookie', [`${refreshCookie}=${refreshToken}`]);
          refreshToken = setCookieValue(r, refreshCookie) ?? refreshToken;
          session = setCookieValue(r, sessionCookie) || session;
          return r.status;
        },
      };
    }

    const mobile: Record<string, string> = { 'X-Client-Platform': 'mobile', 'X-Client-Capabilities': 'mfa-verify' };
    if (client === 'swift') mobile.Accept = 'application/json';
    // Neither app sends an applicationTarget: the server derives it from the account's roles (staff_app here).
    const res = await http_().post('/rest/v1/auth/login').set(mobile).send({ email: admin.email, password: admin.password });
    expect(res.status).toBe(200);
    let accessToken = res.body.accessToken as string;
    let refreshToken = res.body.refreshToken as string;
    expect({ access: typeof accessToken, refresh: typeof refreshToken }).toEqual({ access: 'string', refresh: 'string' });
    return {
      sid: sidOf(accessToken),
      headers: (background) => ({ ...mobile, Authorization: `Bearer ${accessToken}`, ...(background ? { 'X-Crewflow-Background': '1' } : {}) }),
      streamHeaders: () => ({
        'X-Client-Platform': 'mobile',
        'X-Client-Capabilities': 'mfa-verify',
        Authorization: `Bearer ${accessToken}`,
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
        'X-Crewflow-Background': '1',
      }),
      refresh: async () => {
        const r = await http_().post('/rest/v1/auth/refresh').set(mobile).send({ refreshToken });
        if (r.status === 200) {
          accessToken = r.body.accessToken as string;
          refreshToken = r.body.refreshToken as string;
        }
        return r.status;
      },
    };
  }

  // ---------------------------------------------------------------------------------------------------------- helpers

  const sessionRow = async (sid: string) =>
    ((await owner.query(
      `SELECT application_target, last_seen_at, idle_expires_at, extract(epoch FROM idle_expires_at - now())::float8 AS idle_left_s
         FROM core.user_session WHERE id = $1`,
      [sid],
    )) as Array<{ application_target: string; last_seen_at: Date; idle_expires_at: Date; idle_left_s: number }>)[0]!;
  const idleOf = async (sid: string) => {
    const row = await sessionRow(sid);
    return { idle: new Date(row.idle_expires_at).getTime(), lastSeen: new Date(row.last_seen_at).getTime() };
  };
  /** Last real activity 10 minutes ago (past the 5-minute bump threshold), 20 of the 30 days left. */
  const age = (sid: string) =>
    owner.query(`UPDATE core.user_session SET last_seen_at = now() - interval '10 minutes', idle_expires_at = now() + interval '20 days' WHERE id = $1`, [sid]);
  /** The clock moves on 30 days and 1 second with no real activity. */
  const idleWindowPasses = (sid: string) =>
    owner.query(
      `UPDATE core.user_session SET last_seen_at = last_seen_at - interval '30 days 1 second', idle_expires_at = idle_expires_at - interval '30 days 1 second' WHERE id = $1`,
      [sid],
    );

  function openStream(headers: Record<string, string>): Promise<Stream> {
    return new Promise((resolve, reject) => {
      const req = http.request(new URL('/rest/v1/realtime/stream', baseUrl), { method: 'GET', headers }, (res) => {
        res.on('data', () => undefined);
        res.on('error', () => undefined);
        const stream = { status: res.statusCode ?? 0, close: () => req.destroy() };
        streams.push(stream);
        resolve(stream);
      });
      req.on('error', reject);
      req.end();
    });
  }

  async function until(condition: () => boolean, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  // ------------------------------------------------------------------------------------------------------------ test

  it.each<[ClientName, string]>([
    ['web', 'manager_web'],
    ['flutter', 'staff_app'],
    ['swift', 'staff_app'],
  ])(
    '%s client (%s): background polls, 304 replies, an SSE heartbeat and a token refresh leave idle_expires_at alone; one real action slides it back to 30 days; 30 idle days later every request is refused',
    async (client, target) => {
      const admin = await factory.createInternalManager(org, { label: `pa-idle-${client}`, platformAdmin: true });
      const session = await signIn(client, admin);
      const { sid } = session;

      // The same 30-day idle limit as everyone, from the first second, whatever the target.
      const created = await sessionRow(sid);
      expect(created.application_target).toBe(target);
      expect(created.idle_left_s).toBeGreaterThan(IDLE_WINDOW_S - 120);
      expect(created.idle_left_s).toBeLessThanOrEqual(IDLE_WINDOW_S + 5);

      await age(sid);
      const before = await idleOf(sid);
      const unchanged = async (step: string) => expect({ step, ...(await idleOf(sid)) }).toEqual({ step, ...before });

      // 1. Background polls (the badge and the inbox list), as each client marks them.
      const count = await http_().get('/rest/v1/notifications/unread-count').set(session.headers(true));
      const list = await http_().get('/rest/v1/notifications').set(session.headers(true));
      expect([count.status, list.status]).toEqual([200, 200]);
      expect(count.headers.etag).toEqual(expect.any(String));
      expect(list.headers.etag).toEqual(expect.any(String));
      await unchanged('background polls');

      // 2. 304 replies to the same background polls revalidating their tags.
      const count304 = await http_().get('/rest/v1/notifications/unread-count').set(session.headers(true)).set('If-None-Match', count.headers.etag!);
      const list304 = await http_().get('/rest/v1/notifications').set(session.headers(true)).set('If-None-Match', list.headers.etag!);
      expect([count304.status, list304.status]).toEqual([304, 304]);
      await unchanged('304 replies');

      // 3. The SSE stream: its connect (marked background by every client) and at least one heartbeat tick.
      const heartbeat = jest.spyOn(sessionValidity, 'assertActiveReadOnly');
      const stream = await openStream(session.streamHeaders());
      expect(stream.status).toBe(200);
      await until(() => heartbeat.mock.calls.some(([, params]) => params.sid === sid), 12_000);
      await new Promise((r) => setTimeout(r, 200)); // let that heartbeat's transaction finish
      stream.close();
      await unchanged('SSE connect + heartbeat');

      // 4. The automatic token refresh (a renewal since A10: same refresh token), then a background poll on it.
      expect(await session.refresh()).toBe(200);
      expect((await http_().get('/rest/v1/notifications/unread-count').set(session.headers(true))).status).toBe(200);
      await unchanged('token refresh');

      // Control: the SAME aged session is extended by one real user action, back to the full 30 days.
      expect((await http_().post('/rest/v1/notifications/read-all').set(session.headers(false))).status).toBe(204);
      const acted = await sessionRow(sid);
      expect(new Date(acted.idle_expires_at).getTime()).toBeGreaterThan(before.idle);
      expect(acted.idle_left_s).toBeGreaterThan(IDLE_WINDOW_S - 60);
      expect(acted.idle_left_s).toBeLessThanOrEqual(IDLE_WINDOW_S + 5);

      // 5. Thirty idle days later: refused everywhere, the background marker included, and nothing revives it.
      await idleWindowPasses(sid);
      const expired = await idleOf(sid);
      const statuses = {
        backgroundPoll: (await http_().get('/rest/v1/notifications/unread-count').set(session.headers(true))).status,
        revalidation: (await http_().get('/rest/v1/notifications').set(session.headers(true)).set('If-None-Match', list.headers.etag!)).status,
        userAction: (await http_().post('/rest/v1/notifications/read-all').set(session.headers(false))).status,
        stream: (await openStream(session.streamHeaders())).status,
        refresh: await session.refresh(),
      };
      expect(statuses).toEqual({ backgroundPoll: 401, revalidation: 401, userAction: 401, stream: 401, refresh: 401 });
      expect(await idleOf(sid)).toEqual(expired);
      expect(expired.idle).toBeLessThan(Date.now());
    },
  );
});
