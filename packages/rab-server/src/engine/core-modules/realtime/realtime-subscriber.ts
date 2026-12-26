import { Logger } from '@nestjs/common';
import type Redis from 'ioredis';

import { RealtimeEventEnvelope } from './realtime-envelope';
import { maskRedisSecrets, SUBSCRIBER_REDIS_OVERRIDES } from '../../worker-shared/redis-connection-profiles';

export type RealtimeMessageHandler = (envelope: RealtimeEventEnvelope, channel: string) => void;

/** R1: why the subscriber's Redis link went down. Log text and tests only; never a URL, a host or a password. */
export type RealtimeLinkLossReason = 'connection_closed' | 'connection_ended' | 'liveness_probe_failed';

export type RealtimeLinkLostListener = (reason: RealtimeLinkLossReason) => void;

/** R1: thrown by `subscribe()` while the link is down, or when the link was lost before the SUBSCRIBE was confirmed. */
export class RealtimeLinkDownError extends Error {
  constructor() {
    super('The realtime subscriber has no live Redis link');
    this.name = 'RealtimeLinkDownError';
  }
}

/**
 * R1: a link can be dead without the socket ever closing (a half-open TCP connection behind a NAT or a load balancer:
 * no FIN, no RST, and the OS keepalive takes hours). While at least one channel is subscribed, a PING goes out on the
 * subscriber connection this often; no reply within the timeout counts as a lost link. Nothing is sent while no channel
 * is subscribed (REALTIME_ENABLED=false, the default, or no open stream), so an idle API sends Redis nothing extra.
 */
export const REALTIME_LIVENESS_PROBE_INTERVAL_MS = 15_000;
export const REALTIME_LIVENESS_PROBE_TIMEOUT_MS = 5_000;

type LinkState = 'connecting' | 'up' | 'down' | 'closed';

export interface RealtimeSubscriberLogger {
  log(message: string): void;
  warn(message: string): void;
}

export interface RealtimeSubscriberOptions {
  onBadMessage?: (channel: string, raw: string, reason: string) => void;
  logger?: RealtimeSubscriberLogger;
  livenessProbeIntervalMs?: number;
  livenessProbeTimeoutMs?: number;
}

/**
 * The minimal internal subscriber abstraction Stage 2 requires — reusable,
 * unchanged, by the Stage 3 NestJS gateway (which will wrap this in its own
 * module/DI, never re-implement the connection/parsing logic). Deliberately
 * NOT a NestJS `@Injectable()` here: it needs to be directly `new`-able from
 * `rab-worker`'s own integration tests (plain functions, no Nest DI
 * container), and from a future gateway via a thin wrapper provider,
 * exactly like `TenantContextService`'s own plain-class-reused-by-both-
 * processes precedent.
 *
 * ONE dedicated connection per `RealtimeSubscriber` instance, created via
 * `baseClient.duplicate()` — ioredis's own documented mechanism for "clone
 * this client's connection options into an independent connection," never a
 * brand-new `new Redis(url)` call that would duplicate configuration. This
 * is required, not optional: once a connection issues `SUBSCRIBE`, ioredis
 * puts it into subscriber mode and refuses ordinary commands on it. A
 * gateway process subscribes ONCE per process instance (per the design
 * doc), never once per connected user — this class is deliberately
 * ignorant of "how many users care about this channel"; that multiplexing
 * is the gateway's job, not this abstraction's.
 *
 * Every incoming message is parsed and shape-validated BEFORE a handler
 * ever sees it — a malformed or truncated message (a corrupted publish, a
 * future incompatible version) is logged and dropped, never forwarded as
 * raw, unchecked JSON. This mirrors `validateAndBuildEnvelope`'s own
 * "never trust the wire" posture on the publish side.
 *
 * R1 (audit 2026-12-19 §4) — LINK LOSS FAILS CLOSED. Pub/Sub keeps no backlog: whatever is published while this
 * connection is down is gone, so a subscription that "survives" an outage looks alive but has silently missed events.
 *  - The link is `up` only between ioredis's `ready` and the next `close` / `end`, or a failed liveness probe (above).
 *  - On loss EVERY channel subscription is dropped (the handler map is cleared, and `autoResubscribe` is off, so ioredis
 *    does not quietly re-attach old channels after it reconnects) and every `onceLinkLost` listener fires once. The
 *    gateway closes each open stream from that listener; clients reconnect, which re-runs the whole guard (a session
 *    revoked meanwhile gets 401) and makes them re-fetch what they may have missed.
 *  - While the link is down `subscribe()` refuses (`RealtimeLinkDownError`). After `ready` it accepts again: recovery
 *    re-subscribes channels one stream at a time, as each client reconnects through the guard. A handler from before
 *    the outage is never re-attached, so nothing can be delivered on it again.
 *  - `linkGeneration` counts losses, so a caller can tell "the link I subscribed on" from "a later link".
 *  - Before the first `ready` (`connecting`) `subscribe()` queues as it always did (the worker's suites subscribe at
 *    once after construction); the gateway itself opens no stream until `linkUp`.
 * Logs carry the reason, counts and durations only; an ioredis error message is passed through `maskRedisSecrets`.
 */
