import { ForbiddenException } from '@nestjs/common';

import { AuditAction } from '../audit/audit.service';
import { ADMIN_HEALTH_AUDIT_INTERVAL_MS, ADMIN_HEALTH_CACHE_MS, ADMIN_HEALTH_REFRESH_MIN_AGE_MS, AdminHealthReport, AdminHealthService } from './admin-health.service';
import { DATABASE_INDICATOR_SQL } from './indicators/database.indicator';

/**
 * Phase X Part 2, X2.4: the Health tab service around the indicators — the order (admin check → audit → probes), the
 * 5-minute audit dedupe and the manual-Refresh row, the in-process 10 s cache (no Redis write), and failure isolation (one
 * failing dependency turns its own cards `unavailable`, the report still answers).
 */
// Recruit §9: zrange / zscore (read-only) read a fair queue's prioritized head and enqueue-time index.
const READ_ONLY = new Set(['info', 'get', 'hgetall', 'hget', 'llen', 'lindex', 'zcard', 'zrange', 'zscore']);

function setup(opts: { redisDown?: boolean; dbDown?: boolean; admin?: boolean; auditFails?: boolean; auditHangs?: boolean; slowDbMs?: number; upgrades?: unknown; queueUrl?: string } = {}) {
  const redisCalls: string[] = [];
  const answers: Record<string, (arg: string) => unknown> = {
    info: (section) => (section === 'server' ? 'redis_version:7.2.4\r\n' : 'used_memory:1024\r\nmaxmemory:0\r\n'),
    get: () => String(Date.now()),
    hgetall: () => ({}),
    hget: () => null,
    llen: () => 0,
    lindex: () => null,
    zcard: () => 0,
    zrange: () => [],
    zscore: () => null,
  };
  const client = new Proxy({} as Record<string, unknown>, {
    get(_t, prop: string) {
      if (prop === 'then') return undefined;
      return async (arg: string) => {
        redisCalls.push(prop);
        if (!READ_ONLY.has(prop)) throw new Error(`write-capable Redis member used: ${prop}`);
        if (opts.redisDown) throw new Error('ECONNREFUSED planted-redis-host:6379');
        return answers[prop]!(arg);
      };
    },
  });
  const query = jest.fn(async (sql: string) => {
    if (opts.dbDown) throw new Error('ECONNREFUSED planted-db-host:5432');
    if (opts.slowDbMs) await new Promise((r) => setTimeout(r, opts.slowDbMs));
    if (sql === DATABASE_INDICATOR_SQL) return [{ connections: 5, max_connections: 100, superuser_reserved_connections: 3, reserved_connections: 0, server_version_num: 160004 }];
    return [];
  });
  const env: Record<string, unknown> = { APP_VERSION: '2.4.0', REDIS_URL: 'redis://:pw@redis:6379', EMAIL_DRIVER: 'LOGGER', STORAGE_DRIVER: 'LOCAL', NODE_ENV: 'test', WORKER_SCHEDULER: 'interval', REDIS_QUEUE_URL: opts.queueUrl };
  const record = jest.fn(async () => {
    if (opts.auditHangs) await new Promise<void>(() => undefined);
    if (opts.auditFails) throw new Error('audit insert failed');
  });
  const runInTenantContext = jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => fn({}));
  const healthProbe = jest.fn(async () => undefined);
  const service = new AdminHealthService(
    { query, driver: {} } as never,
    { get: (k: string) => env[k] } as never,
    { client } as never,
    { healthProbe } as never,
    { record } as never,
    { runInTenantContext } as never,
    { isPlatformAdmin: async () => opts.admin !== false } as never,
    undefined,
    opts.upgrades as never,
  );
  return { service, query, record, redisCalls, healthProbe };
}

const actor = { userId: '11111111-1111-4111-8111-111111111111', organisationId: '22222222-2222-4222-8222-222222222222', inspectedBy: undefined };
const card = (r: AdminHealthReport, key: string) => r.cards.find((c) => c.key === key)!;

