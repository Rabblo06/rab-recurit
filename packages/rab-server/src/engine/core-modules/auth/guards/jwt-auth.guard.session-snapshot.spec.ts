import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, randomBytes } from 'node:crypto';

import { JwtAuthGuard } from './jwt-auth.guard';

/**
 * Recruit §7 PR B at the guard (unit, no Redis, no database): the session-snapshot cache's control flow.
 *  - hit: no snapshot build, no C1 read, no statement; every guard check still runs on the cached input;
 *  - miss: generations BEFORE the snapshot (F-1), `buildWithDeadlines`, the fenced fill, then the re-check (S6-2);
 *  - a re-check that refuses → the entry is dropped and 401; one that errors → dropped and 503; fenced → no re-check;
 *  - inactive (flag off / breaker open): `build()` exactly as today, nothing else.
 */
const TOKEN = `crewflow_sess_${randomBytes(32).toString('base64url')}`;
const HASH = createHash('sha256').update(TOKEN).digest('hex');
const IDS = { sessionId: '0d0d0d0d-0000-4000-8000-000000000001', userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', organisationId: '11111111-1111-4111-8111-111111111111' };
const ROW = { ...IDS, applicationTarget: 'manager_web', absoluteExpiresAt: new Date(Date.now() + 3_600_000).toISOString() };
const SECURITY = {
  userId: IDS.userId,
  organisationId: IDS.organisationId,
  workspaceId: 'ws',
  roles: ['manager'],
  isPlatformAdmin: false,
  accountStatus: 'active',
  mustResetPassword: false,
  maintenanceModeEnabled: false,
  organisationSuspended: false,
  effectivePermissions: new Set<string>(['shift:read']),
};
const DEADLINES = { dbNowMs: Date.now(), idleExpiresAtMs: Date.now() + 1_800_000, absoluteExpiresAtMs: Date.now() + 3_600_000 };

function make(opts: {
  active?: boolean;
  hit?: boolean;
  fill?: 'stored' | 'fenced' | 'skipped' | 'uncertain';
  recheck?: () => Promise<void>;
  activeAccount?: () => Promise<boolean>;
} = {}) {
  const calls: string[] = [];
  const userSessionCache = {
    isEnabled: jest.fn(() => true),
    get: jest.fn(async () => {
      calls.push('c1.get');
      return { ...ROW };
    }),
    set: jest.fn(async () => true),
    invalidateEntry: jest.fn(async () => {
      calls.push('c1.drop');
      return true;
    }),
  };
  const dataSource = { query: jest.fn(async () => (calls.push('sql'), [{ ...ROW }])) };
  const securitySnapshot = {
    build: jest.fn(async () => (calls.push('build'), SECURITY)),
    buildWithDeadlines: jest.fn(async () => (calls.push('buildWithDeadlines'), { snapshot: SECURITY, deadlines: DEADLINES })),
  };
  const snapshotCache = {
    isActive: jest.fn(() => opts.active ?? true),
    get: jest.fn(async () => {
      calls.push('v2.get');
      return opts.hit ? { ...ROW, security: { ...SECURITY, effectivePermissions: new Set(SECURITY.effectivePermissions) } } : null;
    }),
    readGenerations: jest.fn(async () => (calls.push('v2.generations'), { ...IDS, generations: ['', '', ''], readAtMs: Date.now() })),
    fill: jest.fn(async () => (calls.push('v2.fill'), opts.fill ?? 'stored')),
    recheckAfterFill: jest.fn(async () => {
      calls.push('v2.recheck');
      if (opts.recheck) await opts.recheck();
    }),
    drop: jest.fn(async () => (calls.push('v2.drop'), true)),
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
    userSessionCache as never,
    // #509 (PR 7): the platform-admin identity proxy is off here; this is the verdict the real service returns then.
    { check: jest.fn(async () => ({ verdict: 'not_required' as const })) } as never,
    snapshotCache as never,
  );
  const request = { cookies: { crewflow_session: TOKEN }, headers: {} as Record<string, string>, method: 'GET', path: '/rest/v1/auth/me' } as Record<string, unknown>;
  const context = { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => function handler() {}, getClass: () => class Controller {} };
  return { guard, context: context as never, calls, request, snapshotCache, securitySnapshot };
}

describe('JwtAuthGuard + session-snapshot cache (recruit §7 PR B)', () => {
  it('hit: no snapshot build, no C1 read, no statement; the context carries the cached snapshot', async () => {
    const { guard, context, calls, request, snapshotCache } = make({ hit: true });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(calls).toEqual(['v2.get']);
    expect(snapshotCache.get).toHaveBeenCalledWith({ kind: 'cookie', hash: HASH });
    const ctx = request.authContext as { userId: string; sessionId: string; security: { effectivePermissions: Set<string> } };
    expect(ctx.userId).toBe(IDS.userId);
    expect(ctx.sessionId).toBe(IDS.sessionId);
    expect(ctx.security.effectivePermissions.has('shift:read')).toBe(true);
  });

  it('hit, then a later check refuses (401): the v2 entry is dropped', async () => {
    const { guard, context, calls } = make({ hit: true, activeAccount: () => Promise.reject(new UnauthorizedException('Please sign in again.')) });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(calls).toContain('v2.drop');
  });

  it('miss: generations BEFORE the snapshot, then the fill, then the re-check', async () => {
    const { guard, context, calls, snapshotCache } = make();
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(calls).toEqual(['v2.get', 'c1.get', 'v2.generations', 'buildWithDeadlines', 'v2.fill', 'v2.recheck']);
    expect(snapshotCache.fill).toHaveBeenCalledWith(
      expect.objectContaining({ ...IDS }),
      { kind: 'cookie', hash: HASH },
      { applicationTarget: 'manager_web', security: SECURITY },
      DEADLINES,
    );
  });

  it('a re-check that refuses: the entry is dropped and the answer is 401', async () => {
    const { guard, context, calls } = make({ recheck: () => Promise.reject(new UnauthorizedException('Please sign in again.')) });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(calls.filter((c) => c === 'v2.drop').length).toBeGreaterThanOrEqual(1);
    expect(calls).toContain('c1.drop');
  });

  it('a re-check that errors: the entry is dropped and the answer is 503, never an allow', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { guard, context, calls } = make({ recheck: () => Promise.reject(new Error('connection reset')) });
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(calls).toContain('v2.drop');
    } finally {
      error.mockRestore();
    }
  });

  it('a fenced (or skipped) fill stores nothing, so there is no re-check', async () => {
    for (const fill of ['fenced', 'skipped'] as const) {
      const { guard, context, calls } = make({ fill });
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(calls).not.toContain('v2.recheck');
    }
  });

  it("inactive (flag off or breaker open): today's path, build() and nothing from v2", async () => {
    const { guard, context, calls, snapshotCache } = make({ active: false });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(calls).toEqual(['c1.get', 'build']);
    expect(snapshotCache.get).not.toHaveBeenCalled();
    expect(snapshotCache.readGenerations).not.toHaveBeenCalled();
  });

  it('Bearer: looked up by the verified session id, with the token claims as the identity that must match', async () => {
    const { guard, context, request, snapshotCache } = make({ hit: true });
    request.cookies = {};
    (request.headers as Record<string, string>).authorization = 'Bearer header.payload.sig';
    (guard as unknown as { accessTokenService: unknown }).accessTokenService = {
      verify: () => ({ sid: IDS.sessionId, sub: IDS.userId, org: IDS.organisationId, applicationTarget: 'manager_web' }),
    };
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(snapshotCache.get).toHaveBeenCalledWith(
      { kind: 'bearer', sessionId: IDS.sessionId },
      { sessionId: IDS.sessionId, userId: IDS.userId, organisationId: IDS.organisationId, applicationTarget: 'manager_web' },
    );
  });
});
