import { Controller, HttpException, HttpStatus, Logger, Req, Sse, UseGuards, MessageEvent } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Observable } from 'rxjs';

import { AuthenticatedRequest, JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WEB_SESSION_COOKIE_NAME } from '../auth/constants/web-session-cookie.constants';
import { AccessTokenService } from '../auth/token/services/access-token.service';
import { SecurityVersionService, SecurityVersionVector } from '../auth/services/security-version.service';
import { SessionValidityService } from '../auth/services/session-validity.service';
import { EnvironmentService } from '../environment/environment.service';
import { TenantContextService } from '../tenant/tenant-context.service';
import { honourRequestConnectionClose } from './realtime-connection-close';
import { RealtimeConnectionRegistryService } from './realtime-connection-registry.service';
import { RealtimeGatewaySubscriberProvider } from './realtime-gateway-subscriber.provider';
import { RealtimeEventEnvelope, realtimeUserChannel } from './realtime-envelope';
import { RealtimeLinkDownError } from './realtime-subscriber';
import { killDecisionFor } from './realtime-kill';
import { MobileApplication } from '../auth/guards/mobile-application.decorator';

const DEDUP_WINDOW_SIZE = 200;

/**
 * Phase C1b — the SSE keepalive. A `: keepalive` comment line (ignored by every SSE parser, never an event) is written
 * at least every 25 s so idle proxies/load balancers keep the connection and the client's watchdog (2 × this) can tell
 * a silent-but-healthy stream from a dead one. It follows `REALTIME_HEARTBEAT_INTERVAL_MS` when that is shorter, so one
 * setting governs both; it is never longer than 25 s (the client contract, `c1-API-CONTRACT.md` §4).
 */
export const REALTIME_KEEPALIVE_MAX_MS = 25_000;
export function realtimeKeepaliveMs(heartbeatMs: number): number {
  return Math.min(heartbeatMs, REALTIME_KEEPALIVE_MAX_MS);
}

/** Seconds a client refused by the per-user cap waits before trying again (its other streams are live; no hurry). */
export const REALTIME_CAP_RETRY_AFTER_SECONDS = 30;

/**
 * R1: the Retry-After hint on a 503 while this instance's subscriber has no live Redis link. A hint only: the web,
 * Flutter and iPhone clients treat a 5xx as a drop and use their own jittered 1 s to 30 s backoff.
 */
export const REALTIME_LINK_DOWN_RETRY_AFTER_SECONDS = 5;

/**
 * R3: the Retry-After hint on a 503 while this instance is shutting down (its streams are being drained). A hint only,
 * like the one above: the request reached a closing instance on a kept-alive connection, and the response closes that
 * connection, so the client's retry opens a new one to a live instance.
 */
export const REALTIME_SHUTDOWN_RETRY_AFTER_SECONDS = 5;

/**
 * R3: the SSE comment written as the last bytes of a stream the server ends on purpose during shutdown, so a client can
 * tell a planned close from a failure. A comment line (`: reconnect`) is ignored by every SSE parser, ours included
 * (web `realtime-client.ts`, Flutter `SseStreamParser`, iPhone `SSEParser` skip lines starting with `:`), so a client
 * that does not know it behaves exactly as for any other end of stream: it reconnects with its own backoff.
 */
export const REALTIME_SHUTDOWN_COMMENT = 'reconnect';

