import { REALTIME_KILL_MAX_TARGETS, RealtimeKillPublisher, RealtimeKillService } from './realtime-kill.service';
import { realtimeUserChannel } from './realtime-envelope';
import { RealtimeKillTarget } from './realtime-kill';

/**
 * A11 (a), main's rules (26 Dec): the kill is published only AFTER the outermost commit, dropped on rollback, never inside
 * the transaction; a failed PUBLISH is one warning with names only and never reaches the revoke; disabled = no-op.
 */
const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '33333333-3333-4333-8333-333333333333';
const USER2 = '44444444-4444-4444-8444-444444444444';
const SESSION = '55555555-5555-4555-8555-555555555555';

type Sub = { afterTransactionCommit: (e: { queryRunner: unknown }) => unknown; afterTransactionRollback: (e: { queryRunner: unknown }) => unknown };
const flush = () => new Promise((r) => setImmediate(r));

function tx() {
  const subscribers: Sub[] = [];
  const runner = { isReleased: false, isTransactionActive: true };
  const manager = { queryRunner: runner, connection: { subscribers } } as never;
  return {
    manager,
    commit: (outermost = true) => {
      runner.isTransactionActive = !outermost;
      subscribers.forEach((s) => s.afterTransactionCommit({ queryRunner: runner }));
    },
    rollback: () => {
      runner.isTransactionActive = false;
      subscribers.forEach((s) => s.afterTransactionRollback({ queryRunner: runner }));
    },
  };
}

function fakeRedis(exec: () => Promise<Array<[Error | null, unknown]>> = async () => []) {
  const published: Array<{ channel: string; message: string }> = [];
  const redis = {
    status: 'ready',
    pipeline: jest.fn(() => {
      const batch: Array<{ channel: string; message: string }> = [];
      const p = {
        publish: (channel: string, message: string) => {
          batch.push({ channel, message });
          return p;
        },
        exec: async () => {
          const result = await exec();
          published.push(...batch);
          return result;
        },
      };
      return p;
    }),
  };
  return { redis, published };
}

function publisher(over: { exec?: () => Promise<Array<[Error | null, unknown]>>; enabled?: boolean; timeoutMs?: number } = {}) {
  const { redis, published } = fakeRedis(over.exec);
  const warnings: string[] = [];
  const p = new RealtimeKillPublisher({ redis: redis as never, nodeEnv: 'test', enabled: over.enabled ?? true, logger: { warn: (m) => void warnings.push(m) }, timeoutMs: over.timeoutMs });
  return { p, redis, published, warnings };
}

const one: RealtimeKillTarget[] = [{ organisationId: ORG, userId: USER, scope: { kind: 'session', sessionId: SESSION } }];

