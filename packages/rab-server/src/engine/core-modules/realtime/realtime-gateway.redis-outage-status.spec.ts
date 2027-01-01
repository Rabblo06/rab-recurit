import 'reflect-metadata';
import { CallHandler, ExecutionContext, INestApplication, Injectable, NestInterceptor } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { Observable } from 'rxjs';

import { AllExceptionsFilter } from '../../filters/all-exceptions.filter';
import { ExceptionHandlerService } from '../exception-handler/exception-handler.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AccessTokenService } from '../auth/token/services/access-token.service';
import { SecurityVersionService, SecurityVersionVector } from '../auth/services/security-version.service';
import { SessionValidityService } from '../auth/services/session-validity.service';
import { EnvironmentService } from '../environment/environment.service';
import { TenantContextService } from '../tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../utils/global-validation-pipe';
import { requestAsksToClose } from './realtime-connection-close';
import { RealtimeConnectionRegistryService } from './realtime-connection-registry.service';
import { REALTIME_LINK_DOWN_RETRY_AFTER_SECONDS, RealtimeGatewayController } from './realtime-gateway.controller';
import { RealtimeGatewaySubscriberProvider } from './realtime-gateway-subscriber.provider';

/**
 * H237 (D-2 realtime experiment, 1 Jan): during a Redis blip about 200 stream reconnects got a bare `400` (empty body,
 * no Retry-After) instead of `503 REALTIME_UNAVAILABLE` + `Retry-After: 5`. Through Nest's real SSE pipeline and the
 * app's catch-all filter (no database, no Redis; the guard, the PostgreSQL re-checks and the subscriber are stand-ins).
 *
 * The experiment's reconnects reached the API on pooled proxy connections that carried the client's `Connection: close`.
 * Nest's SSE response said `keep-alive` anyway, so the socket stayed open after R1 ended the stream, and the reconnect
 * that reused it met Node's own 400 (HPE_CLOSED_CONNECTION) before any guard or filter. A keep-alive agent sending
 * `Connection: close` is exactly that client here. Without the fix the first test fails: the streams say `keep-alive`,
 * and each reconnect that reuses one of their sockets gets Node's empty 400.
 */
jest.setTimeout(30_000);

const VECTOR: SecurityVersionVector = { sessionVersion: 1, userVersion: 1, rolePermissionVersion: 1, workspaceMembershipVersion: 1, platformAdminVersion: 1, organisationVersion: 1, permissionOverrideFingerprint: '0-0', roleWideCatalogueFingerprint: '0-0' };
const STREAMS = 5;

/** A global interceptor, as AppModule has three: it defers the handler into the SSE subscription (a different error path). */
@Injectable()
class PassThroughInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle();
  }
}

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A refused request: the whole answer. */
function get(port: number, agent: http.Agent | false, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    http
      .request({ host: '127.0.0.1', port, path: '/rest/v1/realtime/stream', headers: { 'x-test-user': 'retry-user', Accept: 'text/event-stream', ...headers }, agent }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      })
      .on('error', reject)
      .end();
  });
}

interface OpenStream {
  status?: number;
  connection?: string;
  ended: boolean;
}

