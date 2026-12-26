import { KNOWN_REALTIME_EVENT_TYPES, REALTIME_ENVELOPE_SCHEMA_VERSION, RealtimeEventEnvelope } from './realtime-envelope';
import { buildKillEnvelope, killDecisionFor, REALTIME_SESSION_KILL_TYPE, RealtimeKillTargetError } from './realtime-kill';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const OTHER_USER = '44444444-4444-4444-8444-444444444444';
const SESSION = '55555555-5555-4555-8555-555555555555';
const OTHER_SESSION = '66666666-6666-4666-8666-666666666666';

const conn = { userId: USER, organisationId: ORG, sessionId: SESSION };

describe('A11 session.kill frame', () => {
  it('is never a forwardable (outbox) event type', () => {
    expect(KNOWN_REALTIME_EVENT_TYPES.has(REALTIME_SESSION_KILL_TYPE)).toBe(false);
  });

  it('builds an envelope-shaped frame with ids only, on the user, with the selector in entityId', () => {
    const now = new Date('2026-12-26T10:00:00.000Z');
    const frame = buildKillEnvelope({ organisationId: ORG, userId: USER, scope: { kind: 'session', sessionId: SESSION } }, now);
    expect(frame).toEqual({
      version: REALTIME_ENVELOPE_SCHEMA_VERSION,
      eventId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      type: 'session.kill',
      organisationId: ORG,
      workspaceId: null,
      targetUserId: USER,
      entityId: `session:${SESSION}`,
      occurredAt: '2026-12-26T10:00:00.000Z',
    });
    expect(buildKillEnvelope({ organisationId: ORG, userId: USER, scope: { kind: 'all-sessions' } }).entityId).toBe('all');
    expect(buildKillEnvelope({ organisationId: ORG, userId: USER, scope: { kind: 'all-except', sessionId: SESSION } }).entityId).toBe(`except:${SESSION}`);
  });

  it('refuses anything not in UUID shape, without echoing the value', () => {
    const bad = [
      { organisationId: 'bad-org-xyz', userId: USER, scope: { kind: 'all-sessions' as const } },
      { organisationId: ORG, userId: `${USER}\n`, scope: { kind: 'all-sessions' as const } },
      { organisationId: ORG, userId: USER, scope: { kind: 'session' as const, sessionId: 'all' } },
      { organisationId: ORG, userId: USER, scope: { kind: 'all-except' as const, sessionId: `${SESSION}:x` } },
    ];
    for (const target of bad) {
      let thrown: unknown;
      try {
        buildKillEnvelope(target);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(RealtimeKillTargetError);
      expect((thrown as Error).message).not.toContain('xyz');
      expect((thrown as Error).message).not.toContain(SESSION);
    }
  });

  const frame = (over: Partial<RealtimeEventEnvelope>): RealtimeEventEnvelope => ({
    version: 1,
    eventId: 'e',
    type: REALTIME_SESSION_KILL_TYPE,
    organisationId: ORG,
    workspaceId: null,
    targetUserId: USER,
    entityId: 'all',
    occurredAt: '2026-12-26T10:00:00.000Z',
    ...over,
  });

  it('an ordinary event is not a kill', () => {
    expect(killDecisionFor(frame({ type: 'offer.sent' }), conn)).toBe('not-kill');
  });

  it('closes on all / this session / every session but another', () => {
    expect(killDecisionFor(frame({ entityId: 'all' }), conn)).toBe('close');
    expect(killDecisionFor(frame({ entityId: `session:${SESSION}` }), conn)).toBe('close');
    expect(killDecisionFor(frame({ entityId: `session:${SESSION.toUpperCase()}` }), conn)).toBe('close');
    expect(killDecisionFor(frame({ entityId: `except:${OTHER_SESSION}` }), conn)).toBe('close');
  });

  it('leaves the stream of another session, and of the kept session, open (never forwarded either way)', () => {
    expect(killDecisionFor(frame({ entityId: `session:${OTHER_SESSION}` }), conn)).toBe('ignore');
    expect(killDecisionFor(frame({ entityId: `except:${SESSION}` }), conn)).toBe('ignore');
  });

  it('ignores a frame for another user or another organisation', () => {
    expect(killDecisionFor(frame({ targetUserId: OTHER_USER }), conn)).toBe('ignore');
    expect(killDecisionFor(frame({ targetUserId: null }), conn)).toBe('ignore');
    expect(killDecisionFor(frame({ organisationId: OTHER_ORG }), conn)).toBe('ignore');
    expect(killDecisionFor(frame({}), { ...conn, organisationId: null })).toBe('ignore');
  });

  it('fails closed: an unreadable selector for this user, or a stream with no session id, closes', () => {
    for (const entityId of ['', 'everything', 'session:', 'session:not-a-uuid', `drop:${SESSION}`, `except:${SESSION}x`]) {
      expect(killDecisionFor(frame({ entityId }), conn)).toBe('close');
    }
    expect(killDecisionFor(frame({ entityId: `session:${OTHER_SESSION}` }), { ...conn, sessionId: undefined })).toBe('close');
    expect(killDecisionFor(frame({ entityId: `except:${SESSION}` }), { ...conn, sessionId: '' })).toBe('close');
  });
});