export class RealtimeSubscriber {
  private readonly client: Redis;
  private readonly handlers = new Map<string, Set<RealtimeMessageHandler>>();
  /** A channel's SUBSCRIBE until Redis confirms it: a second handler on the same channel waits for the same reply. */
  private readonly pendingSubscribes = new Map<string, Promise<void>>();
  private readonly linkLostListeners = new Set<RealtimeLinkLostListener>();
  private readonly onBadMessage: (channel: string, raw: string, reason: string) => void;
  private readonly logger: RealtimeSubscriberLogger;
  private readonly probeTimeoutMs: number;
  private readonly probeTimer: NodeJS.Timeout;
  private state: LinkState = 'connecting';
  private generation = 0;
  private downSinceMs = 0;
  private errorLoggedThisOutage = false;
  private probeInFlight = false;

  constructor(baseClient: Redis, opts: RealtimeSubscriberOptions = {}) {
    // `.duplicate()` inherits the BASE client's options verbatim unless overridden — if that base
    // is a fail-fast hot-path cache client (e.g. `AuthCacheRedisClientProvider`: `enableOfflineQueue:
    // false`, `commandTimeout: 150`, `maxRetriesPerRequest: 1`), a `subscribe()` issued immediately
    // after construction races the new connection's own async handshake and throws "Stream isn't
    // writeable" — found live, deterministically, the FIRST time any test tried it. A long-lived
    // subscriber connection should wait/queue until connected, never fail fast like a cache read:
    // override exactly the settings that make the inherited profile wrong for this different
    // connection role, nothing else (still the same host/port/auth/TLS as the base).
    // R1: `autoResubscribe: false` — after a reconnect no channel of the dead link comes back by itself (see above).
    this.client = baseClient.duplicate({ ...SUBSCRIBER_REDIS_OVERRIDES, autoResubscribe: false });
    this.onBadMessage = opts.onBadMessage ?? (() => undefined);
    this.logger = opts.logger ?? new Logger('RealtimeSubscriber');
    this.probeTimeoutMs = opts.livenessProbeTimeoutMs ?? REALTIME_LIVENESS_PROBE_TIMEOUT_MS;
    this.client.on('message', (channel: string, raw: string) => this.dispatch(channel, raw));
    this.client.on('ready', () => this.onReady());
    this.client.on('close', () => this.onLinkLost('connection_closed'));
    this.client.on('end', () => this.onLinkLost('connection_ended'));
    this.client.on('error', (error: Error) => this.onError(error));
    this.probeTimer = setInterval(() => void this.probe(), opts.livenessProbeIntervalMs ?? REALTIME_LIVENESS_PROBE_INTERVAL_MS);
    this.probeTimer.unref?.();
  }

  /** True only while the subscriber connection is ready and no loss has been seen since. */
  get linkUp(): boolean {
    return this.state === 'up';
  }

  /** Increments on every link loss. A subscription made under one generation is gone in every later one. */
  get linkGeneration(): number {
    return this.generation;
  }

  /**
   * Calls `listener` once, on the next link loss (listeners are dropped when they fire). Returns the function that
   * removes it. Check `linkUp` / `linkGeneration` as well: a listener added while the link is already down only hears
   * the loss after the next recovery.
   */
  onceLinkLost(listener: RealtimeLinkLostListener): () => void {
    if (this.state === 'closed') return () => undefined;
    this.linkLostListeners.add(listener);
    return () => {
      this.linkLostListeners.delete(listener);
    };
  }

  async subscribe(channel: string, handler: RealtimeMessageHandler): Promise<void> {
    if (this.state === 'closed') throw new Error('RealtimeSubscriber is closed');
    if (this.state === 'down') throw new RealtimeLinkDownError();
    const generation = this.generation;

    let set = this.handlers.get(channel);
    let pending = this.pendingSubscribes.get(channel);
    if (!set) {
      const own = new Set<RealtimeMessageHandler>();
      set = own;
      this.handlers.set(channel, own);
      const request = this.client.subscribe(channel).then(() => undefined);
      pending = request;
      this.pendingSubscribes.set(channel, request);
      request.then(
        () => {
          if (this.pendingSubscribes.get(channel) === request) this.pendingSubscribes.delete(channel);
        },
        () => {
          // A refused SUBSCRIBE must never leave a channel entry behind: a later handler would join it, return
          // successfully, and receive nothing.
          if (this.pendingSubscribes.get(channel) === request) this.pendingSubscribes.delete(channel);
          if (this.handlers.get(channel) === own) this.handlers.delete(channel);
        },
      );
    }
    set.add(handler);

    try {
      if (pending) await pending;
    } catch (error) {
      set.delete(handler);
      throw error;
    }

    if (this.generation !== generation) {
      // The link was lost before Redis confirmed this SUBSCRIBE. The handler map of that link is already gone; ioredis
      // re-sends an unanswered command after it reconnects, which can leave the channel subscribed with no handler.
      if (!this.handlers.has(channel) && this.state === 'up') this.client.unsubscribe(channel).catch(() => undefined);
      throw new RealtimeLinkDownError();
    }
  }

