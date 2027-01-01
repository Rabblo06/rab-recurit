// ONE flag value per process. The environment is validated once, when AppModule is first imported
// (ConfigModule.forRoot in environment.module.ts), so a flag changed after that import is never seen. In a child run
// (USC_PERF_SCENARIO set by the parent below) the flag is therefore set HERE, before any import can load AppModule.
if (process.env.USC_PERF_SCENARIO === 'on') process.env.USER_SESSION_CACHE_ENABLED = 'true';
else if (process.env.USC_PERF_SCENARIO === 'off') process.env.USER_SESSION_CACHE_ENABLED = 'false';

import 'reflect-metadata';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import type { RequestCompletePayload } from '../../engine/observability/request-context';

/**
 * Redis checkpoint, Step 4: session cache (C1, `USER_SESSION_CACHE_ENABLED`) OFF vs ON benchmark for the
 * cookie-authenticated `/auth/me`, same artifact convention as `p1c1c-cookie-performance.integration.spec.ts`.
 *   RUN_PERF_BASELINE=true npx jest user-session-cache-performance.integration.spec.ts --runInBand
 *
 * The parent test runs each scenario in its OWN jest child process (this same file, `USC_PERF_SCENARIO=off|on`), so each
 * app really has the flag value it reports. Until 2026-12-27 this spec built both apps in one process and toggled
 * `process.env` between them; the environment is fixed at the first AppModule import, so BOTH scenarios ran with whatever
 * the process started with (measured: sqlCount 12/12 started without the flag, 10/10 started with it). Its hit-rate and
 * sqlCount checks passed vacuously, and the "p50 15→10 ms" figure quoted from it (environment-variables.ts) was not an
 * OFF-vs-ON measurement.
 *
 * A hit is read from the guard's own stages, not from Redis key counts: every miss runs the `user_session_cache_set`
 * stage (flag on or off), a hit does not. With the cache off, every request is therefore a miss (hit rate 0), so the
 * checks below can only pass when the ON child really served from the cache.
 */
const RUN = integrationTestDatabaseReady() && process.env.RUN_PERF_BASELINE === 'true';
const SCENARIO = process.env.USC_PERF_SCENARIO;
const IS_CHILD = SCENARIO === 'on' || SCENARIO === 'off';
const describeIfEnabled = RUN ? describe : describe.skip;
jest.setTimeout(600_000);

const SAMPLES_PER_SCENARIO = 20;

