import { Injectable } from '@nestjs/common';

import { SecurityVersionVector } from '../auth/services/security-version.service';
import { closeStreamsInStaggeredBatches, StaggeredCloseResult, StreamCloser } from '../../utils/staggered-stream-close';

/**
 * Per-connection state the Stage 3 gateway tracks — nothing more. Deliberately NOT a source of
 * authorization truth: every field here is a COPY of what `JwtAuthGuard` already verified at
 * connect time (or a later heartbeat re-check), never re-derived or trusted independently. See
 * `realtime-gateway.controller.ts`'s own doc comment for the full connection lifecycle.
 */
export interface RealtimeConnectionRecord {
  connectionId: string;
  userId: string;
  organisationId: string;
  workspaceId: string | null;
  sessionId: string;
  transport: 'sse';
  connectedAt: Date;
  lastHeartbeatAt: Date;
  /**
   * Captured at connect time (or last successful heartbeat) — compared against a fresh `readVector()` call to detect
   * mid-connection revocation without redoing the full security-snapshot build. `null` only for the instant between
   * the synchronous slot reservation (C1b: the per-user cap is claimed before the stream opens) and the first async read.
   */
  securityVector: SecurityVersionVector | null;
}

/**
 * Bounded, in-memory, per-API-instance connection tracking. Never consulted as permission
 * authority (`REALTIME_MAX_CONNECTIONS_PER_USER` is the only decision made FROM this registry's
 * own data — everything else is PostgreSQL's job) — this exists purely so a connection's teardown
 * path (disconnect, revocation, heartbeat failure) has something concrete to clean up, and so one
 * user's own fan-out can be bounded. Memory is bounded because every `register()` is paired with
 * exactly one later `unregister()` on the same connection's teardown — never accumulates.
 */
@Injectable()
export class RealtimeConnectionRegistryService {
  private readonly connections = new Map<string, RealtimeConnectionRecord>();
  /** R3: how to end each open stream on shutdown (a planned close: a `: reconnect` comment, then the end of the stream). */
  private readonly closers = new Map<string, StreamCloser>();
  private isDraining = false;

  /** `close` ends this stream for the shutdown drain; it is dropped with the record on `unregister()`. */
  register(record: RealtimeConnectionRecord, close?: StreamCloser): void {
    this.connections.set(record.connectionId, record);
    if (close) this.closers.set(record.connectionId, close);
  }

  unregister(connectionId: string): void {
    this.connections.delete(connectionId);
    this.closers.delete(connectionId);
  }

  /**
   * R3: true from the moment the shutdown drain starts. The gateway refuses every new stream from then on (503 +
   * Retry-After, before it opens), so a stream can never be opened on an instance that is about to close it.
   */
  get draining(): boolean {
    return this.isDraining;
  }

  /**
   * R3: the shutdown drain. Marks the registry draining (synchronously, before the first await), then ends this
   * instance's open streams in staggered batches within `budgetMs` (`staggered-stream-close.ts`). Fail closed: a closer
   * that throws makes every remaining stream close at once, and the error is re-thrown for the caller to log; the HTTP
   * shutdown's `closeAllConnections()` ends anything still left at the socket.
   */
  drainStreams(budgetMs: number, options: { sleep?: (ms: number) => Promise<void> } = {}): Promise<StaggeredCloseResult> {
    this.isDraining = true;
    // Oldest stream first (Map keeps insertion order): a stream opened just before the signal goes last.
    return closeStreamsInStaggeredBatches(() => [...this.closers.values()], { budgetMs, sleep: options.sleep });
  }

  get(connectionId: string): RealtimeConnectionRecord | undefined {
    return this.connections.get(connectionId);
  }

  touchHeartbeat(connectionId: string, securityVector: SecurityVersionVector): void {
    const record = this.connections.get(connectionId);
    if (record) {
      record.lastHeartbeatAt = new Date();
      record.securityVector = securityVector;
    }
  }

  countForUser(userId: string): number {
    let count = 0;
    for (const record of this.connections.values()) {
      if (record.userId === userId) count++;
    }
    return count;
  }

  /** Connections of one organisation on this instance (review F7: the per-organisation share of the instance pool). */
  countForOrganisation(organisationId: string): number {
    let count = 0;
    for (const record of this.connections.values()) {
      if (record.organisationId === organisationId) count++;
    }
    return count;
  }

  /** Total connections across every user — used only for observability/benchmarking, never an authorization decision. */
  get size(): number {
    return this.connections.size;
  }
}
