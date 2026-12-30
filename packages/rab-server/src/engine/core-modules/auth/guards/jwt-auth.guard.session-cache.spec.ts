import { HttpException, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, randomBytes } from 'node:crypto';

import { UserSessionCacheService } from '../services/user-session-cache.service';
import { JwtAuthGuard } from './jwt-auth.guard';

/**
 * C1 session cache at the guard (unit, no Redis, no database):
 *  - a HIT skips exactly the cookie-lookup statement and never the security snapshot (the PostgreSQL liveness check runs on
 *    every request, hit or miss, and is handed the cookie hash for the F-06 binding);
 *  - a MISS writes the entry BEFORE the snapshot runs, so the snapshot's existing liveness statement is the L3 re-read
 *    after caching;
 *  - any 401 for a session whose identity came from (hit) or was just written to (fill) the cache deletes that entry before
 *    the response; a 503 (infrastructure) or a Bearer request never touches the cache.
 */
const TOKEN = `crewflow_sess_${randomBytes(32).toString('base64url')}`;
const HASH = createHash('sha256').update(TOKEN).digest('hex');
const ROW = {
  sessionId: '0d0d0d0d-0000-4000-8000-000000000001',
  userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  organisationId: '11111111-1111-4111-8111-111111111111',
  applicationTarget: 'manager_web',
  absoluteExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
};
const SECURITY = {
  userId: ROW.userId,
  organisationId: ROW.organisationId,
  workspaceId: 'ws',
  roles: ['manager'],
  isPlatformAdmin: false,
  accountStatus: 'active',
  mustResetPassword: false,
  maintenanceModeEnabled: false,
  organisationSuspended: false,
  effectivePermissions: new Set<string>(),
};

function make(opts: { cached?: boolean; enabled?: boolean; snapshot?: () => Promise<unknown>; activeAccount?: () => Promise<boolean>; realCache?: UserSessionCacheService } = {}) {
  const calls: string[] = [];
  const userSessionCache = {
    isEnabled: jest.fn(() => opts.enabled ?? true),
    get: jest.fn(async () => (opts.cached ? { ...ROW } : null)),
    set: jest.fn(async () => {
      calls.push('cache.set');
      return true;
    }),
    invalidateEntry: jest.fn(async () => {
      calls.push('cache.invalidateEntry');
      return true;
    }),
  };
  const dataSource = {
    query: jest.fn(async (sql: string) => {
      calls.push(sql.includes('auth_find_session_by_web_token_hash') ? 'sql.cookie_lookup' : 'sql.other');
      return [{ ...ROW }];
    }),
  };
  const securitySnapshot = {
    build: jest.fn(async (params: unknown) => {
      calls.push('snapshot(liveness)');
      void params;
      return opts.snapshot ? opts.snapshot() : SECURITY;
    }),
  };
  const pass = { canActivate: jest.fn(async () => true) };
  const activeAccountGuard = { canActivate: jest.fn(opts.activeAccount ?? (async () => true)) };
  const env = { isProduction: false, get: () => undefined, isTrustedOrigin: () => true };
  const guard = new JwtAuthGuard(
    {} as never,
    activeAccountGuard as never,
    pass as never,
    pass as never,
    pass as never,
    {} as never,
    {} as never,
    securitySnapshot as never,
    new Reflector(),
    dataSource as never,
    env as never,
    (opts.realCache ?? userSessionCache) as never,
    // #509 (PR 7): the platform-admin identity proxy is off here; this is the verdict the real service returns then.
    { check: jest.fn(async () => ({ verdict: 'not_required' as const })) } as never,
  );
  const request = { cookies: { crewflow_session: TOKEN }, headers: {} as Record<string, string>, method: 'GET', path: '/rest/v1/auth/me' };
  const context = { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => function handler() {}, getClass: () => class Controller {} };
  return { guard, context: context as never, calls, userSessionCache, dataSource, securitySnapshot, request };
}

const refused = () => Promise.reject(new UnauthorizedException('Please sign in again.'));

