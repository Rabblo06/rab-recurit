import { HttpException, HttpStatus, MessageEvent } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { Subscription } from 'rxjs';

import { testRedisAdminUrl } from '../../../__tests__/integration/helpers/test-redis';
import { AuthCacheRedisClientProvider } from '../auth/services/auth-cache-redis-client.provider';
import { SecurityVersionVector } from '../auth/services/security-version.service';
import { EnvironmentService } from '../environment/environment.service';
import { RealtimeConnectionRegistryService } from './realtime-connection-registry.service';
import { realtimeUserChannel, REALTIME_ENVELOPE_SCHEMA_VERSION } from './realtime-envelope';
import { RealtimeGatewayController } from './realtime-gateway.controller';
import { RealtimeGatewaySubscriberProvider } from './realtime-gateway-subscriber.provider';

/**
 * R1 (audit 2026-12-19 §4) against a REAL Redis (REDIS_URL / TEST_REDIS_URL): the gateway's ONE shared subscriber loses
 * its connection to a server-side CLIENT KILL, exactly what a Redis restart, failover or network drop looks like to it.
 * The gateway controller and the subscriber are the real classes; only the PostgreSQL-backed security checks are stubs
 * (the whole-app version, with a real session revoked during the outage, is realtime-redis-link-loss.integration.spec.ts).
 *
 * CLIENT KILL: the app user may not run it. In ci-worker's restricted-redis-acl job it goes through TEST_REDIS_ADMIN_URL,
 * the CI-only `citest` user (owner decision 2026-12-22, H3 (b)); everywhere else it is this suite's own Redis.
 */
const REDIS_URL = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL;
const describeIfRedis = REDIS_URL ? describe : describe.skip;
jest.setTimeout(30_000);

// Below the class's @Min(5_000): this stub EnvironmentService is never validated, and a short heartbeat keeps the suite fast.
const HEARTBEAT_MS = 300;
const VECTOR: SecurityVersionVector = { sessionVersion: 1, userVersion: 1, rolePermissionVersion: 1, workspaceMembershipVersion: 1, platformAdminVersion: 1, organisationVersion: 1, permissionOverrideFingerprint: '0-0', roleWideCatalogueFingerprint: '0-0' };