/**
 * Stage 3 — the authenticated real-time gateway. One HTTP GET, kept open (Server-Sent Events),
 * guarded by the EXACT SAME `JwtAuthGuard` every other route uses — zero new authentication code.
 * See `docs/architecture/REALTIME-PUBSUB-DESIGN.md` and the Stage 3 exit report for the full
 * transport-selection reasoning; short version: SSE needs no new dependency (`@Sse()` is already
 * part of `@nestjs/common`), flows through the EXISTING Express/cookie-parser/CORS/CSRF/fencing
 * pipeline with zero gaps (confirmed: `cookieParser()` is mounted in `AppModule.configure()` for
 * `forRoutes('*')`, so an SSE request — an ordinary HTTP GET kept open, not a protocol upgrade —
 * gets `request.cookies` exactly like any other route), and a WebSocket upgrade's cookie handling
 * is NOT guaranteed the same way without new, bespoke code. Browsers' native `EventSource` can't
 * send custom headers, but that's irrelevant here: web auth is the `crewflow_session` COOKIE,
 * sent automatically by any `fetch`/`EventSource` call with credentials included; mobile (Bearer)
 * doesn't use the browser `EventSource` API at all, so it can attach `Authorization` freely.
 *
 * CONNECTION LIFECYCLE (requirement 3.5):
 *  1. Connect  — client opens `GET /rest/v1/realtime/stream`.
 *  2. Authenticate — `JwtAuthGuard` (cookie or Bearer, unmodified) populates `request.authContext`,
 *     including a full `AuthSecuritySnapshot` (roles, permissions, account status) built from a
 *     REPEATABLE READ Postgres snapshot — the SAME one every other authenticated route gets.
 *  3. Authorise — `REALTIME_MAX_CONNECTIONS_PER_INSTANCE`, `REALTIME_MAX_CONNECTIONS_PER_ORGANISATION` and
 *     `REALTIME_MAX_CONNECTIONS_PER_USER` (review F7: all counted per API instance, the registry is in memory) enforced
 *     from the connection registry; a
 *     connection beyond the bound is refused outright, never queued. Phase C1b: refused with
 *     429 + `Retry-After` BEFORE the stream opens (the check and the slot reservation are one
 *     synchronous step, re-checked when the stream is subscribed) — never a 200 stream that closes at
 *     once, which clients read as "connected, then dropped" and reconnected in a loop.
 *  4. Subscribe — this connection's own handler attaches to `crewflow:{env}:rt:user:{userId}` on
 *     the ONE shared `RealtimeGatewaySubscriberProvider` instance (never a connection per client).
 *  5. Receive/Validate — every message off Redis is independently re-verified against THIS
 *     connection's bound identity (target user, organisation, workspace) before being forwarded —
 *     the channel name is never trusted as authorization by itself (requirement 3.7/3.6).
 *  6. Deliver — a minimal `MessageEvent` (the envelope, already minimal — no raw payload) is
 *     pushed to the client.
 *  7. Heartbeat/Revalidate — every `REALTIME_HEARTBEAT_INTERVAL_MS`, THREE independent checks run,
 *     and a failure of ANY of them closes the connection:
 *       a. `SecurityVersionService.readVector()` (cheap, one indexed SELECT, no full snapshot
 *          rebuild) compared against the vector captured at connect time (or the last successful
 *          heartbeat) — catches an EXPLICIT change: session revoked, role/permission edited,
 *          workspace membership changed, platform-admin grant/revoke, organisation-level security
 *          change.
 *       b. `SessionValidityService.assertActiveReadOnly()` — catches SILENT, time-based expiry
 *          (idle timeout, the session's absolute deadline) that a version check alone CANNOT see,
 *          since nothing bumps `security_version` merely because time passed. Deliberately the
 *          READ-ONLY sibling of the method every ordinary HTTP request uses — it shares that
 *          method's exact liveness/revocation/idle-expiry SQL but omits its `last_seen_at`/
 *          `idle_expires_at` bump, so an open SSE stream's own heartbeat can never be what grants
 *          an otherwise-idle session a rolling extension.
 *       c. For a Bearer (mobile JWT)-authenticated connection ONLY: the access token's own signed
 *          `exp` (captured once at connect time, re-verified via `AccessTokenService.verify()`,
 *          never trusted from an unverified decode) is compared against the real clock. Nothing
 *          server-side otherwise notifies a long-lived connection that its specific 15-minute
 *          token has expired — the session row itself can easily stay alive far longer via
 *          refresh rotation, so this is a SEPARATE condition from (b), not implied by it.
 *     A session revoked, idle-expired, or (for mobile) JWT-expired while this stream is open
 *     therefore stops receiving events within one heartbeat interval, never indefinitely.
 *     Phase C1b: a `: keepalive` comment is written every `realtimeKeepaliveMs()` (≤ 25 s) on its own
 *     timer — bytes only, no state; revalidation stays on the heartbeat above.
 *  R1. Redis link loss — the subscriber's Redis connection drops (or stops answering its liveness probe): every
 *     open stream on this instance is completed at once (`RealtimeSubscriber.onceLinkLost`), and a keepalive tick
 *     on a stream whose link generation has changed completes it instead of writing `: keepalive`, so a keepalive
 *     never vouches for a dead subscription. While the link is down a new stream is refused with 503 + Retry-After
 *     before it opens. After recovery each client's reconnect is a brand-new request (step 8): the guard runs again,
 *     so a session revoked during the outage gets 401, and the clients re-fetch what they may have missed.
 *  R3. Shutdown — on SIGTERM/SIGINT the HTTP shutdown (`http-first-shutdown.ts`) asks the registry to drain: from that
 *     moment a new stream is refused with 503 + Retry-After before it opens (re-checked at subscribe time), and the open
 *     streams end in staggered batches over about 4.5 s (`staggered-stream-close.ts`), each with a final
 *     `: reconnect` comment, so the clients do not all reconnect (and re-fetch) in the same half second. Until its
 *     batch comes, a stream stays exactly as it was: events, keepalives and the heartbeat re-check (session, security
 *     vector, mobile JWT expiry) all keep running, so a draining stream is never held open past any of those.
 *  A11. Revoke — right after a session revoke commits, the API publishes a `session.kill` frame on the user's channel
 *     (RealtimeKillService, after commit only). A matching stream ends at once (`subscriber.complete()`); the frame, and
 *     any part of it, is never forwarded to the client. The heartbeat above stays the backstop for a lost frame.
 *  8. Disconnect/Reconnect — client close, heartbeat failure, or an upstream error all run the SAME
 *     teardown (unsubscribe from Redis, clear the heartbeat timer, remove the registry entry).
 *     Reconnection is just a brand-new request — steps 1-4 run again from scratch, so a stale
 *     identity (e.g. a browser tab logged into a different account since the last connection) can
 *     never carry over; this is the SSE analogue of this codebase's existing `X-Crewflow-Expected-
 *     Session-Id` tab-fencing idea, applied to a persistent connection instead of one request.
 *
 * DEDUPLICATION (requirement 3.10): Redis publication is at-least-once (Stage 2's own documented
 * contract) — a bounded, per-connection FIFO set of the last `DEDUP_WINDOW_SIZE` event ids silently
 * drops an exact repeat rather than forwarding it twice. This is NOT exactly-once delivery, only
 * "don't re-show the identical event to the same already-open connection" — a reconnect still gets
 * a fresh dedup window (correctly: see requirement 3.12, a reconnect reconciles state from the API,
 * never from a client-remembered event log).
 */
