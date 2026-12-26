// Phase A pa-intervals
import { validate } from './env.validation';
import { EnvironmentVariables } from './environment-variables';
import { WORKER_SCAN_INTERVAL_KEYS, WORKER_SCAN_INTERVAL_SETTINGS } from './worker-scan-intervals';

/**
 * Worker scan interval settings: unset ⇒ exactly the historical cadences; every key bounded; anything out of bounds,
 * fractional or non-numeric refuses to boot (fail closed, like every other env key). Pre-existing keys keep their meaning.
 */
const base = { PG_DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };

// Hand-written (not read from the settings table): the cadences the Worker used before these keys existed, in seconds.
const HISTORICAL: Record<string, number> = {
  WORKER_ACCOUNT_INVITE_CLEANUP_INTERVAL_SECONDS: 900,
  WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS: 2,
  WORKER_PUSH_DISPATCH_INTERVAL_SECONDS: 2,
  WORKER_SHIFT_MONITOR_INTERVAL_SECONDS: 300,
  WORKER_ATTENDANCE_MONITOR_INTERVAL_SECONDS: 300,
  WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS: 120,
  WORKER_SHIFT_CANCELLATION_FOLLOWUP_INTERVAL_SECONDS: 60,
  WORKER_OFFER_EXPIRY_INTERVAL_SECONDS: 60,
  WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS: 60,
  WORKER_REPLACEMENT_STAFF_INTERVAL_SECONDS: 120,
  // Idle-quiet E: the daily retention job took over token cleanup's 24 h key and bounds.
  WORKER_DAILY_RETENTION_INTERVAL_SECONDS: 86_400,
  WORKER_STORAGE_CLEANUP_INTERVAL_SECONDS: 86_400,
  WORKER_SHIFT_REPORT_SCHEDULER_INTERVAL_SECONDS: 300,
  WORKER_FINAL_TIMESHEET_INTERVAL_SECONDS: 300,
  WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS: 5,
  WORKER_PAYROLL_PERIOD_ATTENTION_INTERVAL_SECONDS: 1_800,
  WORKER_STAFF_DOCUMENT_EXPIRY_INTERVAL_SECONDS: 3_600,
  WORKER_REPORT_EXPORT_INTERVAL_SECONDS: 15,
  WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS: 2,
};
// Idle-quiet B1: the five outbox dispatchers are woken by an enqueue after commit; the setting is now their safety sweep,
// 300 s by default (interval mode keeps the historical poll above: rab-worker scheduler-plan.ts).
const B1_SAFETY_SWEEP: Record<string, number> = {
  WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS: 300,
  WORKER_PUSH_DISPATCH_INTERVAL_SECONDS: 300,
  WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS: 300,
  WORKER_REPORT_EXPORT_INTERVAL_SECONDS: 300,
  WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS: 300,
};

describe('worker scan interval environment variables (Phase A)', () => {
  it('unset: every key defaults to the historical cadence (the five outbox dispatchers: the 300 s safety sweep)', () => {
    const env = validate({ ...base }) as unknown as Record<string, unknown>;
    expect(Object.keys(HISTORICAL).sort()).toEqual([...WORKER_SCAN_INTERVAL_KEYS].sort());
    for (const [key, seconds] of Object.entries(HISTORICAL)) expect([key, env[key]]).toEqual([key, B1_SAFETY_SWEEP[key] ?? seconds]);
    // The sweep stays configurable: down to the old fast poll, and up to an hour.
    for (const key of Object.keys(B1_SAFETY_SWEEP)) expect(WORKER_SCAN_INTERVAL_SETTINGS[key as keyof typeof WORKER_SCAN_INTERVAL_SETTINGS].maxSeconds).toBe(3_600);
  });

  it('pre-existing keys keep their meaning and defaults (minutes keys, enable switches, reconcile period)', () => {
    const env = validate({ ...base });
    expect(env.LOGIN_HANDOFF_CLEANUP_INTERVAL_MINUTES).toBe(15);
    // Idle-quiet E: retired and read by nothing; no default, so ConfigModule does not write them into process.env.
    expect(env.OUTBOX_RETENTION_INTERVAL_MINUTES).toBeUndefined();
    expect(env.AI_RETENTION_INTERVAL_MINUTES).toBeUndefined();
    expect(env.REALTIME_ENABLED).toBe(false);
    expect(env.PUSH_ENABLED).toBe(false);
    expect(env.WORKER_SCHEDULER).toBe('interval');
    expect(env.WORKER_SCHEDULER_RECONCILE_SECONDS).toBe(60);
  });

  it('owner rule 2026-11-06: MANAGER_CONFIRMATION_TIMEOUT_MINUTES no longer exists; a deployment still setting it boots, and nothing reads it', () => {
    expect(new EnvironmentVariables()).not.toHaveProperty('MANAGER_CONFIRMATION_TIMEOUT_MINUTES'); // no longer a declared setting
    const env = validate({ ...base, MANAGER_CONFIRMATION_TIMEOUT_MINUTES: '60' }) as unknown as Record<string, unknown>; // still boots
    // The Worker scan cadence of the (now deadline) job is unchanged.
    expect(env.WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS).toBe(60);
  });

  it.each(Object.entries(WORKER_SCAN_INTERVAL_SETTINGS))('%s accepts its inclusive bounds', (key, s) => {
    expect((validate({ ...base, [key]: String(s.minSeconds) }) as unknown as Record<string, unknown>)[key]).toBe(s.minSeconds);
    expect((validate({ ...base, [key]: String(s.maxSeconds) }) as unknown as Record<string, unknown>)[key]).toBe(s.maxSeconds);
  });

  it.each(Object.entries(WORKER_SCAN_INTERVAL_SETTINGS))('%s refuses to boot below/above its bounds, fractional or non-numeric', (key, s) => {
    for (const bad of [String(s.minSeconds - 1), String(s.maxSeconds + 1), '1.5', 'abc', '-1', '0', '60s', 'Infinity']) {
      expect(() => validate({ ...base, [key]: bad })).toThrow(new RegExp(`Invalid environment configuration[\\s\\S]*${key}`));
    }
  });

  it('an empty value means unset (the shared normalisation), so the default applies', () => {
    const env = validate({ ...base, WORKER_OFFER_EXPIRY_INTERVAL_SECONDS: '' }) as unknown as Record<string, unknown>;
    expect(env.WORKER_OFFER_EXPIRY_INTERVAL_SECONDS).toBe(60);
  });
});
