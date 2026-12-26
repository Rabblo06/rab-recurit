import { Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { EntityManager } from 'typeorm';

import { AfterCommitPublisher } from '../after-commit/after-commit-publisher';
import { AuthCacheRedisClientProvider } from '../auth/services/auth-cache-redis-client.provider';
import { EnvironmentService } from '../environment/environment.service';
import { realtimeUserChannel } from './realtime-envelope';
import { buildKillEnvelope, RealtimeKillTarget } from './realtime-kill';

/** Targets one call publishes; beyond it the rest are left to the heartbeat backstop (logged as a count). */
export const REALTIME_KILL_MAX_TARGETS = 1_000;
/** Kill publishes held for ONE transaction (each may carry up to REALTIME_KILL_MAX_TARGETS targets). */
export const REALTIME_KILL_MAX_PER_TRANSACTION = 50;
/** Process-wide kill publishes in flight; beyond it a publish is not attempted (heartbeat backstop). */
export const REALTIME_KILL_MAX_IN_FLIGHT = 200;
/** Upper bound on one publish (the request-path Redis profile already fails fast; this is the outer guard). */
export const REALTIME_KILL_PUBLISH_TIMEOUT_MS = 2_000;

/** Why the streams are closed: a code for the warning line only, never sent to Redis or the client. */
export type RealtimeKillReason =
  | 'session_revoked'
  | 'user_sessions_revoked'
  | 'other_sessions_revoked'
  | 'organisation_sessions_revoked'
  | 'security_version_bumped'
  | 'platform_admin_revoked'
  | 'mfa_reset';

class RealtimeKillUnavailableError extends Error {
  override readonly name = 'RealtimeKillUnavailableError';
}

export interface RealtimeKillPublisherDeps {
  readonly redis: Pick<Redis, 'status' | 'pipeline'>;
  readonly nodeEnv: string;
  readonly enabled: boolean;
  readonly logger: { warn(message: string): void };
  readonly timeoutMs?: number;
}

/**
 * A11 (a): closes a revoked session's open realtime streams right after the revoke commits, instead of up to one heartbeat
 * (30 s) later. Plain class; the Nest wrapper below owns the Redis client. Main's rules for (a), 26 Dec:
 *
 *  - NEVER inside the transaction, NEVER after a rollback: `killAfterCommit` registers on the engine `AfterCommitPublisher`
 *    (fired only from the OUTERMOST commit; any rollback on the query runner, savepoint included, discards it). With no
 *    open transaction the revoke has already committed, so the publish starts at once (detached).
 *  - NEVER fails or delays the revoke: every path is detached and swallowed. A failed PUBLISH is one warning line with
 *    the reason code, the target count and the error NAME only (no ids, no channel, no message). The heartbeat closes
 *    the stream anyway.
 *  - One pipelined PUBLISH per call (a `session.kill` frame per target on `crewflow:{env}:rt:user:{userId}`), bounded
 *    in targets, per transaction, in flight and in time. A no-op while REALTIME_ENABLED is false (no gateway to tell).
 *  - The frame carries ids only (organisation, user, session selector): no reason, no actor, no token or hash. The
 *    gateway never forwards it (realtime-kill.ts).
 */
export class RealtimeKillPublisher {
  private readonly afterCommit: AfterCommitPublisher;
  private readonly timeoutMs: number;
  private inFlight = 0;

  constructor(private readonly deps: RealtimeKillPublisherDeps) {
    this.timeoutMs = deps.timeoutMs ?? REALTIME_KILL_PUBLISH_TIMEOUT_MS;
    this.afterCommit = new AfterCommitPublisher({
      maxPerTransaction: REALTIME_KILL_MAX_PER_TRANSACTION,
      maxInFlight: REALTIME_KILL_MAX_IN_FLIGHT,
      // The task below catches its own failure; this line is only for a failure the task did not anticipate.
      failureMessage: (name) => `realtime kill publish failed (${name}); open streams close at their next heartbeat`,
      logger: deps.logger,
    });
  }

  /**
   * Registers the kill for after `manager`'s outermost commit (or starts it now with no open transaction). Never throws,
   * never awaits Redis. Returns whether a publish was registered or started (false: disabled, nothing valid, or a bound).
   */
  killAfterCommit(manager: EntityManager, targets: readonly RealtimeKillTarget[], reason: RealtimeKillReason): boolean {
    try {
      if (!this.deps.enabled || targets.length === 0) return false;
      const frames = this.framesFor(targets, reason);
      if (frames.length === 0) return false;
      const task = (): Promise<void> => this.publish(frames, reason);
      const runner = manager.queryRunner;
      if (runner && !runner.isReleased && runner.isTransactionActive) {
        const registered = this.afterCommit.defer(manager, task);
        if (!registered) this.deps.logger.warn(`realtime kill not registered (${reason}): the per-transaction bound was reached; open streams close at their next heartbeat`);
        return registered;
      }
      void task();
      return true;
    } catch (error) {
      this.deps.logger.warn(`realtime kill not registered (${reason}, ${(error as Error)?.name ?? 'Error'}); open streams close at their next heartbeat`);
      return false;
    }
  }

  /** Publishes currently in flight (tests / diagnostics). */
  get inFlightCount(): number {
    return this.inFlight;
  }

  private framesFor(targets: readonly RealtimeKillTarget[], reason: RealtimeKillReason): Array<{ channel: string; message: string }> {
    const frames: Array<{ channel: string; message: string }> = [];
    let refused = 0;
    for (const target of targets.slice(0, REALTIME_KILL_MAX_TARGETS)) {
      try {
        const envelope = buildKillEnvelope(target);
        frames.push({ channel: realtimeUserChannel(this.deps.nodeEnv, envelope.targetUserId!), message: JSON.stringify(envelope) });
      } catch {
        refused++;
      }
    }
    const skipped = Math.max(0, targets.length - REALTIME_KILL_MAX_TARGETS);
    if (refused > 0 || skipped > 0) {
      this.deps.logger.warn(`realtime kill (${reason}): ${refused} target(s) refused (not UUIDs), ${skipped} beyond the bound; those streams close at their next heartbeat`);
    }
    return frames;
  }

  /** Never rejects. */
  private async publish(frames: ReadonlyArray<{ channel: string; message: string }>, reason: RealtimeKillReason): Promise<void> {
    if (this.inFlight >= REALTIME_KILL_MAX_IN_FLIGHT) {
      this.deps.logger.warn(`realtime kill not sent (${reason}): ${REALTIME_KILL_MAX_IN_FLIGHT} publishes already in flight; open streams close at their next heartbeat`);
      return;
    }
    this.inFlight++;
    let timer: NodeJS.Timeout | undefined;
    try {
      if (this.deps.redis.status !== 'ready') throw new RealtimeKillUnavailableError();
      const pipeline = this.deps.redis.pipeline();
      for (const frame of frames) pipeline.publish(frame.channel, frame.message);
      const pending = pipeline.exec();
      pending.catch(() => undefined); // abandoned by the timeout: never an unhandled rejection
      const results = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new RealtimeKillUnavailableError()), this.timeoutMs);
          timer.unref?.();
        }),
      ]);
      const failed = (results ?? []).find(([error]) => error);
      if (failed) throw failed[0];
    } catch (error) {
      this.deps.logger.warn(`realtime kill publish failed (${reason}, ${frames.length} target(s), ${(error as Error)?.name ?? 'Error'}); open streams close at their next heartbeat`);
    } finally {
      if (timer) clearTimeout(timer);
      this.inFlight--;
    }
  }
}

/**
 * The Nest wrapper: the API's request-path Redis client (`AuthCacheRedisClientProvider`, fail-fast profile: no offline
 * queue, 150 ms command timeout). Wiring it into `AuthModule` (providers + exports) and the revoke call sites is the
 * follow-up after #499 (plan-docs/other-A11-PLAN.md §call sites).
 */
@Injectable()
export class RealtimeKillService {
  private readonly publisher: RealtimeKillPublisher;

  constructor(redis: AuthCacheRedisClientProvider, env: EnvironmentService) {
    const logger = new Logger('RealtimeKill');
    this.publisher = new RealtimeKillPublisher({
      redis: redis.client,
      nodeEnv: env.get('NODE_ENV'),
      enabled: env.get('REALTIME_ENABLED') === true,
      logger: { warn: (message) => logger.warn(message) },
    });
  }

  /** See `RealtimeKillPublisher.killAfterCommit`. Never throws, never waits for Redis. */
  killAfterCommit(manager: EntityManager, targets: readonly RealtimeKillTarget[], reason: RealtimeKillReason): boolean {
    return this.publisher.killAfterCommit(manager, targets, reason);
  }
}
