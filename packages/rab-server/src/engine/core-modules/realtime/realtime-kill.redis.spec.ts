import { MessageEvent } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Subscription } from 'rxjs';

import { AuthCacheRedisClientProvider } from '../auth/services/auth-cache-redis-client.provider';
import { SecurityVersionVector } from '../auth/services/security-version.service';
import { EnvironmentService } from '../environment/environment.service';
import { RealtimeConnectionRegistryService } from './realtime-connection-registry.service';
import { RealtimeGatewayController } from './realtime-gateway.controller';
import { RealtimeGatewaySubscriberProvider } from './realtime-gateway-subscriber.provider';
import { RealtimeKillService } from './realtime-kill.service';

/**
 * A11 (a) end to end against a REAL Redis (REDIS_URL / TEST_REDIS_URL): the real RealtimeKillService publishes after a
 * (fake) transaction commits, through the real request-path client, and the real gateway + RealtimeSubscriber close the
 * revoked session's stream at once. The heartbeat is set to a minute so a close within the test window can only come
 * from the kill frame. PostgreSQL-backed checks are stubs, as in realtime-gateway.redis-link-loss.spec.ts.
 */
const REDIS_URL = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL;
const describeIfRedis = REDIS_URL ? describe : describe.skip;
jest.setTimeout(30_000);

const VECTOR: SecurityVersionVector = { sessionVersion: 1, userVersion: 1, rolePermissionVersion: 1, workspaceMembershipVersion: 1, platformAdminVersion: 1, organisationVersion: 1, permissionOverrideFingerprint: '0-0', roleWideCatalogueFingerprint: '0-0' };

function envFor(): EnvironmentService {
  const values: Record<string, unknown> = {
    NODE_ENV: 'test',
    REDIS_URL,
    REALTIME_ENABLED: true,
    REALTIME_HEARTBEAT_INTERVAL_MS: 60_000,
    REALTIME_MAX_CONNECTIONS_PER_USER: 5,
    REALTIME_MAX_CONNECTIONS_PER_INSTANCE: 100,
    REALTIME_MAX_CONNECTIONS_PER_ORGANISATION: 100,
  };
  return { get: (key: string) => values[key] } as unknown as EnvironmentService;
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor: timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

type Sub = { afterTransactionCommit: (e: { queryRunner: unknown }) => unknown; afterTransactionRollback: (e: { queryRunner: unknown }) => unknown };
function tx() {
  const subscribers: Sub[] = [];
  const runner = { isReleased: false, isTransactionActive: true };
  return {
    manager: { queryRunner: runner, connection: { subscribers } } as never,
    commit: () => {
      runner.isTransactionActive = false;
      subscribers.forEach((s) => s.afterTransactionCommit({ queryRunner: runner }));
    },
    rollback: () => {
      runner.isTransactionActive = false;
      subscribers.forEach((s) => s.afterTransactionRollback({ queryRunner: runner }));
    },
  };
}

describeIfRedis('RealtimeKillService + gateway (real Redis) — A11 close on revoke', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const organisationId = randomUUID();
  const userId = randomUUID();

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  const make = () => {
    const env = envFor();
    const redis = new AuthCacheRedisClientProvider(env);
    const gatewaySubscriber = new RealtimeGatewaySubscriberProvider(redis);
    const controller = new RealtimeGatewayController(
      env,
      { runInTenantContext: async (_ctx: unknown, fn: (m: unknown) => unknown) => fn({}) } as never,
      { readVector: async () => VECTOR } as never,
      { assertActiveReadOnly: async () => undefined } as never,
      {} as never,
      new RealtimeConnectionRegistryService(),
      gatewaySubscriber,
    );
    const kill = new RealtimeKillService(redis, env);
    cleanups.push(async () => {
      await gatewaySubscriber.onModuleDestroy();
      await redis.onModuleDestroy();
    });
    return { controller, kill, subscriber: gatewaySubscriber.subscriber, redis };
  };

  const open = (controller: RealtimeGatewayController, sessionId: string) => {
    const messages: MessageEvent[] = [];
    let complete = false;
    const req = {
      authContext: { userId, organisationId, workspaceId: null, sessionId, role: '' },
      cookies: {},
      headers: {},
      res: { setHeader: () => undefined },
    } as never as Parameters<RealtimeGatewayController['stream']>[0];
    const subscription: Subscription = controller.stream(req).subscribe({ next: (m) => messages.push(m), complete: () => (complete = true) });
    cleanups.push(() => subscription.unsubscribe());
    return { messages, isComplete: () => complete, connected: () => messages.some((m) => (m as { comment?: string }).comment === 'connected') };
  };

  it('after commit: the revoked session closes within a second, the other session stays open, nothing of the frame is forwarded', async () => {
    const { controller, kill, subscriber, redis } = make();
    await waitFor(() => subscriber.linkUp && redis.client.status === 'ready', 5000, 'the Redis links');
    const revokedSession = randomUUID();
    const revoked = open(controller, revokedSession);
    const kept = open(controller, randomUUID());
    await waitFor(() => revoked.connected() && kept.connected(), 5000, 'both streams connected');

    const t = tx();
    expect(kill.killAfterCommit(t.manager, [{ organisationId, userId, scope: { kind: 'session', sessionId: revokedSession } }], 'session_revoked')).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(revoked.isComplete()).toBe(false); // nothing before the commit

    const committedAt = Date.now();
    t.commit();
    await waitFor(() => revoked.isComplete(), 1000, 'the revoked stream to close');
    expect(Date.now() - committedAt).toBeLessThan(1000);
    await new Promise((r) => setTimeout(r, 200));
    expect(kept.isComplete()).toBe(false);
    for (const stream of [revoked, kept]) {
      expect(stream.messages.filter((m) => (m as { comment?: string }).comment === undefined)).toEqual([]);
      expect(JSON.stringify(stream.messages)).not.toContain('session.kill');
    }
  });

  it('a rolled-back revoke publishes nothing: the stream stays open', async () => {
    const { controller, kill, subscriber, redis } = make();
    await waitFor(() => subscriber.linkUp && redis.client.status === 'ready', 5000, 'the Redis links');
    const sessionId = randomUUID();
    const stream = open(controller, sessionId);
    await waitFor(() => stream.connected(), 5000, 'the stream connected');
    const t = tx();
    kill.killAfterCommit(t.manager, [{ organisationId, userId, scope: { kind: 'all-sessions' } }], 'user_sessions_revoked');
    t.rollback();
    await new Promise((r) => setTimeout(r, 500));
    expect(stream.isComplete()).toBe(false);
  });
});