@Controller('rest/v1/realtime')
export class RealtimeGatewayController {
  private readonly logger = new Logger('RealtimeGateway');

  constructor(
    private readonly env: EnvironmentService,
    private readonly tenantContext: TenantContextService,
    private readonly securityVersion: SecurityVersionService,
    private readonly sessionValidity: SessionValidityService,
    private readonly accessTokenService: AccessTokenService,
    private readonly registry: RealtimeConnectionRegistryService,
    private readonly gatewaySubscriber: RealtimeGatewaySubscriberProvider,
  ) {}

  @MobileApplication()

  @Sse('stream')
  @UseGuards(JwtAuthGuard)
  stream(@Req() request: AuthenticatedRequest): Observable<MessageEvent> {
    // An explicit 204 "no stream here", never a 200 that completes immediately: clients treat a
    // 200 as a live connection and reconnect when it ends, so a disabled gateway answering 200
    // produced a reconnect (and a full cache-reconciliation refetch) roughly every second.
    if (!this.env.get('REALTIME_ENABLED')) {
      throw new HttpException('Real-time updates are not enabled.', HttpStatus.NO_CONTENT);
    }

    // H237: a request that asked `Connection: close` gets a stream that says so, so a reconnect can never reuse the socket
    // and meet Node's bare 400 (realtime-connection-close.ts). Before the checks below: it only changes the stream's headers.
    honourRequestConnectionClose(request.headers, (request as unknown as { res?: ServerResponse }).res);

    // R1: no live Redis link on this instance, no stream (fail closed): a stream opened now would receive nothing.
    const realtimeSubscriber = this.gatewaySubscriber.subscriber;
    if (!realtimeSubscriber.linkUp) throw this.linkUnavailable(request);
    // R3: this instance is shutting down; a stream opened now would only be closed again within seconds.
    if (this.registry.draining) throw this.shuttingDown(request);

    const ctx = request.authContext;
    const connectionId = randomUUID();
    const maxPerUser = this.env.get('REALTIME_MAX_CONNECTIONS_PER_USER');
    const maxPerInstance = this.env.get('REALTIME_MAX_CONNECTIONS_PER_INSTANCE');
    const maxPerOrganisation = Math.min(this.env.get('REALTIME_MAX_CONNECTIONS_PER_ORGANISATION'), maxPerInstance);
    const organisationId = ctx.organisationId!;
    // C1b: refuse BEFORE any stream exists (an ordinary 429 through the exception filter, headers not yet sent).
    // Review F7: the instance-wide bound first (it holds whatever any user opens against this process), then one
    // organisation's share of it (one tenant can never take the whole pool), then the user's own fan-out.
    if (this.registry.size >= maxPerInstance) throw this.instanceCapExceeded(request, maxPerInstance);
    if (this.registry.countForOrganisation(organisationId) >= maxPerOrganisation) throw this.organisationCapExceeded(request, maxPerOrganisation);
    if (this.registry.countForUser(ctx.userId) >= maxPerUser) throw this.capExceeded(request, ctx.userId, maxPerUser);

    // Captured once, at connect time, from the SAME request the guard already authenticated —
    // never a second trust decision, purely extracting the already-verified token's own `exp` so
    // the heartbeat can enforce it independently of the session row's liveness. `undefined` for a
    // cookie-authenticated connection (the cookie has no comparable fixed-lifetime token at all;
    // its own expiry is entirely the idle/absolute-deadline check in (b) above).
    let jwtExpiresAtMs: number | undefined;
    const cookiePresent = Boolean((request.cookies as Record<string, string> | undefined)?.[WEB_SESSION_COOKIE_NAME]);
    if (!cookiePresent) {
      const bearer = request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice('Bearer '.length) : undefined;
      if (bearer) {
        try {
          const payload = this.accessTokenService.verify(bearer) as { exp?: number };
          if (typeof payload.exp === 'number') jwtExpiresAtMs = payload.exp * 1000;
        } catch {
          // The guard already verified this exact token successfully for this same request — a
          // failure here would be a genuine anomaly, not a real race. Fail closed: no expiry
          // tracked means the next heartbeat's OTHER checks (vector, session liveness) are all
          // that protect this connection, so treat it as already expired instead of unbounded.
          jwtExpiresAtMs = 0;
        }
      }
    }
    // PR 7 (#509 review L4): with the platform-admin identity proxy on, the stream also ends when the request's verified
    // assertion expires (set by JwtAuthGuard only); the heartbeat below closes it, as it does for an expired token.
    const assertionExpiresAtMs = ctx.adminIdentityAssertionExpiresAtMs;
    if (assertionExpiresAtMs !== undefined) jwtExpiresAtMs = Math.min(jwtExpiresAtMs ?? Infinity, assertionExpiresAtMs);
    const expiryReason = assertionExpiresAtMs !== undefined && jwtExpiresAtMs === assertionExpiresAtMs ? 'the platform-admin identity assertion has expired' : 'mobile access token has expired';

    return new Observable<MessageEvent>((subscriber) => {
      let heartbeatTimer: NodeJS.Timeout | undefined;
      let keepaliveTimer: NodeJS.Timeout | undefined;
      let channelHandler: ((envelope: RealtimeEventEnvelope) => void) | undefined;
      let stopWatchingLink: (() => void) | undefined;
      let closed = false;
      const seenEventIds: string[] = [];
      const seenEventIdSet = new Set<string>();

      const teardown = (): void => {
        if (closed) return;
        closed = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        stopWatchingLink?.();
        if (channelHandler) {
          const channel = realtimeUserChannel(this.env.get('NODE_ENV'), ctx.userId);
          this.gatewaySubscriber.subscriber.unsubscribe(channel, channelHandler).catch((error) => {
            this.logger.warn(`failed to unsubscribe connection ${connectionId} from ${channel}: ${(error as Error).message}`);
          });
        }
        this.registry.unregister(connectionId);
      };

      // Re-checked and reserved in ONE synchronous step at subscribe time: two requests that both passed the handler's
      // check in the same tick cannot both take the last slot. Nest has not committed the SSE headers yet (it does so
      // on the next macrotask), so this error still reaches the exception filter as a real 429.
      // R1: the link may have dropped between the handler's check and this subscription: a 503 the same way.
      if (!realtimeSubscriber.linkUp) {
        subscriber.error(this.linkUnavailable(request));
        return teardown;
      }
      // R3: the drain may have started between the handler's check and this subscription.
      if (this.registry.draining) {
        subscriber.error(this.shuttingDown(request));
        return teardown;
      }
      if (this.registry.size >= maxPerInstance) {
        subscriber.error(this.instanceCapExceeded(request, maxPerInstance));
        return teardown;
      }
      if (this.registry.countForOrganisation(organisationId) >= maxPerOrganisation) {
        subscriber.error(this.organisationCapExceeded(request, maxPerOrganisation));
        return teardown;
      }
      if (this.registry.countForUser(ctx.userId) >= maxPerUser) {
        subscriber.error(this.capExceeded(request, ctx.userId, maxPerUser));
        return teardown;
      }
      this.registry.register({
        connectionId,
        userId: ctx.userId,
        organisationId: ctx.organisationId!,
        workspaceId: ctx.workspaceId,
        sessionId: ctx.sessionId!,
        transport: 'sse',
        connectedAt: new Date(),
        lastHeartbeatAt: new Date(),
        securityVector: null,
      }, () => {
        // R3: the shutdown drain's planned close. The comment is written before the end of the stream (Nest writes
        // messages in order and ends the response only after the last one), then the usual teardown runs.
        if (closed) return;
        subscriber.next({ comment: REALTIME_SHUTDOWN_COMMENT });
        subscriber.complete();
      });

      // R1: every stream is bound to the link generation it opened on. A loss completes it at once (the client
      // reconnects through the guard and resyncs); nothing of this stream is ever re-attached after recovery.
      const linkGeneration = realtimeSubscriber.linkGeneration;
      const linkIsStillOurs = (): boolean => realtimeSubscriber.linkUp && realtimeSubscriber.linkGeneration === linkGeneration;
      stopWatchingLink = realtimeSubscriber.onceLinkLost(() => {
        if (!closed) subscriber.complete();
      });

      void (async () => {
        const initialVector = await this.readSecurityVector(ctx);
        if (closed) return; // the client disconnected while this async setup was still in flight
        this.registry.touchHeartbeat(connectionId, initialVector);

        const channel = realtimeUserChannel(this.env.get('NODE_ENV'), ctx.userId);
        channelHandler = (envelope: RealtimeEventEnvelope) => {
          // A11: a `session.kill` frame is handled FIRST and is never forwarded, in any branch (realtime-kill.ts).
          const kill = killDecisionFor(envelope, ctx);
          if (kill !== 'not-kill') {
            if (kill === 'close' && !closed) {
              this.logger.log(`closing connection ${connectionId} for user ${ctx.userId}: its session was revoked`);
              subscriber.complete();
            }
            return;
          }
          if (!this.envelopeMatchesConnection(envelope, ctx)) {
            this.logger.warn(`dropped event ${envelope.eventId} on connection ${connectionId}: scope mismatch (never trust the channel name alone)`);
            return;
          }
          if (seenEventIdSet.has(envelope.eventId)) return; // at-least-once duplicate — already delivered to this connection
          seenEventIdSet.add(envelope.eventId);
          seenEventIds.push(envelope.eventId);
          if (seenEventIds.length > DEDUP_WINDOW_SIZE) seenEventIdSet.delete(seenEventIds.shift()!);
          subscriber.next({ data: envelope, id: envelope.eventId, type: envelope.type });
        };
        await realtimeSubscriber.subscribe(channel, channelHandler);
        if (closed) return;
        if (!linkIsStillOurs()) {
          subscriber.complete();
          return;
        }
        // A11 review L2: Pub/Sub keeps no backlog, so a kill published between the guard and a live subscription is never
        // seen. Re-read the security vector once now (a revoke bumps the session's security_version): changed, or
        // unreadable, closes the stream before its first byte (fail closed), as the heartbeat would.
        let vectorUnchanged = false;
        try {
          vectorUnchanged = vectorsEqual(initialVector, await this.readSecurityVector(ctx));
        } catch {
          vectorUnchanged = false;
        }
        if (closed) return;
        if (!vectorUnchanged) {
          this.logger.log(`closing connection ${connectionId} for user ${ctx.userId}: security vector changed while the stream was opening`);
          subscriber.complete();
          return;
        }
        // C1b: the first bytes on the wire once the subscription is live, then a keepalive comment on its own timer.
        subscriber.next({ comment: 'connected' });
        keepaliveTimer = setInterval(() => {
          if (closed) return;
          // R1: a keepalive is only written while the subscription it stands for is alive.
          if (!linkIsStillOurs()) {
            subscriber.complete();
            return;
          }
          subscriber.next({ comment: 'keepalive' });
        }, realtimeKeepaliveMs(this.env.get('REALTIME_HEARTBEAT_INTERVAL_MS')));

        const heartbeatMs = this.env.get('REALTIME_HEARTBEAT_INTERVAL_MS');
        heartbeatTimer = setInterval(() => {
          void (async () => {
            if (jwtExpiresAtMs !== undefined && Date.now() >= jwtExpiresAtMs) {
              this.logger.log(`closing connection ${connectionId} for user ${ctx.userId}: ${expiryReason}`);
              subscriber.complete();
              return;
            }

            // Read-only — never bumps idle_expires_at/last_seen_at (see assertActiveReadOnly's own
            // doc comment). Catches silent idle/absolute-deadline expiry a version check can't see.
            try {
              await this.tenantContext.runInTenantContext({ organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, userId: ctx.userId, role: '' }, (manager) =>
                this.sessionValidity.assertActiveReadOnly(manager, { sid: ctx.sessionId!, userId: ctx.userId, organisationId: ctx.organisationId }),
              );
            } catch {
              if (closed) return;
              this.logger.log(`closing connection ${connectionId} for user ${ctx.userId}: session is no longer active (idle/absolute expiry or revocation)`);
              subscriber.complete();
              return;
            }

            const current = await this.readSecurityVector(ctx);
            if (closed) return;
            if (!vectorsEqual(initialVector, current)) {
              this.logger.log(`closing connection ${connectionId} for user ${ctx.userId}: security vector changed since connect/last heartbeat`);
              subscriber.complete();
              return;
            }
            this.registry.touchHeartbeat(connectionId, current);
          })().catch((error) => {
            this.logger.error(`heartbeat failed for connection ${connectionId}, closing fail-closed: ${(error as Error).message}`, error as Error);
            if (!closed) subscriber.complete();
          });
        }, heartbeatMs);
      })().catch((error) => {
        // R1: the link dropped during setup; RealtimeSubscriber has already logged the loss once for every stream.
        if (!(error instanceof RealtimeLinkDownError)) {
          this.logger.error(`connection setup failed for ${connectionId}, closing: ${(error as Error).message}`, error as Error);
        }
        if (!closed) subscriber.complete();
      });

      return teardown;
    });
  }

