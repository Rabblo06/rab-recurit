import { randomUUID } from 'node:crypto';

import { KNOWN_REALTIME_EVENT_TYPES, REALTIME_ENVELOPE_SCHEMA_VERSION, RealtimeEventEnvelope } from './realtime-envelope';

/**
 * A11 (owner, 26 Dec; plan-docs/other-A11-PLAN.md option (a)): the "close this stream now" frame the API publishes on a
 * user's realtime channel right after a session revoke commits. Plain module, no Nest.
 *
 *  - The frame is an ordinary envelope in shape (it passes `RealtimeSubscriber`'s shape check unchanged), with
 *    `type: 'session.kill'`. The gateway recognises that type BEFORE any other handling and never forwards the frame or
 *    any part of it to the client: the only effect is that the matching streams end (`subscriber.complete()`), and the
 *    client reconnects through `JwtAuthGuard`, which refuses the revoked session (401).
 *  - `session.kill` is NOT in `KNOWN_REALTIME_EVENT_TYPES`, so the outbox publisher (Worker) refuses an outbox row of
 *    that type as poison: the only way to send one is the direct, after-commit publish in `RealtimeKillService`.
 *  - Which streams it closes is in `entityId`, a selector: `all` (every stream of the user), `session:<uuid>` (the
 *    streams of one session) or `except:<uuid>` (every stream but those of one session, e.g. "sign out other devices").
 *  - Redis is private and is never an authorisation boundary. A forged frame can only close streams (the safe
 *    direction): it can never open one, deliver data or extend a session. A malformed selector therefore closes the
 *    stream (fail closed) rather than leaving it open.
 *  - Best effort: the 30 s heartbeat (session liveness + security vector) stays the backstop for a lost frame.
 */
export const REALTIME_SESSION_KILL_TYPE = 'session.kill';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RealtimeKillScope =
  | { readonly kind: 'all-sessions' }
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'all-except'; readonly sessionId: string };

export interface RealtimeKillTarget {
  readonly organisationId: string;
  readonly userId: string;
  readonly scope: RealtimeKillScope;
}

export class RealtimeKillTargetError extends Error {
  override readonly name = 'RealtimeKillTargetError';
}

function selectorOf(scope: RealtimeKillScope): string {
  switch (scope.kind) {
    case 'all-sessions':
      return 'all';
    case 'session':
      return `session:${scope.sessionId.toLowerCase()}`;
    case 'all-except':
      return `except:${scope.sessionId.toLowerCase()}`;
    default:
      throw new RealtimeKillTargetError('unknown kill scope');
  }
}

/** The frame for one target. Throws `RealtimeKillTargetError` (no values in the message) for anything not in UUID shape. */
export function buildKillEnvelope(target: RealtimeKillTarget, now: Date = new Date()): RealtimeEventEnvelope {
  if (!UUID.test(target.organisationId)) throw new RealtimeKillTargetError('organisation id is not a UUID');
  if (!UUID.test(target.userId)) throw new RealtimeKillTargetError('user id is not a UUID');
  if (target.scope.kind !== 'all-sessions' && !UUID.test(target.scope.sessionId)) throw new RealtimeKillTargetError('session id is not a UUID');
  return {
    version: REALTIME_ENVELOPE_SCHEMA_VERSION,
    eventId: randomUUID(),
    type: REALTIME_SESSION_KILL_TYPE,
    organisationId: target.organisationId.toLowerCase(),
    workspaceId: null,
    targetUserId: target.userId.toLowerCase(),
    entityId: selectorOf(target.scope),
    occurredAt: now.toISOString(),
  };
}

export interface RealtimeKillConnection {
  readonly userId: string;
  readonly organisationId?: string | null;
  readonly sessionId?: string | null;
}

/**
 * What a gateway stream does with a frame off its channel:
 *  - `not-kill`: an ordinary event; the normal scope check and delivery apply.
 *  - `ignore`: a kill frame addressed to another user or organisation (never this stream's): dropped, never forwarded.
 *  - `close`: end this stream now. Never forwarded either.
 */
export type RealtimeKillDecision = 'not-kill' | 'ignore' | 'close';

const same = (a: string | null | undefined, b: string | null | undefined): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

export function killDecisionFor(envelope: RealtimeEventEnvelope, connection: RealtimeKillConnection): RealtimeKillDecision {
  if (envelope.type !== REALTIME_SESSION_KILL_TYPE) return 'not-kill';
  if (!same(envelope.targetUserId, connection.userId) || !same(envelope.organisationId, connection.organisationId)) return 'ignore';
  const selector = envelope.entityId;
  if (selector === 'all') return 'close';
  const match = /^(session|except):(.+)$/.exec(selector);
  // Fail closed: a kill frame for this user that cannot be read ends the stream (the client reconnects through the guard).
  if (!match || !UUID.test(match[2]!)) return 'close';
  // No session id bound to this stream: it cannot be shown NOT to be the revoked session, so it closes.
  if (typeof connection.sessionId !== 'string' || !connection.sessionId) return 'close';
  const isThisSession = same(match[2], connection.sessionId);
  return match[1] === 'session' ? (isThisSession ? 'close' : 'ignore') : isThisSession ? 'ignore' : 'close';
}

// Load-time guard: the kill type must never become an outbox (Worker-published, client-forwarded) event type.
if (KNOWN_REALTIME_EVENT_TYPES.has(REALTIME_SESSION_KILL_TYPE)) {
  throw new Error(`${REALTIME_SESSION_KILL_TYPE} must not be a known (forwardable) realtime event type`);
}