  async unsubscribe(channel: string, handler: RealtimeMessageHandler): Promise<void> {
    const existing = this.handlers.get(channel);
    // No entry, or an entry of a later link generation that this handler never joined: nothing of its own to remove.
    if (!existing || !existing.delete(handler)) return;
    if (existing.size === 0) {
      this.handlers.delete(channel);
      await this.client.unsubscribe(channel);
    }
  }

  async close(): Promise<void> {
    if (this.state === 'closed') return;
    const wasUp = this.state === 'up';
    this.state = 'closed';
    clearInterval(this.probeTimer);
    this.handlers.clear();
    this.pendingSubscribes.clear();
    this.linkLostListeners.clear();
    if (!wasUp) {
      // No live link to close gracefully: a QUIT behind a queued command would wait for a Redis that may never answer.
      this.client.disconnect();
      return;
    }
    try {
      await this.client.quit();
    } catch {
      // Already closed (e.g. a test or caller forced a disconnect on this exact connection
      // earlier) — `quit()` on a connection ioredis considers already ended throws "Connection is
      // closed," which is exactly the state this method was trying to reach anyway.
      this.client.disconnect();
    }
  }

  private onReady(): void {
    if (this.state === 'closed') return;
    const wasDown = this.state === 'down';
    this.state = 'up';
    this.errorLoggedThisOutage = false;
    if (wasDown) {
      this.logger.log(`realtime subscriber: Redis link restored after ${Date.now() - this.downSinceMs} ms; new streams are accepted again (each client re-authenticates and resyncs)`);
    }
  }

  private onLinkLost(reason: RealtimeLinkLossReason): void {
    if (this.state !== 'up') return;
    this.state = 'down';
    this.generation += 1;
    this.downSinceMs = Date.now();
    const channels = this.handlers.size;
    this.handlers.clear();
    this.pendingSubscribes.clear();
    const listeners = [...this.linkLostListeners];
    this.linkLostListeners.clear();
    this.logger.warn(`realtime subscriber: Redis link lost (${reason}); dropped ${channels} channel subscription(s) and closing ${listeners.length} open stream(s) so their clients reconnect and resync`);
    for (const listener of listeners) {
      try {
        listener(reason);
      } catch (error) {
        this.logger.warn(`realtime subscriber: a link-loss listener failed: ${maskRedisSecrets((error as Error).message)}`);
      }
    }
  }

  private onError(error: Error): void {
    // ioredis emits 'error' on every failed reconnect attempt; one line per outage is enough.
    if (this.errorLoggedThisOutage || this.state === 'closed') return;
    this.errorLoggedThisOutage = true;
    this.logger.warn(`realtime subscriber: Redis connection error: ${maskRedisSecrets(error.message)}`);
  }

  private async probe(): Promise<void> {
    if (this.state !== 'up' || this.probeInFlight || this.handlers.size === 0) return;
    this.probeInFlight = true;
    const generation = this.generation;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.client.ping(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('liveness probe timed out')), this.probeTimeoutMs);
        }),
      ]);
    } catch {
      if (this.state === 'up' && this.generation === generation) {
        this.onLinkLost('liveness_probe_failed');
        // A fresh connection, through the inherited retryStrategy; its 'ready' brings the link back up.
        this.client.disconnect(true);
      }
    } finally {
      if (timer) clearTimeout(timer);
      this.probeInFlight = false;
    }
  }

  private dispatch(channel: string, raw: string): void {
    const handlers = this.handlers.get(channel);
    if (!handlers || handlers.size === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.onBadMessage(channel, raw, 'invalid_json');
      return;
    }

    const shapeError = findEnvelopeShapeError(parsed);
    if (shapeError) {
      this.onBadMessage(channel, raw, shapeError);
      return;
    }

    const envelope = parsed as RealtimeEventEnvelope;
    for (const handler of handlers) handler(envelope, channel);
  }
}

function findEnvelopeShapeError(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return 'not_an_object';
  const v = value as Record<string, unknown>;
  if (typeof v.version !== 'number') return 'missing_version';
  if (typeof v.eventId !== 'string' || !v.eventId) return 'missing_event_id';
  if (typeof v.type !== 'string' || !v.type) return 'missing_type';
  if (typeof v.organisationId !== 'string' || !v.organisationId) return 'missing_organisation_id';
  if (typeof v.entityId !== 'string' || !v.entityId) return 'missing_entity_id';
  if (typeof v.occurredAt !== 'string' || !v.occurredAt) return 'missing_occurred_at';
  if (v.workspaceId !== null && typeof v.workspaceId !== 'string') return 'invalid_workspace_id';
  if (v.targetUserId !== null && typeof v.targetUserId !== 'string') return 'invalid_target_user_id';
  return null;
}
