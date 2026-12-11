import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TerminusModule, TypeOrmHealthIndicator } from '@nestjs/terminus';
import request from 'supertest';
import type { DataSource } from 'typeorm';

import { DATABASE_LOGIN_PROBE_CLIENT, DatabaseLoginHealthIndicator } from './database-login.health';
import { HealthController } from './health.controller';
import { ReadinessController } from './readiness.controller';
import {
  READINESS_OPTIONS,
  READINESS_REDIS_PING,
  READYZ_BOOT_READ_DEADLINE_MS,
  READYZ_CACHE_DEFAULT_SECONDS,
  ReadinessService,
  readyzCacheMsFromEnv,
} from './readiness.service';
import { registerSecurityReadiness, resetSecurityReadinessForTests } from './security-readiness';
import { UpgradeStatus, UpgradeStatusService } from '../upgrade/upgrade-status.service';
import { applyGlobalValidationPipe } from '../../utils/global-validation-pipe';

/**
 * Idle-quiet (perf/idle-health-readyz): /healthz is process-alive plus the in-memory posture flag (no Postgres, no Redis), /readyz carries every check
 * /healthz used to make, with the dependency probes cached per process and the posture / upgrade state read from memory.
 * Real Nest HTTP stack (TerminusModule, both controllers); only the I/O edges are fakes that count their calls.
 */
const PROBE_CACHE_MS = 20_000;
// The first test also pays for the Nest module compile; a loaded CI runner can take longer than Jest's 5 s default.
jest.setTimeout(30_000);

function status(state: UpgradeStatus['state']): UpgradeStatus {
  return { appVersion: '0.9.0', state, step: '0.9.0_Step_1', executedByVersion: '0.9.0', attempt: 1, forced: false, at: '2026-12-08T00:00:00.000Z' };
}

/** A data source whose every query runner is counted; the upgrade read finds no ledger (state `none`). */
function countingDataSource() {
  const counter = { runners: 0, queries: 0 };
  const dataSource = {
    createQueryRunner: () => {
      counter.runners += 1;
      return {
        connect: async () => undefined,
        release: async () => undefined,
        query: async () => {
          counter.queries += 1;
          return [{ exists: false }];
        },
      };
    },
  } as unknown as DataSource;
  return { dataSource, counter };
}

async function harness(opts: { upgrades?: UpgradeStatusService | null; redisDown?: boolean } = {}) {
  const db = { pingCheck: jest.fn(async () => ({ database: { status: 'up' as const } })) };
  const login = { connect: jest.fn(async () => undefined), query: jest.fn(async () => ({ rows: [] })), end: jest.fn(async () => undefined), on: jest.fn() };
  const loginFactory = jest.fn(() => login);
  const redisPing = jest.fn(async () => {
    if (opts.redisDown) throw new Error('connect ECONNREFUSED 10.0.0.7:6379 NOAUTH secret-ish');
    return 'PONG';
  });
  const upgrades = opts.upgrades === undefined ? new UpgradeStatusService(countingDataSource().dataSource) : opts.upgrades;
  const moduleRef = await Test.createTestingModule({
    imports: [TerminusModule],
    controllers: [HealthController, ReadinessController],
    providers: [
      DatabaseLoginHealthIndicator,
      { provide: DATABASE_LOGIN_PROBE_CLIENT, useValue: loginFactory },
      { provide: TypeOrmHealthIndicator, useValue: db },
      { provide: READINESS_REDIS_PING, useValue: redisPing },
      { provide: READINESS_OPTIONS, useValue: { probeCacheMs: PROBE_CACHE_MS } },
      ...(upgrades ? [{ provide: UpgradeStatusService, useValue: upgrades }] : []),
      ReadinessService,
    ],
  }).compile();
  const app: INestApplication = applyGlobalValidationPipe(moduleRef.createNestApplication({ logger: false }));
  await app.init();
  return { app, db, loginFactory, redisPing, upgrades };
}