/** A live stream: its status and `Connection` header once answered, and whether it has ended. */
function openStream(port: number, agent: http.Agent, userId: string, headers: Record<string, string>): OpenStream {
  const stream: OpenStream = { ended: false };
  http
    .request({ host: '127.0.0.1', port, path: '/rest/v1/realtime/stream', headers: { 'x-test-user': userId, Accept: 'text/event-stream', ...headers }, agent }, (res) => {
      stream.status = res.statusCode;
      stream.connection = res.headers.connection;
      res.resume();
      res.on('end', () => (stream.ended = true));
      res.on('close', () => (stream.ended = true));
    })
    .on('error', () => (stream.ended = true))
    .end();
  return stream;
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function expectLinkDownRefusal(answer: Answer): void {
  expect(answer.status).toBe(503);
  expect(answer.headers['retry-after']).toBe(String(REALTIME_LINK_DOWN_RETRY_AFTER_SECONDS));
  expect(JSON.parse(answer.body)).toEqual({ statusCode: 503, code: 'REALTIME_UNAVAILABLE', message: 'Live updates are temporarily unavailable. They will reconnect shortly.' });
}

describe.each([
  ['no global interceptor', false],
  ['a global interceptor, as AppModule has', true],
])('RealtimeGatewayController through Nest SSE — H237: a stream refused while the Redis link is down (%s)', (_label, withInterceptor) => {
  let app: INestApplication;
  let port: number;
  let registry: RealtimeConnectionRegistryService;
  const linkLostListeners = new Set<() => void>();
  const subscriber = {
    linkUp: true,
    linkGeneration: 0,
    subscribe: async () => undefined,
    unsubscribe: async () => undefined,
    onceLinkLost: (listener: () => void) => {
      linkLostListeners.add(listener);
      return () => linkLostListeners.delete(listener);
    },
  };
  /** R1 as RealtimeSubscriber does it: the link is down, a new generation, and every open stream is told at once. */
  const loseLink = (): void => {
    subscriber.linkUp = false;
    subscriber.linkGeneration++;
    const listeners = [...linkLostListeners];
    linkLostListeners.clear();
    listeners.forEach((listener) => listener());
  };

  beforeAll(async () => {
    const env: Record<string, unknown> = {
      NODE_ENV: 'test',
      REALTIME_ENABLED: true,
      REALTIME_HEARTBEAT_INTERVAL_MS: 60_000,
      REALTIME_MAX_CONNECTIONS_PER_USER: 3,
      REALTIME_MAX_CONNECTIONS_PER_INSTANCE: 100,
      REALTIME_MAX_CONNECTIONS_PER_ORGANISATION: 100,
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
        { provide: ExceptionHandlerService, useValue: { captureExceptions: () => undefined } },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        ...(withInterceptor ? [{ provide: APP_INTERCEPTOR, useClass: PassThroughInterceptor }] : []),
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
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  beforeEach(async () => {
    subscriber.linkUp = true;
    await waitFor(() => registry.size === 0, 5000, 'the previous streams to unregister');
  });

  afterAll(async () => {
    await app?.close();
  });

  it('streams opened with `Connection: close` end with their socket; the reconnects during the outage get 503 + Retry-After, never a bare 400', async () => {
    // One pooled agent, as the experiment's edge proxy held: it reuses any socket the server answers as keep-alive.
    const agent = new http.Agent({ keepAlive: true, maxSockets: STREAMS });
    try {
      const streams = Array.from({ length: STREAMS }, (_, i) => openStream(port, agent, `user-${i}`, { Connection: 'close' }));
      await waitFor(() => registry.size === STREAMS && streams.every((s) => s.status !== undefined), 5000, 'every stream to open');
      expect(streams.map((s) => s.status)).toEqual(Array(STREAMS).fill(200));
      // The server honours the request's `close` (RFC 9112 §9.6) instead of Nest's unconditional `keep-alive`.
      expect(streams.map((s) => s.connection)).toEqual(Array(STREAMS).fill('close'));

      loseLink();
      await waitFor(() => streams.every((s) => s.ended), 5000, 'every stream to end on the link loss');

      // The reconnect wave while the link is still down, through the same pool: every one refused the documented way.
      const retries: Answer[] = [];
      for (let i = 0; i < STREAMS * 2; i++) retries.push(await get(port, agent, { Connection: 'close' }));
      retries.forEach(expectLinkDownRefusal);
      expect(registry.size).toBe(0); // fail closed: nothing was let through
    } finally {
      agent.destroy();
    }
  });

  it('a stream without `Connection: close` keeps the keep-alive Nest gives it; a refusal on that reused socket is the same 503', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const stream = openStream(port, agent, 'user-keepalive', {});
      await waitFor(() => registry.size === 1 && stream.status !== undefined, 5000, 'the stream to open');
      expect(stream.status).toBe(200);
      expect(stream.connection).toBe('keep-alive');

      loseLink();
      await waitFor(() => stream.ended, 5000, 'the stream to end on the link loss');
      for (let i = 0; i < 3; i++) expectLinkDownRefusal(await get(port, agent));
      expect(registry.size).toBe(0);
    } finally {
      agent.destroy();
    }
  });

  it('an HTTP/1.0 stream with no keep-alive says `Connection: close` and ends with its socket (Node\'s own parser decides, no header)', async () => {
    // HTTP/1.0 without `Connection: keep-alive` is non-persistent by default (RFC 9112 §9.3): no `Connection` header at
    // all, so a header parse alone misses it. The decision comes from `res.shouldKeepAlive`, which Node's parser sets.
    const socket = net.connect(port, '127.0.0.1');
    let received = '';
    let socketClosed = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => (received += chunk));
    socket.on('close', () => (socketClosed = true));
    socket.on('error', () => (socketClosed = true));
    try {
      await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
      socket.write('GET /rest/v1/realtime/stream HTTP/1.0\r\nHost: 127.0.0.1\r\nx-test-user: user-http10\r\nAccept: text/event-stream\r\n\r\n');
      await waitFor(() => registry.size === 1 && received.includes('\r\n\r\n'), 5000, 'the HTTP/1.0 stream to open');
      const head = received.slice(0, received.indexOf('\r\n\r\n')).split('\r\n');
      expect(head[0]).toMatch(/^HTTP\/1\.[01] 200 /);
      const connection = head.filter((line) => /^connection:/i.test(line)).map((line) => line.slice(line.indexOf(':') + 1).trim().toLowerCase());
      expect(connection).toEqual(['close']);

      loseLink();
      await waitFor(() => socketClosed, 5000, 'the server to close the HTTP/1.0 socket after the stream ends');
      expect(registry.size).toBe(0);
    } finally {
      socket.destroy();
    }
  });

  it('while the link is down, a fresh connection is refused with 503 + Retry-After before any stream opens', async () => {
    subscriber.linkUp = false;
    expectLinkDownRefusal(await get(port, false));
    expectLinkDownRefusal(await get(port, false, { Connection: 'close' }));
    expect(registry.size).toBe(0);
  });
});

describe('requestAsksToClose', () => {
  it.each([
    ['close', true],
    ['Close', true],
    ['keep-alive, close', true],
    ['close, upgrade', true],
    [' TE , close ', true],
    ['keep-alive', false],
    ['closed', false],
    ['', false],
    [undefined, false],
  ])('%p -> %p', (value, expected) => {
    expect(requestAsksToClose(value)).toBe(expected);
  });
});