describe('RealtimeKillPublisher (A11 a)', () => {
  it('publishes nothing inside the transaction; one frame per target on the user channel after the outermost commit', async () => {
    const { p, published, redis } = publisher();
    const t = tx();
    expect(p.killAfterCommit(t.manager, [...one, { organisationId: ORG, userId: USER2, scope: { kind: 'all-sessions' } }], 'session_revoked')).toBe(true);
    await flush();
    expect(redis.pipeline).not.toHaveBeenCalled();
    t.commit(false); // a savepoint release is not the commit
    await flush();
    expect(redis.pipeline).not.toHaveBeenCalled();
    t.commit();
    await flush();
    expect(published.map((f) => f.channel)).toEqual([realtimeUserChannel('test', USER), realtimeUserChannel('test', USER2)]);
    expect(JSON.parse(published[0]!.message)).toMatchObject({ type: 'session.kill', organisationId: ORG, targetUserId: USER, entityId: `session:${SESSION}`, workspaceId: null });
    expect(JSON.parse(published[1]!.message)).toMatchObject({ entityId: 'all', targetUserId: USER2 });
  });

  it('the frame carries ids only: no reason, actor, token or hash', async () => {
    const { p, published } = publisher();
    const t = tx();
    p.killAfterCommit(t.manager, one, 'mfa_reset');
    t.commit();
    await flush();
    expect(Object.keys(JSON.parse(published[0]!.message)).sort()).toEqual(['entityId', 'eventId', 'occurredAt', 'organisationId', 'targetUserId', 'type', 'version', 'workspaceId']);
    expect(published[0]!.message).not.toContain('mfa_reset');
  });

  it('a rollback drops the kill: nothing is ever published for it', async () => {
    const { p, redis } = publisher();
    const t = tx();
    p.killAfterCommit(t.manager, one, 'session_revoked');
    t.rollback();
    await flush();
    t.commit(); // a later commit broadcast on the same runner must not resurrect it
    await flush();
    expect(redis.pipeline).not.toHaveBeenCalled();
  });

  it('with no open transaction the revoke already committed: publishes at once, detached', async () => {
    const { p, published } = publisher();
    expect(p.killAfterCommit({ queryRunner: undefined } as never, one, 'session_revoked')).toBe(true);
    await flush();
    expect(published).toHaveLength(1);
  });

  it('a failed PUBLISH never reaches the caller: one warning, reason + count + error NAME only', async () => {
    const secret = `boom ${SESSION} redis://crewflow:abc@rab-redis:6379`;
    for (const exec of [async () => Promise.reject(new TypeError(secret)), async () => [[new RangeError(secret), null]] as Array<[Error | null, unknown]>]) {
      const { p, warnings } = publisher({ exec });
      const t = tx();
      expect(() => p.killAfterCommit(t.manager, one, 'user_sessions_revoked')).not.toThrow();
      expect(() => t.commit()).not.toThrow();
      await flush();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/^realtime kill publish failed \(user_sessions_revoked, 1 target\(s\), (TypeError|RangeError)\)/);
      expect(warnings[0]).not.toContain(SESSION);
      expect(warnings[0]).not.toContain(USER);
      expect(warnings[0]).not.toContain('redis://');
      expect(p.inFlightCount).toBe(0);
    }
  });

  it('Redis not ready: not attempted, one warning', async () => {
    const { p, redis, warnings } = publisher();
    redis.status = 'end';
    p.killAfterCommit({ queryRunner: undefined } as never, one, 'session_revoked');
    await flush();
    expect(redis.pipeline).not.toHaveBeenCalled();
    expect(warnings[0]).toContain('RealtimeKillUnavailableError');
  });

  it('a hanging Redis is cut off by the timeout and logged; the revoke never waits', async () => {
    const { p, warnings } = publisher({ exec: () => new Promise(() => undefined), timeoutMs: 5 });
    p.killAfterCommit({ queryRunner: undefined } as never, one, 'session_revoked');
    await new Promise((r) => setTimeout(r, 30));
    expect(warnings[0]).toContain('RealtimeKillUnavailableError');
    expect(p.inFlightCount).toBe(0);
  });

  it('REALTIME_ENABLED false: a no-op (nothing registered, nothing published)', async () => {
    const { p, redis } = publisher({ enabled: false });
    const t = tx();
    expect(p.killAfterCommit(t.manager, one, 'session_revoked')).toBe(false);
    t.commit();
    await flush();
    expect(redis.pipeline).not.toHaveBeenCalled();
  });

  it('a target not in UUID shape is refused before Redis and counted, without its value in the log', async () => {
    const { p, published, warnings } = publisher();
    p.killAfterCommit({ queryRunner: undefined } as never, [...one, { organisationId: ORG, userId: 'not-a-uuid', scope: { kind: 'all-sessions' } }], 'session_revoked');
    await flush();
    expect(published).toHaveLength(1);
    expect(warnings).toEqual([expect.stringContaining('1 target(s) refused')]);
    expect(warnings[0]).not.toContain('not-a-uuid');
  });

  it(`at most ${REALTIME_KILL_MAX_TARGETS} targets per call; the rest are counted (heartbeat backstop)`, async () => {
    const { p, published, warnings } = publisher();
    const many = Array.from({ length: REALTIME_KILL_MAX_TARGETS + 3 }, () => one[0]!);
    p.killAfterCommit({ queryRunner: undefined } as never, many, 'organisation_sessions_revoked');
    await flush();
    expect(published).toHaveLength(REALTIME_KILL_MAX_TARGETS);
    expect(warnings[0]).toContain('3 beyond the bound');
  });

  it('nothing to kill: false, no Redis call', async () => {
    const { p, redis } = publisher();
    expect(p.killAfterCommit({ queryRunner: undefined } as never, [], 'session_revoked')).toBe(false);
    await flush();
    expect(redis.pipeline).not.toHaveBeenCalled();
  });
});

describe('RealtimeKillService (Nest wrapper)', () => {
  it('reads REALTIME_ENABLED and NODE_ENV, and uses the request-path Redis client', async () => {
    const { redis, published } = fakeRedis();
    const env = { get: (key: string) => ({ REALTIME_ENABLED: true, NODE_ENV: 'production' })[key] };
    const service = new RealtimeKillService({ client: redis } as never, env as never);
    service.killAfterCommit({ queryRunner: undefined } as never, one, 'session_revoked');
    await flush();
    expect(published.map((f) => f.channel)).toEqual([realtimeUserChannel('production', USER)]);

    const off = new RealtimeKillService({ client: redis } as never, { get: (key: string) => ({ REALTIME_ENABLED: false, NODE_ENV: 'production' })[key] } as never);
    expect(off.killAfterCommit({ queryRunner: undefined } as never, one, 'session_revoked')).toBe(false);
  });
});
