/**
 * R1 (audit 2026-12-19 §4), through the whole app: real PostgreSQL, real Redis, RLS on, the real guard, a real booted
 * app on an ephemeral port. The gateway's subscriber connection is killed on the Redis server (CLIENT KILL TYPE
 * pubsub: what a Redis restart, failover or network drop looks like to it). Proves:
 *  - every open stream is closed promptly (the client sees its response end, so it reconnects and resyncs);
 *  - a session revoked while the link was down can never resume: its reconnect is a new request and gets 401;
 *  - the closed streams receive nothing afterwards, and a fresh stream after recovery receives events again.
 *
 * CLIENT KILL: the app user may not run it. In ci-worker's restricted-redis-acl job it goes through
 * TEST_REDIS_ADMIN_URL, the CI-only `citest` user (owner decision 2026-12-22, H3 (b)); everywhere else it is REDIS_URL.
 *
 * `REALTIME_ENABLED` is set BEFORE ANY import (see realtime-gateway.integration.spec.ts for why that is load-bearing).
 */
process.env.REALTIME_ENABLED = 'true';
process.env.REALTIME_HEARTBEAT_INTERVAL_MS = '5000';
process.env.REALTIME_MAX_CONNECTIONS_PER_USER = '2';

import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import { DataSource } from 'typeorm';
import Redis from 'ioredis';

import { AppModule } from '../../app.module';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { RefreshTokenService } from '../../engine/core-modules/auth/token/services/refresh-token.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { RealtimeConnectionRegistryService } from '../../engine/core-modules/realtime/realtime-connection-registry.service';
import { RealtimeGatewaySubscriberProvider } from '../../engine/core-modules/realtime/realtime-gateway-subscriber.provider';
import { realtimeUserChannel, REALTIME_ENVELOPE_SCHEMA_VERSION } from '../../engine/core-modules/realtime/realtime-envelope';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentityFactory } from './helpers/test-identities';
import { testRedisAdminUrl } from './helpers/test-redis';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(120_000);

interface SseStream {
  eventIds: string[];
  comments: string[];
  statusCode: () => number | undefined;
  endedAt: () => number | undefined;
  close: () => void;
}

/** A minimal raw SSE reader (see realtime-gateway.integration.spec.ts for the full one): event ids and comment lines. */
function connectSse(baseUrl: string, headers: Record<string, string>): SseStream {
  const eventIds: string[] = [];
  const comments: string[] = [];
  let statusCode: number | undefined;
  let endedAt: number | undefined;
  let buffer = '';
  const req = http.request(new URL('/rest/v1/realtime/stream', baseUrl), { method: 'GET', headers }, (res) => {
    statusCode = res.statusCode;
    res.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith(':')) comments.push(line.slice(1).trim());
          else if (line.startsWith('id:')) eventIds.push(line.slice(3).trim());
        }
      }
    });
    res.on('end', () => (endedAt ??= Date.now()));
    res.on('close', () => (endedAt ??= Date.now()));
  });
  req.on('error', () => (endedAt ??= Date.now()));
  req.end();
  return { eventIds, comments, statusCode: () => statusCode, endedAt: () => endedAt, close: () => req.destroy() };
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function extractCookie(setCookieHeaders: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : setCookieHeaders ? [setCookieHeaders] : [];
  const header = list.find((h) => h.startsWith(`${name}=`));
  if (!header) throw new Error(`${name} cookie not found in Set-Cookie headers`);
  return header.split(';')[0]!;
}