describe('/healthz is process-alive + the in-memory posture flag; /readyz is cached readiness', () => {
  let app: INestApplication | undefined;
  let now = 1_000_000;
  beforeEach(() => {
    now = 1_000_000;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
    resetSecurityReadinessForTests();
    jest.restoreAllMocks();
  });

  it('/healthz: zero database and zero Redis calls; 200 with Redis down (dependencies are /readyz only)', async () => {
    const { dataSource, counter } = countingDataSource();
    const upgrades = new UpgradeStatusService(dataSource);
    const h = await harness({ upgrades, redisDown: true });
    app = h.app;
    const bootReads = counter.runners; // the one boot read
    h.db.pingCheck.mockClear();
    h.loginFactory.mockClear();
    h.redisPing.mockClear();
    for (let i = 0; i < 25; i++) {
      const res = await request(app.getHttpServer()).get('/healthz');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok', info: { security: { status: 'up' } }, error: {}, details: { security: { status: 'up' } } });
      now += 60_000; // across every cache window: still nothing
    }
    expect(h.db.pingCheck).not.toHaveBeenCalled();
    expect(h.loginFactory).not.toHaveBeenCalled();
    expect(h.redisPing).not.toHaveBeenCalled();
    expect(counter.runners).toBe(bootReads);
  });

  it('/healthz: posture drift is 503 (reason security-posture-drift) so the container turns unhealthy; still zero database, login and Redis calls', async () => {
    const { dataSource, counter } = countingDataSource();
    const h = await harness({ upgrades: new UpgradeStatusService(dataSource) });
    app = h.app;
    const bootReads = counter.runners;
    h.db.pingCheck.mockClear();
    h.loginFactory.mockClear();
    h.redisPing.mockClear();
    registerSecurityReadiness(() => false);
    for (let i = 0; i < 3; i++) {
      const res = await request(app.getHttpServer()).get('/healthz');
      expect(res.status).toBe(503);
      expect(res.body.error).toEqual({ security: { status: 'down', reason: 'security-posture-drift' } });
      now += 60_000;
    }
    expect(h.db.pingCheck).not.toHaveBeenCalled();
    expect(h.loginFactory).not.toHaveBeenCalled();
    expect(h.redisPing).not.toHaveBeenCalled();
    expect(counter.runners).toBe(bootReads);
  });

  it('/healthz skips the Redis-backed throttler (its counter would be a Redis call per probe); /readyz does not', () => {
    const skip = (fn: unknown) => Reflect.getMetadata('THROTTLER:SKIPdefault', fn as object);
    expect(skip(HealthController.prototype.check)).toBe(true);
    expect(skip(ReadinessController.prototype.check)).toBeUndefined();
  });

  it('/readyz: database, fresh login, Redis, security and the upgrade boolean; two calls inside the window run ONE SELECT 1', async () => {
    const h = await harness();
    app = h.app;
    const first = await request(app.getHttpServer()).get('/readyz');
    expect(first.status).toBe(200);
    expect(first.body.details).toEqual({
      database: { status: 'up' },
      databaseLogin: { status: 'up' },
      redis: { status: 'up' },
      security: { status: 'up' },
      upgrade: { status: 'up', upgradeFailed: false },
    });
    now += PROBE_CACHE_MS - 1;
    expect((await request(app.getHttpServer()).get('/readyz')).status).toBe(200);
    expect(h.db.pingCheck).toHaveBeenCalledTimes(1);
    expect(h.loginFactory).toHaveBeenCalledTimes(1);
    expect(h.redisPing).toHaveBeenCalledTimes(1);
    now += 1; // the window has passed: one fresh probe set
    await request(app.getHttpServer()).get('/readyz');
    expect(h.db.pingCheck).toHaveBeenCalledTimes(2);
    expect(h.loginFactory).toHaveBeenCalledTimes(2);
    expect(h.redisPing).toHaveBeenCalledTimes(2);
  });

  it('/readyz: concurrent requests on an expired window share one probe set (single flight)', async () => {
    const h = await harness();
    app = h.app;
    // Listen once up front: handed an unbound server, supertest calls listen(0) per request, and twenty concurrent
    // listen() calls on one server reset connections (ECONNRESET on a loaded CI runner).
    await app.listen(0, '127.0.0.1');
    const statuses = await Promise.all(Array.from({ length: 20 }, async () => (await request(app!.getHttpServer()).get('/readyz')).status));
    expect(statuses.every((s) => s === 200)).toBe(true);
    expect(h.db.pingCheck).toHaveBeenCalledTimes(1);
  });

  it('/readyz: a database down result is 503', async () => {
    const h = await harness();
    app = h.app;
    h.db.pingCheck.mockImplementation((async () => ({ database: { status: 'down' as const } })) as never);
    const res = await request(app.getHttpServer()).get('/readyz');
    expect(res.status).toBe(503);
    expect(res.body.error.database).toEqual({ status: 'down' });
    expect(res.body.details.redis).toEqual({ status: 'up' });
  });

  it('/readyz: Redis down is 503 with fixed text only (no address, no driver message)', async () => {
    const h = await harness({ redisDown: true });
    app = h.app;
    const res = await request(app.getHttpServer()).get('/readyz');
    expect(res.status).toBe(503);
    expect(res.body.error).toEqual({ redis: { status: 'down', message: 'redis unavailable' } });
    for (const leak of ['ECONNREFUSED', '10.0.0.7', '6379', 'NOAUTH', 'secret']) expect(res.text).not.toContain(leak);
  });

  it('/readyz: posture drift is 503 (reason security-posture-drift) and stays 503; read from memory, no extra probe', async () => {
    const h = await harness();
    app = h.app;
    expect((await request(app.getHttpServer()).get('/readyz')).status).toBe(200);
    registerSecurityReadiness(() => false);
    for (let i = 0; i < 3; i++) {
      const res = await request(app.getHttpServer()).get('/readyz');
      expect(res.status).toBe(503);
      expect(res.body.error).toEqual({ security: { status: 'down', reason: 'security-posture-drift' } });
    }
    expect(h.db.pingCheck).toHaveBeenCalledTimes(1);
  });

  it("/readyz: an upgrade-failed state is reported as upgradeFailed:true and keeps the owner's 2026-11-14 semantics (informational, still 200)", async () => {
    const upgrades = { refresh: jest.fn(async () => status('failed')), cachedStatus: jest.fn(() => status('failed')), status: jest.fn() };
    const h = await harness({ upgrades: upgrades as unknown as UpgradeStatusService });
    app = h.app;
    const res = await request(app.getHttpServer()).get('/readyz');
    expect(res.body.details.upgrade).toEqual({ status: 'up', upgradeFailed: true });
    expect(res.status).toBe(200); // unchanged from /healthz: a start that served after a failed upgrade COMMAND keeps serving
    for (const leak of ['0.9.0', 'Step_1', 'failed"', 'attempt']) expect(res.text).not.toContain(leak);
    expect(upgrades.status).not.toHaveBeenCalled(); // never the awaiting read on a health request
  });

  it('fail closed at boot: /readyz is 503 (ready: starting) until the boot upgrade-status read has finished', async () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      let finish!: (s: UpgradeStatus) => void;
      const upgrades = { refresh: jest.fn(() => new Promise<UpgradeStatus>((r) => (finish = r))), cachedStatus: jest.fn((): UpgradeStatus | null => null), status: jest.fn() };
      const service = new ReadinessService(
        { pingCheck: async () => ({ database: { status: 'up' } }) } as never,
        { isHealthy: async () => ({ databaseLogin: { status: 'up' } }) } as never,
        async () => 'PONG',
        { probeCacheMs: PROBE_CACHE_MS },
        upgrades as unknown as UpgradeStatusService,
      );
      const boot = service.onApplicationBootstrap();
      expect(await service.indicators()).toContainEqual({ ready: { status: 'down', reason: 'starting' } });
      await jest.advanceTimersByTimeAsync(READYZ_BOOT_READ_DEADLINE_MS);
      await boot; // boot goes on after the bounded wait ...
      expect(await service.indicators()).toContainEqual({ ready: { status: 'down', reason: 'starting' } }); // ... still not ready
      finish(status('ok'));
      await Promise.resolve();
      await Promise.resolve();
      expect(await service.indicators()).not.toContainEqual(expect.objectContaining({ ready: expect.anything() }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('upgrade status is not queried per request: one boot read, then at most one background re-read per 5 minutes', async () => {
    const { dataSource, counter } = countingDataSource();
    const upgrades = new UpgradeStatusService(dataSource);
    const h = await harness({ upgrades });
    app = h.app;
    expect(counter.runners).toBe(1); // the boot read (onApplicationBootstrap)
    for (let i = 0; i < 30; i++) {
      await request(app.getHttpServer()).get('/readyz');
      now += 5_000; // 150 s of polling in all
    }
    expect(counter.runners).toBe(1);
    now += UpgradeStatusService.CACHE_MS; // the held status is now older than 5 min
    await request(app.getHttpServer()).get('/readyz'); // answered from memory; the re-read runs in the background
    await new Promise((r) => setImmediate(r));
    expect(counter.runners).toBe(2);
    for (let i = 0; i < 10; i++) await request(app.getHttpServer()).get('/readyz');
    expect(counter.runners).toBe(2);
  });

  it('§81: /readyz and /healthz never read the held-back organisations (admin Health only), across every cache window', async () => {
    const { dataSource } = countingDataSource();
    const upgrades = new UpgradeStatusService(dataSource);
    const heldBack = jest.spyOn(upgrades, 'heldBackOrganisations');
    const h = await harness({ upgrades });
    app = h.app;
    for (let i = 0; i < 20; i++) {
      expect((await request(app.getHttpServer()).get('/readyz')).status).toBe(200);
      expect((await request(app.getHttpServer()).get('/healthz')).status).toBe(200);
      now += UpgradeStatusService.CACHE_MS / 4;
    }
    await new Promise((r) => setImmediate(r));
    expect(heldBack).not.toHaveBeenCalled();
  });
});

describe('HEALTH_READYZ_CACHE_SECONDS', () => {
  it('unset = 20 s; 15-30 accepted; anything else refuses to start', () => {
    expect(readyzCacheMsFromEnv({})).toBe(READYZ_CACHE_DEFAULT_SECONDS * 1000);
    expect(readyzCacheMsFromEnv({ HEALTH_READYZ_CACHE_SECONDS: ' 15 ' })).toBe(15_000);
    expect(readyzCacheMsFromEnv({ HEALTH_READYZ_CACHE_SECONDS: '30' })).toBe(30_000);
    for (const bad of ['14', '31', '0', '-20', '20.5', '20s', 'abc']) {
      expect(() => readyzCacheMsFromEnv({ HEALTH_READYZ_CACHE_SECONDS: bad })).toThrow(/between 15 and 30/);
    }
  });
});
