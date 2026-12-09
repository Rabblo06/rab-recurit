import {
  PROVISIONER_INTERVAL_DEFAULT_SECONDS,
  PROVISIONER_INTERVAL_MAX_SECONDS,
  PROVISIONER_INTERVAL_MIN_SECONDS,
  ProvisionerConfigError,
  resolveInProcessProvisioningInterval,
} from './workspace-provisioner.config';

/** The in-process provisioning safety sweep (T4; idle-quiet G: on demand, the interval is only the sweep). Pure: no database, no Redis. */
describe('resolveInProcessProvisioningInterval', () => {
  it('sweep: default 300 s; whole seconds 5..3600 accepted; everything else refused (fail closed, value never echoed)', () => {
    expect(PROVISIONER_INTERVAL_DEFAULT_SECONDS).toBe(300);
    expect(PROVISIONER_INTERVAL_MIN_SECONDS).toBe(5);
    expect(PROVISIONER_INTERVAL_MAX_SECONDS).toBe(3600);
    expect(resolveInProcessProvisioningInterval({})).toEqual({ intervalSeconds: 300, intervalMs: 300_000, maxIntervalMs: 1_200_000 });
    expect(resolveInProcessProvisioningInterval({ WORKSPACE_PROVISIONER_INTERVAL_SECONDS: '' }).intervalSeconds).toBe(300);
    for (const ok of ['5', '30', ' 45 ', '120', '300', '3600']) {
      expect(resolveInProcessProvisioningInterval({ WORKSPACE_PROVISIONER_INTERVAL_SECONDS: ok }).intervalMs).toBe(Number(ok.trim()) * 1000);
    }
    for (const bad of ['0', '4', '3601', '86400', '-5', '5.5', '1e2', '60s', 'sixty', '0x10', 'S3cretValue']) {
      let error: unknown;
      try {
        resolveInProcessProvisioningInterval({ WORKSPACE_PROVISIONER_INTERVAL_SECONDS: bad });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ProvisionerConfigError);
      expect((error as Error).message).toMatch(/^WORKSPACE_PROVISIONER_INTERVAL_SECONDS must be a whole number of seconds from 5 to 3600/);
    }
    let message = '';
    try {
      resolveInProcessProvisioningInterval({ WORKSPACE_PROVISIONER_INTERVAL_SECONDS: 'S3cretValue' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('S3cretValue');
  });

  it('X5.1: the standalone provisioner switch is gone; the interval does not depend on CREWFLOW_PROVISIONER_ENABLED or HWS_RUNTIME_ENABLED', () => {
    expect(Object.keys(jest.requireActual<object>('./workspace-provisioner.config'))).not.toContain('resolveProvisionerConfig');
    for (const extra of [{ CREWFLOW_PROVISIONER_ENABLED: 'false' }, { HWS_RUNTIME_ENABLED: 'true' }, { HWS_RUNTIME_ENABLED: 'false', NODE_ENV: 'production' }]) {
      expect(resolveInProcessProvisioningInterval(extra)).toEqual({ intervalSeconds: 300, intervalMs: 300_000, maxIntervalMs: 1_200_000 });
    }
  });

  it('idle backoff ceiling: four sweep intervals, never below the interval and never above 3600 s', () => {
    expect(resolveInProcessProvisioningInterval({ WORKSPACE_PROVISIONER_INTERVAL_SECONDS: '5' }).maxIntervalMs).toBe(20_000);
    expect(resolveInProcessProvisioningInterval({ WORKSPACE_PROVISIONER_INTERVAL_SECONDS: '1200' }).maxIntervalMs).toBe(3_600_000);
    expect(resolveInProcessProvisioningInterval({ WORKSPACE_PROVISIONER_INTERVAL_SECONDS: '3600' }).maxIntervalMs).toBe(3_600_000);
  });
});
