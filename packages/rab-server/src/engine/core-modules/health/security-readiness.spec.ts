import { ServiceUnavailableException } from '@nestjs/common';
import { HealthCheckService } from '@nestjs/terminus';
import { HealthCheckExecutor } from '@nestjs/terminus/dist/health-check/health-check-executor.service';

import { ReadinessController } from './readiness.controller';
import { ReadinessService } from './readiness.service';
import { registerSecurityReadiness, resetSecurityReadinessForTests, securityReady, startSecurityPostureMonitoring } from './security-readiness';

/**
 * Owner-login architecture: Agent 3's semantic posture monitor and audit sink, wired by the API and the Worker. Drift turns
 * /readyz unready (and /healthz 503, from memory); an invalid sink configuration refuses to start; no baseline = no monitor (said once).
 */
describe('security readiness (posture monitor → /readyz)', () => {
  afterEach(() => resetSecurityReadinessForTests());

  it('ready until a provider says otherwise; a throwing provider is not ready (fail closed)', () => {
    expect(securityReady()).toBe(true);
    let ok = true;
    registerSecurityReadiness(() => ok);
    expect(securityReady()).toBe(true);
    ok = false;
    expect(securityReady()).toBe(false);
    resetSecurityReadinessForTests();
    registerSecurityReadiness(() => {
      throw new Error('boom');
    });
    expect(securityReady()).toBe(false);
  });

  it('/readyz: the dependencies AND the security condition; drift makes it 503 with reason security-posture-drift (memory, no query)', async () => {
    const db = { pingCheck: jest.fn(async () => ({ database: { status: 'up' } })) };
    const databaseLogin = { isHealthy: jest.fn(async () => ({ databaseLogin: { status: 'up' } })) };
    const readiness = new ReadinessService(db as never, databaseLogin as never, async () => 'PONG', { probeCacheMs: 20_000 });
    await readiness.onApplicationBootstrap();
    const controller = new ReadinessController(
      new HealthCheckService(new HealthCheckExecutor(), { getErrorMessage: () => '' } as never, { error: () => undefined, setContext: () => undefined } as never),
      readiness,
    );
    // The informational upgrade entry (a boolean; this graph has no status service) and `databaseLogin` (2026-11-13).
    await expect(controller.check()).resolves.toMatchObject({
      status: 'ok',
      details: {
        database: { status: 'up' },
        databaseLogin: { status: 'up' },
        redis: { status: 'up' },
        security: { status: 'up' },
        upgrade: { status: 'up', upgradeFailed: false },
      },
    });
    registerSecurityReadiness(() => false);
    let thrown: unknown;
    try {
      await controller.check();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ServiceUnavailableException);
    expect((thrown as ServiceUnavailableException).getResponse()).toMatchObject({ error: { security: { status: 'down', reason: 'security-posture-drift' } } });
    expect(db.pingCheck).toHaveBeenCalledTimes(1); // the drift was read from memory; the cached probe was reused
  });

  it('startSecurityPostureMonitoring: an invalid audit-sink configuration throws (the caller refuses to start); no baseline → no monitor', () => {
    const lines: string[] = [];
    expect(() => startSecurityPostureMonitoring({ dataSource: {} as never, baseline: undefined, processLabel: 'api process', env: { CREWFLOW_AUDIT_SINK: 'nonsense' }, log: (l) => lines.push(l) })).toThrow();
    const started = startSecurityPostureMonitoring({ dataSource: {} as never, baseline: undefined, processLabel: 'api process', env: {}, log: (l) => lines.push(l) });
    expect(started.monitor).toBeNull();
    expect(lines.join('\n')).toMatch(/no boot posture baseline was read/);
    expect(securityReady()).toBe(true);
  });

  it('startSecurityPostureMonitoring: a bad SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES refuses to start even with no baseline (fail closed)', () => {
    for (const bad of ['61', '0', 'abc', '1.5']) {
      expect(() =>
        startSecurityPostureMonitoring({ dataSource: {} as never, baseline: undefined, processLabel: 'worker process', env: { SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES: bad }, log: () => undefined }),
      ).toThrow(/whole number of minutes between 1 and 60/);
    }
    expect(startSecurityPostureMonitoring({ dataSource: {} as never, baseline: undefined, processLabel: 'worker process', env: { SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES: '1' }, log: () => undefined }).monitor).toBeNull();
  });

  it('with a baseline: the monitor is started, registered as readiness, and drift (a changed posture) turns readiness false', async () => {
    const baseline = { sha256: 'a'.repeat(64) } as never;
    const started = startSecurityPostureMonitoring({ dataSource: {} as never, baseline, processLabel: 'worker process', env: {}, log: () => undefined });
    try {
      expect(started.monitor).not.toBeNull();
      expect(securityReady()).toBe(true);
      // Simulate what checkOnce records on drift (the comparison itself is Agent 3's, tested in its own spec).
      (started.monitor as unknown as { state: { ready: boolean } }).state.ready = false;
      expect(securityReady()).toBe(false);
    } finally {
      started.stop();
    }
  });
});
