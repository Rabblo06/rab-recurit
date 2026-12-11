import { ConfigModule } from '@nestjs/config';
import { validate } from '@rab/server/engine/core-modules/environment/env.validation';

import { RETIRED_RETENTION_ENV_VARS, warnRetiredRetentionEnvVars } from './daily-retention.job';

/**
 * Regression (idle measurement, 2026-12-09): the Worker warned that OUTBOX_RETENTION_INTERVAL_MINUTES and
 * AI_RETENTION_INTERVAL_MINUTES "are set but no longer read" when neither was set. `ConfigModule.forRoot({ validate })`
 * copies every key of the validated config that is absent from process.env back INTO process.env, so a class default on a
 * retired setting made it look set by the time the boot warning read process.env. This runs the same path the Worker
 * boots through (validate → ConfigModule's process.env write-back → warning) instead of a hand-built env object.
 */
const base = { DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };

function bootThroughConfigModule(extra: Record<string, string>): void {
  for (const [key, value] of Object.entries(extra)) process.env[key] = value;
  const validated = validate({ ...base, ...extra });
  // The private static ConfigModule.forRoot calls after `validate` (node_modules/@nestjs/config config.module.js).
  (ConfigModule as unknown as { assignVariablesToProcess(config: unknown): void }).assignVariablesToProcess(validated);
}

describe('retired retention settings: boot warning reads only what the operator really set', () => {
  let saved: NodeJS.ProcessEnv;

  beforeEach(() => {
    saved = { ...process.env };
    for (const name of RETIRED_RETENTION_ENV_VARS) delete process.env[name];
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  it('unset: validated config defaults are not written back for retired settings, and nothing is warned', () => {
    bootThroughConfigModule({});
    for (const name of RETIRED_RETENTION_ENV_VARS) expect([name, name in process.env]).toEqual([name, false]);
    const warn = jest.fn();
    expect(warnRetiredRetentionEnvVars(process.env, { warn })).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('set: exactly one warning naming the variable, never its value', () => {
    bootThroughConfigModule({ AI_RETENTION_INTERVAL_MINUTES: '427' });
    const warn = jest.fn();
    expect(warnRetiredRetentionEnvVars(process.env, { warn })).toEqual(['AI_RETENTION_INTERVAL_MINUTES']);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('AI_RETENTION_INTERVAL_MINUTES is set but no longer read');
    expect(line).not.toContain('427');
    expect(line).not.toContain('OUTBOX_RETENTION_INTERVAL_MINUTES');
    expect(line).not.toContain('WORKER_TOKEN_CLEANUP_INTERVAL_SECONDS');
  });
});