describe('AdminHealthService (X2.4)', () => {
  let now = 1_800_000_000_000;
  beforeEach(() => {
    now = 1_800_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it('every indicator is in the report, in order: api, database, redis, worker, scheduler, provisioner, email, storage, auditEvents (X1.1 card kept)', async () => {
    const { service } = setup();
    const report = await service.report(actor);
    expect(report.cards.map((c) => c.key)).toEqual(['api', 'database', 'redis', 'worker', 'scheduler', 'provisioner', 'email', 'storage', 'auditEvents']);
    expect(card(report, 'auditEvents')).toMatchObject({ status: 'healthy', detail: expect.stringContaining('off') });
    expect(card(report, 'database').detail).toContain('5 of 97 usable connections (5%)');
    expect(card(report, 'redis').detail).toContain('Redis 7.2.4');
  });

  it('read-only on Redis: only info/get/hgetall/hget/llen/lindex/zcard/zrange/zscore are ever called (no cache SET any more)', async () => {
    const { service, redisCalls } = setup();
    const report = await service.report(actor, { refresh: true });
    expect(report.cards.filter((c) => ['redis', 'worker', 'scheduler', 'provisioner'].includes(c.key)).every((c) => c.status !== 'unavailable')).toBe(true);
    expect(redisCalls.length).toBeGreaterThan(0);
    expect(redisCalls.filter((c) => !READ_ONLY.has(c))).toEqual([]);
  });

  it('cache: a second read within 10 s is served from process memory (no probe); after 10 s it probes again', async () => {
    const { service, query, healthProbe } = setup();
    const first = await service.report(actor);
    now += ADMIN_HEALTH_CACHE_MS - 1;
    expect(await service.report(actor)).toBe(first);
    expect(query).toHaveBeenCalledTimes(1);
    now += 2;
    await service.report(actor);
    expect(query).toHaveBeenCalledTimes(2);
    expect(healthProbe).toHaveBeenCalledTimes(2);
  });

  it('audit dedupe: one admin.health_viewed row per admin per process at most every 5 minutes', async () => {
    const { service, record } = setup();
    await service.report(actor);
    now += 60_000;
    await service.report(actor);
    now += ADMIN_HEALTH_AUDIT_INTERVAL_MS - 60_000 - 1;
    await service.report(actor);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({}, actor, AuditAction.ADMIN_HEALTH_VIEWED, { metadata: { refresh: false } });
    now += 1;
    await service.report(actor);
    expect(record).toHaveBeenCalledTimes(2);
    // Another admin is not deduped by the first one.
    await service.report({ ...actor, userId: '33333333-3333-4333-8333-333333333333' });
    expect(record).toHaveBeenCalledTimes(3);
  });

  it('a manual Refresh writes a refresh row even inside the 5 minutes (at most one per admin per 5 s) and re-probes only a report >= 5 s old', async () => {
    const { service, record, query } = setup();
    await service.report(actor);
    expect(query).toHaveBeenCalledTimes(1);
    now += 1_000;
    // Cache 1 s old: Refresh is audited but returns the cached report (no re-probe).
    await service.report(actor, { refresh: true });
    expect(record).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenLastCalledWith({}, actor, AuditAction.ADMIN_HEALTH_VIEWED, { metadata: { refresh: true } });
    expect(query).toHaveBeenCalledTimes(1);
    // A second Refresh inside the same 5 s: no new row, no probe.
    now += 1_000;
    await service.report(actor, { refresh: true });
    expect(record).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledTimes(1);
    // 5 s after the first: the report is old enough to re-probe, and a new refresh row is due.
    now += ADMIN_HEALTH_REFRESH_MIN_AGE_MS;
    await service.report(actor, { refresh: true });
    expect(record).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('R2 single-flight: N concurrent refresh calls (cold cache) produce exactly ONE probe set', async () => {
    const { service, query, healthProbe } = setup({ slowDbMs: 50 });
    const admins = Array.from({ length: 8 }, (_, i) => ({ ...actor, userId: `1111111${i}-1111-4111-8111-111111111111` }));
    const reports = await Promise.all(admins.map((a) => service.report(a, { refresh: true })));
    expect(query).toHaveBeenCalledTimes(1);
    expect(healthProbe).toHaveBeenCalledTimes(1);
    expect(new Set(reports).size).toBe(1);
    // A burst of refreshes right after: still served from the < 5 s report.
    await Promise.all(admins.map((a) => service.report(a, { refresh: true })));
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('R1: an audit write that HANGS fails the request within about 2 s (fail-closed, bounded), nothing probed', async () => {
    jest.mocked(Date.now).mockRestore();
    const { service, query, record } = setup({ auditHangs: true });
    const started = Date.now();
    await expect(service.report(actor)).rejects.toThrow('timeout');
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1_900);
    expect(elapsed).toBeLessThan(3_500);
    expect(query).not.toHaveBeenCalled();
    // The dedupe was not marked: the next view tries the audit again.
    await expect(service.report(actor)).rejects.toThrow('timeout');
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('the audit write fails closed (the request fails, nothing probed) and the dedupe is not marked', async () => {
    const failing = setup({ auditFails: true });
    await expect(failing.service.report(actor)).rejects.toThrow('audit insert failed');
    expect(failing.query).not.toHaveBeenCalled();
    await expect(failing.service.report(actor)).rejects.toThrow();
    expect(failing.record).toHaveBeenCalledTimes(2);
  });

  it('a non-platform-admin is refused (403) before any audit row or probe', async () => {
    const { service, record, query, redisCalls } = setup({ admin: false });
    await expect(service.report(actor)).rejects.toBeInstanceOf(ForbiddenException);
    expect(record).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(redisCalls).toEqual([]);
  });

  it('Redis down: the Redis, Worker, scheduler and provisioner cards are unavailable with fixed text; the report still answers', async () => {
    const { service } = setup({ redisDown: true });
    const report = await service.report(actor);
    for (const key of ['redis', 'worker', 'scheduler', 'provisioner']) expect(card(report, key)).toMatchObject({ status: 'unavailable', detail: 'Not reachable.' });
    expect(card(report, 'database').status).toBe('healthy');
    expect(card(report, 'api').status).toBe('healthy');
    expect(JSON.stringify(report)).not.toMatch(/planted|ECONNREFUSED/);
  });

  it('Step 6: REDIS_QUEUE_URL set and that Redis down: the redis card is degraded and says so; the worker card (queue keys) is unavailable; the heartbeat cards still read REDIS_URL', async () => {
    const { service, redisCalls } = setup({ queueUrl: 'redis://127.0.0.1:1' });
    try {
      const report = await service.report(actor, { refresh: true });
      expect(card(report, 'redis').status).toBe('degraded');
      expect(card(report, 'redis').facts).toContainEqual({ label: 'Queue Redis', value: 'Not reachable' });
      expect(card(report, 'worker')).toMatchObject({ status: 'unavailable', detail: 'Not reachable.' });
      expect(card(report, 'provisioner').status).not.toBe('unavailable');
      // The REDIS_URL client still answered the cache figures and the heartbeat.
      expect(redisCalls).toContain('info');
      expect(redisCalls).toContain('get');
      expect(JSON.stringify(report)).not.toMatch(/127\.0\.0\.1|ECONNREFUSED|redis:\/\//);
    } finally {
      await service.onModuleDestroy();
    }
  });

  it('database down: only the database card is unavailable; the report still answers', async () => {
    const { service } = setup({ dbDown: true });
    const report = await service.report(actor);
    expect(card(report, 'database')).toMatchObject({ status: 'unavailable', detail: 'Not reachable.' });
    expect(card(report, 'redis').status).toBe('healthy');
    expect(JSON.stringify(report)).not.toMatch(/planted|ECONNREFUSED/);
  });

  describe('§81 held-back organisations on the upgrade card (admin Health only)', () => {
    const okStatus = { appVersion: '0.8.0', state: 'ok' as const, step: '0.8.0_StaffDocumentPermissionsBackfill_1786724200000', executedByVersion: '0.8.0', attempt: 1, forced: false, at: '2026-12-10T00:00:00.000Z' };
    const upgradesWith = (heldBack: () => Promise<unknown>) => ({ status: jest.fn(async () => okStatus), heldBackOrganisations: jest.fn(heldBack) });

    it('held-back organisations turn an ok card into a warning with "N organisation(s) held back on step X" and the retry hint', async () => {
      const upgrades = upgradesWith(async () => [{ step: '0.8.0_StaffDocumentPermissionsBackfill_1786724200000', organisations: 2 }]);
      const r = await setup({ upgrades }).service.report(actor);
      expect(card(r, 'upgrade').status).toBe('warning');
      expect(card(r, 'upgrade').detail).toContain('2 organisation(s) held back on step 0.8.0_StaffDocumentPermissionsBackfill_1786724200000');
      expect(card(r, 'upgrade').detail).toContain('retried on every start');
      expect(upgrades.heldBackOrganisations).toHaveBeenCalledTimes(1);
    });

    it('a non-platform-admin is refused before the held-back read (403, never called)', async () => {
      const upgrades = upgradesWith(async () => []);
      await expect(setup({ admin: false, upgrades }).service.report(actor)).rejects.toBeInstanceOf(ForbiddenException);
      expect(upgrades.heldBackOrganisations).not.toHaveBeenCalled();
      expect(upgrades.status).not.toHaveBeenCalled();
    });

    it.each([
      ['not readable (null)', async () => null],
      ['a rejected read', async () => Promise.reject(new Error('permission denied for table upgrade_organisation_step'))],
    ])('%s: the line is left out and the card is unchanged (healthy)', async (_label, heldBack) => {
      const r = await setup({ upgrades: upgradesWith(heldBack) }).service.report(actor);
      expect(card(r, 'upgrade')).toEqual({ key: 'upgrade', status: 'healthy', detail: expect.not.stringContaining('held back'), latencyMs: null });
      expect(JSON.stringify(r)).not.toContain('permission denied');
    });
  });
});