describe('JwtAuthGuard + C1 user-session cache', () => {
  it('HIT: the cookie lookup statement is skipped, the PostgreSQL liveness snapshot still runs (with the cookie hash), nothing is deleted', async () => {
    const { guard, context, calls, securitySnapshot, userSessionCache } = make({ cached: true });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(calls).toEqual(['snapshot(liveness)']);
    expect(securitySnapshot.build).toHaveBeenCalledWith(expect.objectContaining({ sid: ROW.sessionId, sub: ROW.userId, org: ROW.organisationId, webSessionTokenHash: HASH }));
    expect(userSessionCache.invalidateEntry).not.toHaveBeenCalled();
  });

  it('MISS: lookup, then the cache write, THEN the liveness snapshot (the re-read after caching)', async () => {
    const { guard, context, calls } = make({ cached: false });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(calls).toEqual(['sql.cookie_lookup', 'cache.set', 'snapshot(liveness)']);
  });

  it('L3 race: the session was revoked while this request filled the cache — the liveness re-read refuses it and the new entry is deleted before the 401', async () => {
    const { guard, context, calls, userSessionCache } = make({ cached: false, snapshot: refused });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(calls).toEqual(['sql.cookie_lookup', 'cache.set', 'snapshot(liveness)', 'cache.invalidateEntry']);
    expect(userSessionCache.invalidateEntry).toHaveBeenCalledWith(HASH, { sessionId: ROW.sessionId, userId: ROW.userId, organisationId: ROW.organisationId });
  });

  it('a HIT for a revoked session is refused by PostgreSQL (401) and its stale entry is deleted', async () => {
    const { guard, context, userSessionCache } = make({ cached: true, snapshot: refused });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(userSessionCache.invalidateEntry).toHaveBeenCalledTimes(1);
  });

  it('an unresolvable session (snapshot null) and a 401 from the account-status check delete the entry too', async () => {
    const a = make({ cached: true, snapshot: async () => null });
    await expect(a.guard.canActivate(a.context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(a.userSessionCache.invalidateEntry).toHaveBeenCalledTimes(1);
    const b = make({ cached: true, activeAccount: refused });
    await expect(b.guard.canActivate(b.context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(b.userSessionCache.invalidateEntry).toHaveBeenCalledTimes(1);
  });

  it('a failing delete never changes the answer: still 401', async () => {
    const { guard, context, userSessionCache } = make({ cached: true, snapshot: refused });
    userSessionCache.invalidateEntry.mockRejectedValueOnce(new Error('redis down'));
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('an infrastructure failure is a 503 (fail closed) and does not delete anything', async () => {
    const { guard, context, userSessionCache } = make({ cached: true, snapshot: () => Promise.reject(new Error('connection reset')) });
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(ServiceUnavailableException);
    } finally {
      error.mockRestore();
    }
    expect(userSessionCache.invalidateEntry).not.toHaveBeenCalled();
  });

  it('flag off: no write was attempted, so a refusal deletes nothing (and the lookup always reads PostgreSQL)', async () => {
    const { guard, context, calls, userSessionCache } = make({ cached: false, enabled: false, snapshot: refused });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(HttpException);
    expect(calls).toEqual(['sql.cookie_lookup', 'cache.set', 'snapshot(liveness)']);
    expect(userSessionCache.invalidateEntry).not.toHaveBeenCalled();
  });

  it('a Bearer (mobile) request never reads, writes or deletes the session cache', async () => {
    const { guard, context, request, userSessionCache } = make({ snapshot: refused });
    (request as { cookies: Record<string, string> }).cookies = {};
    request.headers.authorization = 'Bearer x.y.z';
    (guard as unknown as { accessTokenService: { verify: () => unknown } }).accessTokenService = {
      verify: () => ({ sid: ROW.sessionId, sub: ROW.userId, org: ROW.organisationId, applicationTarget: 'staff_app' }),
    };
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(userSessionCache.get).not.toHaveBeenCalled();
    expect(userSessionCache.invalidateEntry).not.toHaveBeenCalled();
  });

  describe('owner H19 "if Redis is down, it falls back to PostgreSQL (fail closed)" — the real cache service over a Redis that is down', () => {
    const down = () => {
      const fail = (): Promise<never> => Promise.reject(new Error("Stream isn't writeable and enableOfflineQueue options is false"));
      const chain: Record<string, () => unknown> = { exec: fail };
      for (const op of ['set', 'sadd', 'expire', 'del', 'srem']) chain[op] = () => chain;
      return { get: jest.fn(fail), del: jest.fn(fail), smembers: jest.fn(fail), multi: jest.fn(() => chain) };
    };
    const realCache = (client: ReturnType<typeof down>) =>
      new UserSessionCacheService(
        { get: (k: string) => ({ NODE_ENV: 'test', APP_SECRET: 'Zk3q8LmW1xT0vB7nR5cY2pH9dF4sJ6gA-unit-only', USER_SESSION_CACHE_ENABLED: true })[k as 'NODE_ENV'] } as never,
        { client } as never,
      );
    let warn: jest.SpyInstance;
    beforeEach(() => (warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)));
    afterEach(() => warn.mockRestore());

    it('a revoked session is refused: the lookup and the liveness check both run in PostgreSQL, never "allowed" on a Redis error', async () => {
      const client = down();
      const { guard, context, calls, securitySnapshot } = make({ realCache: realCache(client), snapshot: refused });
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(client.get).toHaveBeenCalledTimes(1); // the read was tried, failed, and became a miss
      expect(calls).toEqual(['sql.cookie_lookup', 'snapshot(liveness)']);
      expect(securitySnapshot.build).toHaveBeenCalledWith(expect.objectContaining({ sid: ROW.sessionId, webSessionTokenHash: HASH }));
    });

    it('a live session is served from PostgreSQL alone (same statements as with the flag off)', async () => {
      const { guard, context, calls } = make({ realCache: realCache(down()) });
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(calls).toEqual(['sql.cookie_lookup', 'snapshot(liveness)']);
    });

    it('a Redis read that hangs past the command timeout is a miss too (the client rejects it; the guard never waits on Redis for a decision)', async () => {
      const client = down();
      client.get.mockImplementation(() => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Command timed out')), 20)));
      const { guard, context, calls } = make({ realCache: realCache(client), snapshot: refused });
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(calls).toEqual(['sql.cookie_lookup', 'snapshot(liveness)']);
    });
  });
});