interface ScenarioResult {
  name: string;
  cacheEnabled: boolean;
  samples: number;
  wallMs: { p50: number; p95: number; mean: number };
  sqlCount: { mean: number };
  redisHitRate: number;
  errorCount: number;
  redisUsedMemoryBytes?: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

/** A request served from the session cache: the lookup stage ran and no fill followed it. */
function isSessionCacheHit(stages: Record<string, number> | undefined): boolean {
  return !!stages && 'user_session_cache_get' in stages && !('user_session_cache_set' in stages);
}

/** Child side: one app, the flag fixed at import above, writes its ScenarioResult to USC_PERF_OUT. */
async function measureThisProcess(): Promise<ScenarioResult> {
  // Loaded only here, after the flag line at the top of this file, so the parent process never builds Nest at all.
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { Test } = require('@nestjs/testing') as typeof import('@nestjs/testing');
  const request = require('supertest') as typeof import('supertest');
  const { DataSource } = require('typeorm') as typeof import('typeorm');
  const { AppModule } = require('../../app.module') as typeof import('../../app.module');
  const { AuthCacheRedisClientProvider } = require('../../engine/core-modules/auth/services/auth-cache-redis-client.provider') as typeof import('../../engine/core-modules/auth/services/auth-cache-redis-client.provider');
  const { PasswordHashingService } = require('../../engine/core-modules/auth/services/password-hashing.service') as typeof import('../../engine/core-modules/auth/services/password-hashing.service');
  const { subscribeToRequestMetrics } = require('../../engine/observability/request-context') as typeof import('../../engine/observability/request-context');
  const { TenantContextService } = require('../../engine/core-modules/tenant/tenant-context.service') as typeof import('../../engine/core-modules/tenant/tenant-context.service');
  const { EnvironmentService } = require('../../engine/core-modules/environment/environment.service') as typeof import('../../engine/core-modules/environment/environment.service');
  const { createAdminDataSource } = require('./helpers/admin-datasource') as typeof import('./helpers/admin-datasource');
  const { TestIdentityFactory } = require('./helpers/test-identities') as typeof import('./helpers/test-identities');
  const { applyGlobalValidationPipe } = require('../../engine/utils/global-validation-pipe') as typeof import('../../engine/utils/global-validation-pipe');
  /* eslint-enable @typescript-eslint/no-var-requires */

  const adminDataSource = createAdminDataSource();
  await adminDataSource.initialize();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = applyGlobalValidationPipe(moduleRef.createNestApplication());
  await app.init();
  try {
    const cacheEnabled = moduleRef.get(EnvironmentService).get('USER_SESSION_CACHE_ENABLED');
    // The value the app actually runs with must be the scenario's, or the comparison is meaningless.
    expect(cacheEnabled).toBe(SCENARIO === 'on');
    const redisProvider = moduleRef.get(AuthCacheRedisClientProvider);
    const factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    const org = await factory.createOrganisation(`usc-perf-${SCENARIO}`);
    const manager = await factory.createInternalManager(org);
    for (let i = 0; i < 10; i++) await factory.createStaff(org, { owner: manager, label: `perf-${i}` });
    const loginRes = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
    const setCookie = (loginRes.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('crewflow_session='))!;
    const cookie = decodeURIComponent(setCookie.split(';')[0]!.slice('crewflow_session='.length));

    const sampleOnce = async () => {
      let captured: RequestCompletePayload | undefined;
      const unsubscribe = subscribeToRequestMetrics((payload) => {
        if (!captured) captured = payload;
      });
      const start = performance.now();
      let errored = false;
      try {
        const res = await request(app.getHttpServer()).get('/rest/v1/auth/me').set('Cookie', [`crewflow_session=${cookie}`]);
        if (res.status >= 400) errored = true;
      } catch {
        errored = true;
      } finally {
        unsubscribe();
      }
      return { durationMs: performance.now() - start, metrics: captured, errored };
    };

    await sampleOnce(); // warmup: the one guaranteed cold MISS (fills the entry when the cache is on)
    const durations: number[] = [];
    const metrics: RequestCompletePayload[] = [];
    let errorCount = 0;
    let hits = 0;
    for (let i = 0; i < SAMPLES_PER_SCENARIO; i++) {
      const { durationMs, metrics: m, errored } = await sampleOnce();
      durations.push(durationMs);
      if (m) metrics.push(m);
      if (errored) errorCount++;
      if (isSessionCacheHit(m?.stages)) hits++;
    }
    const sorted = [...durations].sort((a, b) => a - b);
    const mean = (arr: number[]) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
    const memInfo = await redisProvider.client.info('memory');
    const usedMemoryLine = memInfo.split('\n').find((l) => l.startsWith('used_memory:'));
    return {
      name: 'auth_me_cookie',
      cacheEnabled,
      samples: durations.length,
      wallMs: { p50: Math.round(percentile(sorted, 50)), p95: Math.round(percentile(sorted, 95)), mean: Math.round(mean(durations)) },
      sqlCount: { mean: Math.round(mean(metrics.map((m) => m.sqlCount)) * 100) / 100 },
      redisHitRate: Math.round((hits / SAMPLES_PER_SCENARIO) * 100) / 100,
      errorCount,
      redisUsedMemoryBytes: usedMemoryLine ? Number(usedMemoryLine.split(':')[1]?.trim()) : undefined,
    };
  } finally {
    await app.close();
    await adminDataSource.destroy();
  }
}

/** Parent side: this same file in a fresh jest process with the scenario's flag; returns what the child measured. */
function runChild(scenario: 'off' | 'on', dir: string): ScenarioResult {
  const out = join(dir, `${scenario}.json`);
  const env: NodeJS.ProcessEnv = { ...process.env, USC_PERF_SCENARIO: scenario, USC_PERF_OUT: out, RUN_PERF_BASELINE: 'true' };
  delete env.USER_SESSION_CACHE_ENABLED; // the child sets it from USC_PERF_SCENARIO, before AppModule is imported
  const child = spawnSync(process.execPath, [require.resolve('jest/bin/jest'), '--runInBand', '--ci', '--runTestsByPath', __filename], {
    cwd: process.cwd(),
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (child.status !== 0) {
    // Only the tail of jest's own report; the child never prints a credential (the gate's errors carry no URL).
    const tail = `${child.stdout ?? ''}\n${child.stderr ?? ''}`.split('\n').slice(-40).join('\n');
    throw new Error(`the ${scenario} child run failed (exit ${child.status ?? child.signal})\n${tail}`);
  }
  return JSON.parse(readFileSync(out, 'utf8')) as ScenarioResult;
}

describe('isSessionCacheHit', () => {
  it('is a hit only when the lookup ran and no fill followed', () => {
    expect(isSessionCacheHit({ user_session_cache_get: 1 })).toBe(true);
    expect(isSessionCacheHit({ user_session_cache_get: 1, user_session_cache_set: 1 })).toBe(false);
    expect(isSessionCacheHit({})).toBe(false);
    expect(isSessionCacheHit(undefined)).toBe(false);
  });
});

describeIfEnabled('Redis checkpoint — UserSession cache OFF vs ON performance', () => {
  if (IS_CHILD) {
    it(`measures auth/me under the cookie transport with the UserSession cache ${SCENARIO} (child run)`, async () => {
      const result = await measureThisProcess();
      writeFileSync(process.env.USC_PERF_OUT!, JSON.stringify(result));
    });
    return;
  }

  it('measures auth/me with the UserSession cache off, then on, each in its own process, and writes a comparison artifact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'usc-perf-'));
    const off = runChild('off', dir);
    const on = runChild('on', dir);

    expect(off.cacheEnabled).toBe(false);
    expect(on.cacheEnabled).toBe(true);
    expect(off.errorCount).toBe(0);
    expect(on.errorCount).toBe(0);
    // With the cache off nothing can be served from it; with it on, 18+ of the 20 steady-state samples must be hits.
    expect(off.redisHitRate).toBe(0);
    expect(on.redisHitRate).toBeGreaterThanOrEqual(0.9);
    // The decisive cost assertion: a warm hit removes the cookie-hash lookup (and its pool checkout's RESET ROLE), so ON
    // issues strictly FEWER statements than OFF. Liveness still runs in PostgreSQL either way.
    expect(on.sqlCount.mean).toBeLessThan(off.sqlCount.mean);

    const artifact = {
      capturedAt: new Date().toISOString(),
      database: 'local-disposable (TEST_DATABASE_URL)',
      samplesPerScenario: SAMPLES_PER_SCENARIO,
      scenarios: [off, on],
    };
    const artifactDir = `${process.cwd()}/../../.audit/user-session-cache-performance`;
    mkdirSync(artifactDir, { recursive: true });
    const path = `${artifactDir}/comparison-${Date.now()}.json`;
    writeFileSync(path, JSON.stringify(artifact, null, 2));

    // eslint-disable-next-line no-console
    console.log(`\nUserSession cache OFF-vs-ON comparison written to ${path}\n` + JSON.stringify([off, on], null, 2));
  });
});
