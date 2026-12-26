import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AccessTokenService } from '../auth/token/services/access-token.service';
import { SecurityVersionService, SecurityVersionVector } from '../auth/services/security-version.service';
import { SessionValidityService } from '../auth/services/session-validity.service';
import { EnvironmentService } from '../environment/environment.service';
import { TenantContextService } from '../tenant/tenant-context.service';
import { HttpFirstShutdown, installHttpFirstShutdown } from '../../utils/http-first-shutdown';
import { applyGlobalValidationPipe } from '../../utils/global-validation-pipe';
import { STREAM_CLOSE_INTERVAL_MS } from '../../utils/staggered-stream-close';
import { RealtimeConnectionRegistryService } from './realtime-connection-registry.service';
import { RealtimeGatewayController } from './realtime-gateway.controller';
import { RealtimeGatewaySubscriberProvider } from './realtime-gateway-subscriber.provider';

/**
 * R3 through Nest's real SSE pipeline (no database, no Redis): the real gateway controller and connection registry in a
 * booted Nest app on an ephemeral port, the HTTP-first shutdown wired exactly as main.ts wires it. Only the guard, the
 * PostgreSQL-backed re-checks and the Redis subscriber are stand-ins. It proves what the unit tests cannot: Nest writes
 * the `: reconnect` comment to the socket BEFORE it ends the response, and the response really ends (the client sees
 * its end of stream) one batch at a time. The whole-app version is realtime-shutdown-drain.integration.spec.ts.
 */
jest.setTimeout(30_000);

const VECTOR: SecurityVersionVector = { sessionVersion: 1, userVersion: 1, rolePermissionVersion: 1, workspaceMembershipVersion: 1, platformAdminVersion: 1, organisationVersion: 1, permissionOverrideFingerprint: '0-0', roleWideCatalogueFingerprint: '0-0' };

interface ClientStream {
  raw: () => string;
  statusCode: () => number | undefined;
  endedAt: () => number | undefined;
  error: () => string | undefined;
  socketClosedAt: () => number | undefined;
}

function connect(port: number, userId: string): ClientStream {
  let raw = '';
  let statusCode: number | undefined;
  let endedAt: number | undefined;
  let error: string | undefined;
  let socketClosedAt: number | undefined;
  // A keep-alive agent, as a browser or proxy pool would hold: the planned close must still close the socket.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  http
    .request({ host: '127.0.0.1', port, path: '/rest/v1/realtime/stream', headers: { 'x-test-user': userId }, agent }, (res) => {
      statusCode = res.statusCode;
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (raw += chunk));
      res.on('end', () => (endedAt ??= Date.now()));
      res.on('close', () => (endedAt ??= Date.now()));
    })
    .on('socket', (socket) => socket.once('close', () => (socketClosedAt ??= Date.now())))
    .on('error', (e: NodeJS.ErrnoException) => {
      error ??= e.code ?? 'error';
      endedAt ??= Date.now();
    })
    .end();
  return { raw: () => raw, statusCode: () => statusCode, endedAt: () => endedAt, error: () => error, socketClosedAt: () => socketClosedAt };
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('RealtimeGatewayController through Nest SSE — R3 shutdown drain', () => {
  let app: INestApplication;
  let port: number;
  let registry: RealtimeConnectionRegistryService;
  let handle: HttpFirstShutdown;
  const reraise = jest.fn();
  const exit = jest.fn();
  const unsubscribed: string[] = [];

  beforeAll(async () => {
    const env: Record<string, unknown> = {
      NODE_ENV: 'test',
      REALTIME_ENABLED: true,
      REALTIME_HEARTBEAT_INTERVAL_MS: 60_000,
      REALTIME_MAX_CONNECTIONS_PER_USER: 3,
      REALTIME_MAX_CONNECTIONS_PER_INSTANCE: 100,
      REALTIME_MAX_CONNECTIONS_PER_ORGANISATION: 100,
    };
    const subscriber = {
      linkUp: true,
      linkGeneration: 0,
      subscribe: async () => undefined,
      unsubscribe: async (channel: string) => {
        unsubscribed.push(channel);
      },
      onceLinkLost: () => () => undefined,
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [RealtimeGatewayController],
      providers: [
        RealtimeConnectionRegistryService,
        { provide: EnvironmentService, useValue: { get: (key: string) => env[key] } },
        { provide: TenantContextService, useValue: { runInTenantContext: async (_ctx: unknown, fn: (m: unknown) => unknown) => fn({}) } },
        { provide: SecurityVersionService, useValue: { readVector: async () => VECTOR } },
        { provide: SessionValidityService, useValue: { assertActiveReadOnly: async () => undefined } },
        { provide: AccessTokenService, useValue: {} },
        { provide: RealtimeGatewaySubscriberProvider, useValue: { subscriber } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: { switchToHttp(): { getRequest(): Record<string, any> } }) => {
          const request = context.switchToHttp().getRequest();
          request.authContext = { userId: request.headers['x-test-user'], organisationId: 'org-1', workspaceId: null, sessionId: 'sid-1', role: '' };
          request.cookies = { crewflow_session: 'cookie' }; // a cookie session: no mobile JWT to verify
          return true;
        },
      })
      .compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication({ logger: false }));
    registry = app.get(RealtimeConnectionRegistryService);
    handle = installHttpFirstShutdown(app, { listen: false, reraise, exit, log: () => undefined, drainMs: 10_000, closeStreams: (budgetMs) => registry.drainStreams(budgetMs) });
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    if (app && !reraise.mock.calls.length) await app.close();
  });

  it('each stream gets `: reconnect` as its last bytes and then ends, one batch about every 500 ms; the app then closes', async () => {
    const clients = ['u-1', 'u-2', 'u-3'].map((userId) => connect(port, userId));
    await waitFor(() => clients.every((c) => c.raw().includes(': connected')), 5_000, 'three connected streams');
    expect(registry.size).toBe(3);

    const t0 = Date.now();
    const done = handle.shutdown('SIGTERM');
    expect(registry.draining).toBe(true);
    await done;
    await waitFor(() => clients.every((c) => c.endedAt() !== undefined), 5_000, 'every stream to end');

    for (const client of clients) {
      expect(client.statusCode()).toBe(200);
      expect(client.error()).toBeUndefined(); // a clean end of stream, not a reset connection
      // Nest's SseStream opens with a bare newline when it commits the headers; then our two comments, nothing after.
      expect(client.raw().trimStart()).toBe(': connected\n\n: reconnect\n\n');
    }
    const ends = clients.map((c) => c.endedAt()! - t0).sort((a, b) => a - b);
    expect(ends[1]! - ends[0]!).toBeGreaterThanOrEqual(STREAM_CLOSE_INTERVAL_MS - 100);
    expect(ends[2]! - ends[1]!).toBeGreaterThanOrEqual(STREAM_CLOSE_INTERVAL_MS - 100);
    expect(ends[2]!).toBeLessThan(3 * STREAM_CLOSE_INTERVAL_MS + 1_000);
    // Each kept-alive socket closed with its own planned close (well before the next batch), so no reconnect can ride
    // it back to this draining instance.
    await waitFor(() => clients.every((c) => c.socketClosedAt() !== undefined), 5_000, 'every socket to close');
    for (const client of clients) expect(client.socketClosedAt()! - client.endedAt()!).toBeLessThan(STREAM_CLOSE_INTERVAL_MS / 2);
    expect(registry.size).toBe(0);
    expect(unsubscribed).toHaveLength(3); // the normal teardown ran for each
    expect(reraise).toHaveBeenCalledWith('SIGTERM');
    expect(exit).not.toHaveBeenCalled();
  });
});