describeIfDb('realtime gateway — R1: the subscriber loses its Redis link (integration)', () => {
  let app: INestApplication;
  let baseUrl: string;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let redisProvider: AuthCacheRedisClientProvider;
  let refreshTokenService: RefreshTokenService;
  let registry: RealtimeConnectionRegistryService;
  let gatewaySubscriber: RealtimeGatewaySubscriberProvider;
  let factory: TestIdentityFactory;
  let nodeEnv: string;
  let redisAdmin: Redis;
  const streams: SseStream[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    await app.listen(0);
    baseUrl = await app.getUrl();

    const dataSource = app.get(DataSource);
    tenantContext = app.get(TenantContextService);
    redisProvider = app.get(AuthCacheRedisClientProvider);
    refreshTokenService = app.get(RefreshTokenService);
    registry = app.get(RealtimeConnectionRegistryService);
    gatewaySubscriber = app.get(RealtimeGatewaySubscriberProvider);
    nodeEnv = app.get(EnvironmentService).get('NODE_ENV');
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: app.get(PasswordHashingService) });
    redisAdmin = new Redis(process.env.TEST_REDIS_ADMIN_URL ? testRedisAdminUrl() : process.env.REDIS_URL!);
    redisAdmin.on('error', () => undefined);
  });

  afterAll(async () => {
    for (const s of streams) s.close();
    redisAdmin?.disconnect();
    if (app) await app.close();
    if (adminDataSource?.isInitialized) await adminDataSource.destroy();
  });

  const open = (headers: Record<string, string>): SseStream => {
    const stream = connectSse(baseUrl, headers);
    streams.push(stream);
    return stream;
  };

  const publishTo = async (identity: { userId: string; organisationId: string; workspaceId: string | null }): Promise<string> => {
    const eventId = randomUUID();
    const envelope = {
      version: REALTIME_ENVELOPE_SCHEMA_VERSION,
      eventId,
      type: 'offer.sent',
      organisationId: identity.organisationId,
      workspaceId: identity.workspaceId,
      targetUserId: identity.userId,
      entityId: randomUUID(),
      occurredAt: new Date().toISOString(),
    };
    await redisProvider.client.publish(realtimeUserChannel(nodeEnv, identity.userId), JSON.stringify(envelope));
    return eventId;
  };

  it('open streams close promptly; a session revoked meanwhile gets 401 on reconnect; a live session reconnects and receives events again', async () => {
    const org = await factory.createOrganisation();
    const revokedManager = await factory.createInternalManager(org, { label: 'rtr1-revoked' });
    const liveManager = await factory.createInternalManager(org, { label: 'rtr1-live' });
    const loginRes = await factory.loginRaw(revokedManager, { applicationTarget: 'manager_web' });
    const cookie = extractCookie(loginRes.headers['set-cookie'], 'crewflow_session');
    const token = await factory.login(liveManager);

    await waitFor(() => gatewaySubscriber.subscriber.linkUp, 10_000, 'the gateway subscriber link');
    const cookieStream = open({ Cookie: cookie });
    const bearerStream = open({ Authorization: `Bearer ${token}` });
    await waitFor(() => cookieStream.comments.includes('connected') && bearerStream.comments.includes('connected'), 10_000, 'both streams connected');
    const firstId = await publishTo(revokedManager);
    await waitFor(() => cookieStream.eventIds.length === 1, 5000, 'the first event');
    expect(cookieStream.eventIds).toEqual([firstId]);
    const before = registry.size;

    const killedAt = Date.now();
    await redisAdmin.client('KILL', 'TYPE', 'pubsub');
    // The session is revoked while the gateway is (or has just been) without its Redis link.
    await tenantContext.runInTenantContext({ organisationId: revokedManager.organisationId, workspaceId: revokedManager.workspaceId, userId: revokedManager.userId, role: '' }, (m) =>
      refreshTokenService.revokeAllForUser(m, revokedManager.userId, 'test_r1_revoked_during_outage'),
    );

    // Closed promptly: within seconds of the kill, never left open until a heartbeat or a client watchdog.
    await waitFor(() => cookieStream.endedAt() !== undefined && bearerStream.endedAt() !== undefined, 3000, 'both streams to end after the kill');
    expect(cookieStream.endedAt()! - killedAt).toBeLessThan(3000);
    expect(registry.size).toBe(before - 2);

    await waitFor(() => gatewaySubscriber.subscriber.linkUp, 15_000, 'the link to come back');

    // The revoked session's reconnect is a brand-new request through the guard: refused, no stream.
    const revokedRetry = open({ Cookie: cookie });
    await waitFor(() => revokedRetry.statusCode() !== undefined, 5000, 'the revoked reconnect to be answered');
    expect(revokedRetry.statusCode()).toBe(401);
    await publishTo(revokedManager);
    await new Promise((r) => setTimeout(r, 300));
    expect(cookieStream.eventIds).toEqual([firstId]);
    expect(revokedRetry.eventIds).toEqual([]);

    // The live session reconnects and receives what is published from now on.
    const bearerRetry = open({ Authorization: `Bearer ${token}` });
    await waitFor(() => bearerRetry.comments.includes('connected'), 10_000, 'the live reconnect to be connected');
    expect(bearerRetry.statusCode()).toBe(200);
    const laterId = await publishTo(liveManager);
    await waitFor(() => bearerRetry.eventIds.length === 1, 5000, 'the event on the reconnected stream');
    expect(bearerRetry.eventIds).toEqual([laterId]);
    expect(bearerStream.eventIds).toEqual([]);
  });
});