  /**
   * R1: this instance's subscriber has no live Redis link. 503 + Retry-After before any stream opens; not logged per
   * request (a reconnecting fleet would flood the log), the subscriber logs the loss and the recovery once each.
   */
  private linkUnavailable(request: AuthenticatedRequest): HttpException {
    (request as unknown as { res?: { setHeader(name: string, value: string): void } }).res?.setHeader('Retry-After', String(REALTIME_LINK_DOWN_RETRY_AFTER_SECONDS));
    return new HttpException(
      { statusCode: HttpStatus.SERVICE_UNAVAILABLE, code: 'REALTIME_UNAVAILABLE', message: 'Live updates are temporarily unavailable. They will reconnect shortly.' },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }

  /** R3: this instance is draining its streams for a shutdown. Not logged per request: the drain logs once. */
  private shuttingDown(request: AuthenticatedRequest): HttpException {
    (request as unknown as { res?: { setHeader(name: string, value: string): void } }).res?.setHeader('Retry-After', String(REALTIME_SHUTDOWN_RETRY_AFTER_SECONDS));
    return new HttpException(
      { statusCode: HttpStatus.SERVICE_UNAVAILABLE, code: 'REALTIME_SHUTTING_DOWN', message: 'Live updates are moving to another server. They will reconnect shortly.' },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }

  /** Review F7: this API instance already holds REALTIME_MAX_CONNECTIONS_PER_INSTANCE streams. Same 429 + Retry-After contract as the per-user cap. */
  private instanceCapExceeded(request: AuthenticatedRequest, maxPerInstance: number): HttpException {
    this.logger.warn(`connection refused: this instance already holds REALTIME_MAX_CONNECTIONS_PER_INSTANCE (${maxPerInstance}) streams`);
    (request as unknown as { res?: { setHeader(name: string, value: string): void } }).res?.setHeader('Retry-After', String(REALTIME_CAP_RETRY_AFTER_SECONDS));
    return new HttpException(
      { statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'REALTIME_INSTANCE_LIMIT', message: 'Live updates are busy. They will reconnect shortly.' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /** Review F7: this organisation already holds its share of this instance's streams. Same 429 + Retry-After contract. */
  private organisationCapExceeded(request: AuthenticatedRequest, maxPerOrganisation: number): HttpException {
    this.logger.warn(`connection refused: this organisation already holds REALTIME_MAX_CONNECTIONS_PER_ORGANISATION (${maxPerOrganisation}) streams on this instance`);
    (request as unknown as { res?: { setHeader(name: string, value: string): void } }).res?.setHeader('Retry-After', String(REALTIME_CAP_RETRY_AFTER_SECONDS));
    return new HttpException(
      { statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'REALTIME_ORGANISATION_LIMIT', message: 'Live updates are busy. They will reconnect shortly.' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private capExceeded(request: AuthenticatedRequest, userId: string, maxPerUser: number): HttpException {
    this.logger.warn(`connection refused for user ${userId}: already at REALTIME_MAX_CONNECTIONS_PER_USER (${maxPerUser})`);
    (request as unknown as { res?: { setHeader(name: string, value: string): void } }).res?.setHeader('Retry-After', String(REALTIME_CAP_RETRY_AFTER_SECONDS));
    return new HttpException(
      { statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'REALTIME_CONNECTION_LIMIT', message: 'Too many live connections for this account. Close another tab or try again shortly.' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private async readSecurityVector(ctx: AuthenticatedRequest['authContext']): Promise<SecurityVersionVector> {
    return this.tenantContext.runInTenantContext({ organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, userId: ctx.userId, role: '' }, (manager) =>
      this.securityVersion.readVector(manager, { sessionId: ctx.sessionId!, userId: ctx.userId, organisationId: ctx.organisationId!, workspaceId: ctx.workspaceId }),
    );
  }

  /** Defense in depth — the channel is already user-specific, but an event's own scope is re-checked against the bound connection identity anyway, never assumed from the channel name alone (requirement 3.6/3.7). */
  private envelopeMatchesConnection(envelope: RealtimeEventEnvelope, ctx: AuthenticatedRequest['authContext']): boolean {
    if (envelope.organisationId !== ctx.organisationId) return false;
    if (envelope.targetUserId && envelope.targetUserId !== ctx.userId) return false;
    if (envelope.workspaceId && envelope.workspaceId !== ctx.workspaceId) return false;
    return true;
  }
}

function vectorsEqual(a: SecurityVersionVector, b: SecurityVersionVector): boolean {
  return (
    a.sessionVersion === b.sessionVersion &&
    a.userVersion === b.userVersion &&
    a.rolePermissionVersion === b.rolePermissionVersion &&
    a.workspaceMembershipVersion === b.workspaceMembershipVersion &&
    a.platformAdminVersion === b.platformAdminVersion &&
    a.organisationVersion === b.organisationVersion &&
    // SC-03: an override grant/revoke changes the effective permissions this connection was admitted with.
    a.permissionOverrideFingerprint === b.permissionOverrideFingerprint &&
    // §76a: a key added to or removed from a role-wide category changes a CEO's effective permissions.
    a.roleWideCatalogueFingerprint === b.roleWideCatalogueFingerprint
  );
}