function envFor(overrides: Record<string, unknown> = {}): EnvironmentService {
  const values: Record<string, unknown> = {
    NODE_ENV: 'test',
    REDIS_URL,
    REALTIME_ENABLED: true,
    REALTIME_HEARTBEAT_INTERVAL_MS: HEARTBEAT_MS,
    REALTIME_MAX_CONNECTIONS_PER_USER: 5,
    REALTIME_MAX_CONNECTIONS_PER_INSTANCE: 100,
    REALTIME_MAX_CONNECTIONS_PER_ORGANISATION: 100,
    ...overrides,
  };
  return { get: (key: string) => values[key] } as unknown as EnvironmentService;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor: timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

interface OpenStream {
  events: string[];
  comments: string[];
  isComplete: () => boolean;
  completedAt: () => number | undefined;
  subscription: Subscription;
}

describeIfRedis('RealtimeGatewayController + RealtimeSubscriber (real Redis) — R1 link loss', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const organisationId = randomUUID();

  const make = (overrides: Record<string, unknown> = {}) => {
    const env = envFor(overrides);
    const redis = new AuthCacheRedisClientProvider(env);
    const gatewaySubscriber = new RealtimeGatewaySubscriberProvider(redis);
    const registry = new RealtimeConnectionRegistryService();
    const session = { revoked: false };
    const sessionValidity = {
      assertActiveReadOnly: jest.fn(async () => {
        if (session.revoked) throw new Error('session is no longer active');
      }),
    };
    const controller = new RealtimeGatewayController(
      env,
      { runInTenantContext: async (_ctx: unknown, fn: (m: unknown) => unknown) => fn({}) } as never,
      { readVector: async () => VECTOR } as never,
      sessionValidity as never,
      {} as never,
      registry,
      gatewaySubscriber,
    );
    cleanups.push(async () => {
      await gatewaySubscriber.onModuleDestroy();
      await redis.onModuleDestroy();
    });
    return { controller, registry, subscriber: gatewaySubscriber.subscriber, session };
  };

  const raw = (url: string): Redis => {
    const client = new Redis(url);
    client.on('error', () => undefined);
    cleanups.push(() => client.disconnect());
    return client;
  };

  const requestFor = (userId: string) => {
    const headers: Record<string, string> = {};
    return {
      authContext: { userId, organisationId, workspaceId: null, sessionId: randomUUID(), role: '' },
      cookies: {},
      headers: {},
      res: { setHeader: (name: string, value: string) => (headers[name.toLowerCase()] = value) },
      sentHeaders: headers,
    } as never as Parameters<RealtimeGatewayController['stream']>[0] & { sentHeaders: Record<string, string> };
  };

  const open = (controller: RealtimeGatewayController, userId: string): OpenStream => {
    const events: string[] = [];
    const comments: string[] = [];
    let completedAt: number | undefined;
    const subscription = controller.stream(requestFor(userId)).subscribe({
      next: (m: MessageEvent) => {
        if (m.id) events.push(String(m.id));
        else if (typeof (m as { comment?: string }).comment === 'string') comments.push((m as { comment: string }).comment);
      },
      complete: () => (completedAt = Date.now()),
    });
    cleanups.push(() => subscription.unsubscribe());
    return { events, comments, isComplete: () => completedAt !== undefined, completedAt: () => completedAt, subscription };
  };

  const envelopeFor = (userId: string) => ({
    version: REALTIME_ENVELOPE_SCHEMA_VERSION,
    eventId: randomUUID(),
    type: 'offer.sent',
    organisationId,
    workspaceId: null,
    targetUserId: userId,
    entityId: randomUUID(),
    occurredAt: new Date().toISOString(),
  });

  const killPubSubConnections = async (): Promise<void> => {
    const admin = raw(process.env.TEST_REDIS_ADMIN_URL ? testRedisAdminUrl() : REDIS_URL!);
    await admin.client('KILL', 'TYPE', 'pubsub');
  };

  const subscriberCount = async (publisher: Redis, channel: string): Promise<number> => {
    const reply = (await publisher.pubsub('NUMSUB', channel)) as Array<string | number>;
    return Number(reply[1]);
  };

  afterAll(async () => {
    for (const c of cleanups.reverse()) await c();
  });

  it('open streams close promptly, nothing stays subscribed on the dead link, and only a NEW stream after recovery receives events', async () => {
    const { controller, registry, subscriber } = make();
    const publisher = raw(REDIS_URL!);
    const userA = randomUUID();
    const userB = randomUUID();
    const channelA = realtimeUserChannel('test', userA);
    await waitFor(() => subscriber.linkUp, 5000, 'the subscriber link');

    const streamA = open(controller, userA);
    const streamB = open(controller, userB);
    await waitFor(() => streamA.comments.includes('connected') && streamB.comments.includes('connected'), 5000, 'both streams connected');
    const before = envelopeFor(userA);
    await publisher.publish(channelA, JSON.stringify(before));
    await waitFor(() => streamA.events.length === 1, 3000, 'the first event');
    expect(streamA.events).toEqual([before.eventId]);
    expect(registry.size).toBe(2);
    const generation = subscriber.linkGeneration;

    const killedAt = Date.now();
    await killPubSubConnections();

    // Closed promptly: on the socket close itself, not at a later keepalive or heartbeat.
    await waitFor(() => streamA.isComplete() && streamB.isComplete(), 2000, 'both streams closed after the kill');
    expect(streamA.completedAt()! - killedAt).toBeLessThan(2000);
    expect(registry.size).toBe(0);
    expect(subscriber.linkGeneration).toBe(generation + 1);

    // Recovery: ioredis reconnects; the dead link's channels are NOT silently re-subscribed.
    await waitFor(() => subscriber.linkUp, 10_000, 'the link to come back');
    await new Promise((r) => setTimeout(r, 200));
    expect(await subscriberCount(publisher, channelA)).toBe(0);
    await publisher.publish(channelA, JSON.stringify(envelopeFor(userA)));
    await new Promise((r) => setTimeout(r, 200));
    expect(streamA.events).toEqual([before.eventId]); // the closed stream never hears of it

    // A client's reconnect is a new stream: it subscribes again and receives what is published from now on.
    const streamA2 = open(controller, userA);
    await waitFor(() => streamA2.comments.includes('connected'), 5000, 'the new stream connected');
    expect(await subscriberCount(publisher, channelA)).toBe(1);
    const after = envelopeFor(userA);
    await publisher.publish(channelA, JSON.stringify(after));
    await waitFor(() => streamA2.events.length === 1, 3000, 'the event on the new stream');
    expect(streamA2.events).toEqual([after.eventId]);
    expect(streamA.events).toEqual([before.eventId]);
    streamA2.subscription.unsubscribe();
  });

  it('after recovery the per-stream security re-check still applies: a session revoked during the outage is closed at its first heartbeat and gets nothing', async () => {
    const { controller, subscriber, session } = make();
    const publisher = raw(REDIS_URL!);
    const user = randomUUID();
    const channel = realtimeUserChannel('test', user);
    await waitFor(() => subscriber.linkUp, 5000, 'the subscriber link');
    const first = open(controller, user);
    await waitFor(() => first.comments.includes('connected'), 5000, 'the stream connected');

    await killPubSubConnections();
    session.revoked = true; // revoked while the link is down
    await waitFor(() => first.isComplete(), 2000, 'the stream closed after the kill');
    await waitFor(() => subscriber.linkUp, 10_000, 'the link to come back');

    // At controller level the stream would open (in the app, JwtAuthGuard already answers 401 here; see the
    // integration suite); the heartbeat's own session re-check must still close it within one interval.
    const reopened = open(controller, user);
    await waitFor(() => reopened.isComplete(), HEARTBEAT_MS * 5, 'the heartbeat to close the revoked stream');
    await publisher.publish(channel, JSON.stringify(envelopeFor(user)));
    await new Promise((r) => setTimeout(r, 200));
    expect(reopened.events).toEqual([]);
    expect(first.events).toEqual([]);
  });

  it('Redis unreachable: the link is never up, and a stream is refused with 503 instead of opening and receiving nothing', async () => {
    const { controller, registry, subscriber } = make({ REDIS_URL: 'redis://127.0.0.1:1' });
    await new Promise((r) => setTimeout(r, 300));
    expect(subscriber.linkUp).toBe(false);
    let thrown: unknown;
    try {
      controller.stream(requestFor(randomUUID()));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpException);
    expect((thrown as HttpException).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(registry.size).toBe(0);
  });
});
