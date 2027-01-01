import { DataSource } from 'typeorm';

import { withAdvisoryLock } from '../../core/locking/advisory-lock';
import { runScopedForOrg } from '../../core/database/scoped-job';
import { DAILY_RETENTION_STEPS, DAILY_RETENTION_TARGETS, reportDailyRetentionResult, runDailyRetentionCycle } from './daily-retention.job';
import {
  parseRetentionOverride,
  PERSONAL_DATA_RETENTION_BATCH,
  PERSONAL_DATA_RETENTION_LOCKS,
  PERSONAL_DATA_RETENTION_MAX_BATCHES,
  PERSONAL_DATA_RETENTION_OFF,
  PERSONAL_DATA_RETENTION_STEPS,
  PersonalDataRetentionConfig,
  PersonalDataRetentionStep,
  PersonalDataRunOptions,
  refusalLines,
  resolvePersonalDataRetentionConfig,
  retentionGuard,
  runGuardedScope,
  runPersonalDataRetention,
} from './personal-data-retention.job';

/**
 * Phase D-1 N1-N4 (unit): modes off / report / purge, the 10 % guard per organisation and per run (owner Q-D3), the per-run
 * cap at `candidates`, the one-day override (both keys, today only, known steps only, fail closed), fixed log lines (counts
 * only). The SQL functions themselves are proven against PostgreSQL by retention-purge-functions.integration.spec.ts.
 */
jest.mock('../../core/locking/advisory-lock', () => ({
  withAdvisoryLock: jest.fn(async (_ds: unknown, _name: string, work: () => Promise<unknown>) => ({ acquired: true, value: await work() })),
}));
jest.mock('@rab/server/engine/worker-shared/maintenance-catalogue', () => ({
  organisationIds: jest.fn(async function* () {
    yield 'org-a';
    yield 'org-b';
  }),
}));
jest.mock('../../core/database/scoped-job', () => ({
  runScopedForOrg: jest.fn(async (_tc: unknown, organisationId: string, workspaceId: string | null, fn: (m: unknown) => Promise<unknown>, options?: unknown) =>
    fn({ query: (sql: string, params: unknown[]) => mockScopedQuery(organisationId, workspaceId, sql, params, options) }),
  ),
}));

let mockScopedQuery: (organisationId: string, workspaceId: string | null, sql: string, params: unknown[], options?: unknown) => Promise<unknown>;

const config = (over: Partial<PersonalDataRetentionConfig> = {}): PersonalDataRetentionConfig => ({
  notifications: { mode: 'purge', readDays: 90, unreadDays: 180 },
  sessions: { mode: 'purge', days: 30 },
  loginHistory: { mode: 'purge', days: 365 },
  ...over,
});

const noOverride = { steps: new Set<PersonalDataRetentionStep>() };
const options = (over: Partial<PersonalDataRunOptions> = {}): PersonalDataRunOptions => ({ pauseMs: 0, capScale: 1, override: noOverride, errorLabel: () => 'Error', ...over });

function systemDb(counts: Record<'user_session' | 'login_history', { candidates: unknown; total: unknown; perBatch?: number[] }>) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const left = { user_session: [...(counts.user_session.perBatch ?? [])], login_history: [...(counts.login_history.perBatch ?? [])] };
  const query = jest.fn(async (sql: string, params: unknown[]) => {
    calls.push({ sql, params });
    const table = /user_session/.test(sql) ? 'user_session' : 'login_history';
    if (/worker_count_/.test(sql)) return [{ candidates: counts[table].candidates, total: counts[table].total }];
    const n = left[table].shift();
    return [{ n: n ?? Math.min(Number(params[1]), 0) }];
  });
  return { ds: { query } as unknown as DataSource, calls, query };
}

const deps = (runtime: DataSource) => ({
  runtimeDataSource: runtime,
  lockDataSource: { tag: 'lock' } as unknown as DataSource,
  tenantContext: { tag: 'tenant' } as never,
  sleep: jest.fn().mockResolvedValue(undefined),
});

beforeEach(() => {
  jest.clearAllMocks();
  mockScopedQuery = async () => [{ candidates: 0, total: 0 }];
});

describe('the 10 % guard (owner Q-D3, SQL-REVIEW §102 A1)', () => {
  it.each([
    [0, 100, false, 'nothing'],
    [0, 0, false, 'nothing'],
    [10, 100, false, 'proceed'],
    [11, 100, false, 'refuse-share'],
    [11, 100, true, 'proceed'],
    [1, 0, false, 'refuse-total'],
    [1, 0, true, 'refuse-total'],
    [5, null, true, 'refuse-total'],
    [5, undefined, false, 'refuse-total'],
    [101, 100, true, 'refuse-total'],
    [null, 100, false, 'refuse-total'],
    ['x', 100, false, 'refuse-total'],
    ['10', '100', false, 'proceed'], // bigint arrives as a string from pg
    ['11', '100', false, 'refuse-share'],
  ])('candidates %p of total %p, override %p ⇒ %s', (c, t, o, want) => {
    expect(retentionGuard(c, t, o as boolean)).toBe(want);
  });
});

describe('one guarded scope', () => {
  const base = { maxBatches: 100, pauseMs: 5, sleep: jest.fn().mockResolvedValue(undefined), deadline: Number.POSITIVE_INFINITY, now: () => 0 };

  it('purge stops once this run has deleted `candidates` rows (per run, never per batch), each batch at most 1 000', async () => {
    const purgeBatch = jest.fn(async (n: number) => n);
    const r = await runGuardedScope({ ...base, mode: 'purge', overridden: false, count: async () => ({ candidates: '2500', total: '100000' }), purgeBatch });
    expect(purgeBatch.mock.calls.map((c) => c[0])).toEqual([1000, 1000, 500]);
    expect(r).toEqual({ candidates: 2500, total: 100000, deleted: 2500, batches: 3, capped: false });
    expect(base.sleep).toHaveBeenCalledTimes(2);
    expect(PERSONAL_DATA_RETENTION_BATCH).toBe(1000);
  });

  it('a short batch means drained: no further call even below `candidates`', async () => {
    const purgeBatch = jest.fn().mockResolvedValueOnce(1000).mockResolvedValueOnce(3);
    const r = await runGuardedScope({ ...base, mode: 'purge', overridden: false, count: async () => ({ candidates: 2500, total: 100000 }), purgeBatch });
    expect(purgeBatch).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ deleted: 1003, batches: 2, capped: false });
  });

  it('the batch cap and the time budget stop the scope as `capped`', async () => {
    const purgeBatch = jest.fn(async (n: number) => n);
    expect(await runGuardedScope({ ...base, maxBatches: 2, mode: 'purge', overridden: false, count: async () => ({ candidates: 5000, total: 100000 }), purgeBatch })).toMatchObject({
      deleted: 2000,
      batches: 2,
      capped: true,
    });
    let t = 0;
    const r = await runGuardedScope({ ...base, deadline: 2, now: () => t++, mode: 'purge', overridden: false, count: async () => ({ candidates: 5000, total: 100000 }), purgeBatch });
    expect(r).toMatchObject({ batches: 2, capped: true });
  });

  it('refused (share or total) and report mode never call the purge', async () => {
    const purgeBatch = jest.fn();
    expect(await runGuardedScope({ ...base, mode: 'purge', overridden: false, count: async () => ({ candidates: 11, total: 100 }), purgeBatch })).toMatchObject({ refused: 'share', deleted: 0 });
    expect(await runGuardedScope({ ...base, mode: 'purge', overridden: true, count: async () => ({ candidates: 11, total: 0 }), purgeBatch })).toMatchObject({ refused: 'total', deleted: 0 });
    expect(await runGuardedScope({ ...base, mode: 'report', overridden: false, count: async () => ({ candidates: 5, total: 100 }), purgeBatch })).toEqual({
      candidates: 5,
      total: 100,
      deleted: 0,
      batches: 0,
      capped: false,
    });
    expect(await runGuardedScope({ ...base, mode: 'report', overridden: false, count: async () => ({ candidates: 50, total: 100 }), purgeBatch })).toMatchObject({ refused: 'share' });
    expect(purgeBatch).not.toHaveBeenCalled();
  });

  it('nothing to do: no purge call', async () => {
    const purgeBatch = jest.fn();
    expect(await runGuardedScope({ ...base, mode: 'purge', overridden: true, count: async () => ({ candidates: 0, total: 0 }), purgeBatch })).toMatchObject({ deleted: 0, batches: 0 });
    expect(purgeBatch).not.toHaveBeenCalled();
  });
});

describe('the one-day override (RETENTION_PURGE_OVERRIDE_DATE + _STEPS)', () => {
  const today = new Date('2027-01-05T13:00:00Z');

  it('both keys, today (UTC), known steps: lifts exactly those steps', () => {
    const o = parseRetentionOverride({ RETENTION_PURGE_OVERRIDE_DATE: '2027-01-05', RETENTION_PURGE_OVERRIDE_STEPS: 'sessions, login-history' }, today);
    expect([...o.steps].sort()).toEqual(['login-history', 'sessions']);
    expect(o.warning).toBeUndefined();
  });

  it('neither key: no override, no warning', () => {
    expect(parseRetentionOverride({}, today)).toEqual({ steps: new Set() });
  });

  it.each([
    [{ RETENTION_PURGE_OVERRIDE_DATE: '2027-01-05' }, /must both be set/],
    [{ RETENTION_PURGE_OVERRIDE_STEPS: 'sessions' }, /must both be set/],
    [{ RETENTION_PURGE_OVERRIDE_DATE: '2027-01-04', RETENTION_PURGE_OVERRIDE_STEPS: 'sessions' }, /not today/],
    [{ RETENTION_PURGE_OVERRIDE_DATE: '2027-01-06', RETENTION_PURGE_OVERRIDE_STEPS: 'sessions' }, /not today/],
    [{ RETENTION_PURGE_OVERRIDE_DATE: '2027-02-30', RETENTION_PURGE_OVERRIDE_STEPS: 'sessions' }, /not a YYYY-MM-DD day/],
    [{ RETENTION_PURGE_OVERRIDE_DATE: '05/01/2027', RETENTION_PURGE_OVERRIDE_STEPS: 'sessions' }, /not a YYYY-MM-DD day/],
    [{ RETENTION_PURGE_OVERRIDE_DATE: '2027-01-05', RETENTION_PURGE_OVERRIDE_STEPS: 'sessions,audit' }, /must list only/],
    [{ RETENTION_PURGE_OVERRIDE_DATE: '2027-01-05', RETENTION_PURGE_OVERRIDE_STEPS: 'sessions,' }, /must list only/],
    [{ RETENTION_PURGE_OVERRIDE_DATE: '2027-01-05', RETENTION_PURGE_OVERRIDE_STEPS: 'outbox' }, /must list only/],
    [{ RETENTION_PURGE_OVERRIDE_DATE: '2027-01-05', RETENTION_PURGE_OVERRIDE_STEPS: 'SESSIONS' }, /must list only/],
  ])('malformed, expired or partial %p: ignored with a warning (fail closed)', (env, why) => {
    const o = parseRetentionOverride(env as Record<string, string>, today);
    expect(o.steps.size).toBe(0);
    expect(o.warning).toMatch(why);
    expect(o.warning).toMatch(/the 10 % guard applies to every step/);
    expect(o.warning).not.toMatch(/2027|05\/01/); // never echoes the value
  });
});

describe('the three steps', () => {
  it('every mode off (the default): no lock, no query, three skipped steps', async () => {
    const { ds, query } = systemDb({ user_session: { candidates: 0, total: 0 }, login_history: { candidates: 0, total: 0 } });
    const r = await runPersonalDataRetention(deps(ds), PERSONAL_DATA_RETENTION_OFF, options());
    expect(r.map((s) => [s.step, s.status, s.skipped])).toEqual([
      ['notifications', 'skipped', 'disabled'],
      ['sessions', 'skipped', 'disabled'],
      ['login-history', 'skipped', 'disabled'],
    ]);
    expect(query).not.toHaveBeenCalled();
    expect(withAdvisoryLock).not.toHaveBeenCalled();
    expect(runScopedForOrg).not.toHaveBeenCalled();
  });

  it('resolvePersonalDataRetentionConfig: anything but report / purge is off; missing settings keep every step off', () => {
    expect(resolvePersonalDataRetentionConfig({ get: () => undefined })).toMatchObject({
      notifications: { mode: 'off' },
      sessions: { mode: 'off' },
      loginHistory: { mode: 'off' },
    });
    const env: Record<string, unknown> = {
      NOTIFICATION_RETENTION_MODE: 'report',
      NOTIFICATION_RETENTION_READ_DAYS: 90,
      NOTIFICATION_RETENTION_UNREAD_DAYS: 180,
      SESSION_RETENTION_MODE: 'PURGE',
      SESSION_RETENTION_DAYS: 30,
      LOGIN_HISTORY_RETENTION_MODE: 'purge',
      LOGIN_HISTORY_RETENTION_DAYS: 365,
    };
    expect(resolvePersonalDataRetentionConfig({ get: (k) => env[k] })).toEqual({
      notifications: { mode: 'report', readDays: 90, unreadDays: 180 },
      sessions: { mode: 'off', days: 30 },
      loginHistory: { mode: 'purge', days: 365 },
    });
  });

  it('notifications: per organisation, the organisation bound (workspace null), count read-only, purge as the same organisation', async () => {
    const seen: Array<[string, string | null, string, unknown]> = [];
    mockScopedQuery = async (org, ws, sql, params, opts) => {
      seen.push([org, ws, /count_expired_notifications/.test(sql) ? 'count' : 'purge', opts]);
      if (/count_expired_notifications/.test(sql)) return [{ candidates: org === 'org-a' ? '5' : '50', total: '100' }];
      expect(params).toEqual([90, 180, 5]);
      return [{ n: 5 }];
    };
    const { ds } = systemDb({ user_session: { candidates: 0, total: 0 }, login_history: { candidates: 0, total: 0 } });
    const r = await runPersonalDataRetention(deps(ds), config({ sessions: { mode: 'off', days: 30 }, loginHistory: { mode: 'off', days: 365 } }), options());
    expect(seen).toEqual([
      ['org-a', null, 'count', { readOnly: true }],
      ['org-a', null, 'purge', undefined],
      ['org-b', null, 'count', { readOnly: true }], // 50 of 100: refused by the guard, no purge call for org-b
    ]);
    expect(r[0]).toMatchObject({
      step: 'notifications',
      status: 'ran',
      mode: 'purge',
      rows: { notification: 5 },
      refusals: [{ scope: 'organisation', reason: 'share', candidates: 50, total: 100, period: 'read 90 d / unread 180 d' }],
    });
    expect(refusalLines(r[0]!)).toEqual([
      'daily retention: step notifications refused in 1 organisation scope by the 10 % guard (candidates=50 total=100 period=read 90 d / unread 180 d); nothing deleted',
    ]);
    expect(JSON.stringify(refusalLines(r[0]!))).not.toMatch(/org-b/);
  });

  it('sessions / login history: system-wide, count then purge in batches up to `candidates`, through the reviewed functions only', async () => {
    const { ds, calls } = systemDb({
      user_session: { candidates: '1500', total: '20000', perBatch: [1000, 500] },
      login_history: { candidates: '3', total: '1000', perBatch: [3] },
    });
    const r = await runPersonalDataRetention(deps(ds), config({ notifications: { mode: 'off', readDays: 90, unreadDays: 180 } }), options());
    expect(calls).toEqual([
      { sql: 'SELECT candidates, total FROM core.worker_count_user_session_retention(make_interval(days => $1))', params: [30] },
      { sql: 'SELECT core.worker_cleanup_user_sessions(make_interval(days => $1), $2::integer, false) AS n', params: [30, 1000] },
      { sql: 'SELECT core.worker_cleanup_user_sessions(make_interval(days => $1), $2::integer, false) AS n', params: [30, 500] },
      { sql: 'SELECT candidates, total FROM core.worker_count_login_history_retention(make_interval(days => $1))', params: [365] },
      { sql: 'SELECT core.worker_cleanup_login_history(make_interval(days => $1), $2::integer, false) AS n', params: [365, 3] },
    ]);
    expect(r.slice(1)).toEqual([
      { step: 'sessions', status: 'ran', mode: 'purge', rows: { user_session: 1500 }, batches: 2, capped: false },
      { step: 'login-history', status: 'ran', mode: 'purge', rows: { login_history: 3 }, batches: 1, capped: false },
    ]);
    // Each step under its own session advisory lock, never the SQL's own transaction-lock names.
    expect((withAdvisoryLock as jest.Mock).mock.calls.map((c) => c[1])).toEqual([PERSONAL_DATA_RETENTION_LOCKS.sessions, PERSONAL_DATA_RETENTION_LOCKS['login-history']]);
    expect(Object.values(PERSONAL_DATA_RETENTION_LOCKS)).not.toContain('crewflow:user-session-retention:v1');
    expect(Object.values(PERSONAL_DATA_RETENTION_LOCKS)).not.toContain('crewflow:login-history-retention:v1');
  });

  it('the first backlog run (> 10 %) is refused without the override and runs with it, for the named step only', async () => {
    const counts = { user_session: { candidates: 600, total: 1000, perBatch: [600] }, login_history: { candidates: 700, total: 1000, perBatch: [700] } };
    const off = config({ notifications: { mode: 'off', readDays: 90, unreadDays: 180 } });
    const refused = await runPersonalDataRetention(deps(systemDb(counts).ds), off, options());
    expect(refused.slice(1).map((s) => [s.step, s.rows, s.refusals?.[0]?.reason])).toEqual([
      ['sessions', { user_session: 0 }, 'share'],
      ['login-history', { login_history: 0 }, 'share'],
    ]);
    const today = parseRetentionOverride({ RETENTION_PURGE_OVERRIDE_DATE: new Date().toISOString().slice(0, 10), RETENTION_PURGE_OVERRIDE_STEPS: 'sessions' });
    const db = systemDb(counts);
    const lifted = await runPersonalDataRetention(deps(db.ds), off, options({ override: today }));
    expect(lifted[1]).toMatchObject({ step: 'sessions', rows: { user_session: 600 }, overridden: true });
    expect(lifted[2]).toMatchObject({ step: 'login-history', rows: { login_history: 0 }, refusals: [{ reason: 'share' }] });
    expect(db.calls.filter((c) => /worker_cleanup_login_history/.test(c.sql))).toEqual([]);
  });

  it('report mode: counts only (no purge call), and says when the guard would refuse', async () => {
    const db = systemDb({ user_session: { candidates: 600, total: 1000 }, login_history: { candidates: 2, total: 1000 } });
    const r = await runPersonalDataRetention(
      deps(db.ds),
      { notifications: { mode: 'off', readDays: 90, unreadDays: 180 }, sessions: { mode: 'report', days: 30 }, loginHistory: { mode: 'report', days: 365 } },
      options(),
    );
    expect(db.calls.every((c) => /worker_count_/.test(c.sql))).toBe(true);
    expect(r.slice(1).map((s) => [s.step, s.mode, s.rows])).toEqual([
      ['sessions', 'report', { user_session: 600 }],
      ['login-history', 'report', { login_history: 2 }],
    ]);
    expect(refusalLines(r[1]!)).toEqual([
      'daily retention: step sessions would be refused in 1 system scope by the 10 % guard (candidates=600 total=1000 period=30 d); nothing deleted',
    ]);
  });

  it('a total of 0 / NULL with candidates refuses (fail closed); a period below the floor fails the step before any call', async () => {
    const db = systemDb({ user_session: { candidates: 5, total: null }, login_history: { candidates: 5, total: 0 } });
    const r = await runPersonalDataRetention(deps(db.ds), config({ notifications: { mode: 'off', readDays: 90, unreadDays: 180 } }), options());
    expect(r.slice(1).map((s) => [s.step, s.refusals?.[0]?.reason, s.rows])).toEqual([
      ['sessions', 'total', { user_session: 0 }],
      ['login-history', 'total', { login_history: 0 }],
    ]);
    const low = systemDb({ user_session: { candidates: 0, total: 0 }, login_history: { candidates: 0, total: 0 } });
    const bad = await runPersonalDataRetention(
      deps(low.ds),
      { notifications: { mode: 'purge', readDays: 89, unreadDays: 180 }, sessions: { mode: 'purge', days: 29 }, loginHistory: { mode: 'purge', days: Number.NaN } },
      options({ errorLabel: (e: unknown) => (e as Error).constructor.name }),
    );
    expect(bad.map((s) => [s.step, s.status])).toEqual([
      ['notifications', 'failed'],
      ['sessions', 'failed'],
      ['login-history', 'failed'],
    ]);
    expect(low.query).not.toHaveBeenCalled();
  });

  it('a failing step is isolated: the next step still runs', async () => {
    const query = jest.fn(async (sql: string) => {
      if (/user_session/.test(sql)) throw Object.assign(new Error('secret detail'), { code: '42501' });
      return /worker_count_/.test(sql) ? [{ candidates: 0, total: 10 }] : [{ n: 0 }];
    });
    const r = await runPersonalDataRetention(
      deps({ query } as unknown as DataSource),
      config({ notifications: { mode: 'off', readDays: 90, unreadDays: 180 } }),
      options({ errorLabel: (e: unknown) => `SQLSTATE ${(e as { code: string }).code}` }),
    );
    expect(r.slice(1).map((s) => [s.step, s.status, s.error])).toEqual([
      ['sessions', 'failed', 'SQLSTATE 42501'],
      ['login-history', 'ran', undefined],
    ]);
  });

  it('the batch cap scales like the other daily steps (20 × capScale) and the budget stops a step', async () => {
    const db = systemDb({ user_session: { candidates: 1_000_000, total: 1_000_000, perBatch: Array(100).fill(1000) }, login_history: { candidates: 0, total: 0 } });
    const override = { steps: new Set<PersonalDataRetentionStep>(['sessions']) };
    const r = await runPersonalDataRetention(deps(db.ds), config({ notifications: { mode: 'off', readDays: 90, unreadDays: 180 } }), options({ capScale: 2, override }));
    expect(r[1]).toMatchObject({ step: 'sessions', batches: PERSONAL_DATA_RETENTION_MAX_BATCHES * 2, capped: true, rows: { user_session: 40_000 } });
  });
});

describe('wired into the daily retention job', () => {
  it('the three steps are daily steps with exactly the §93 targets', () => {
    expect(DAILY_RETENTION_STEPS.slice(-3)).toEqual([...PERSONAL_DATA_RETENTION_STEPS]);
    expect(DAILY_RETENTION_TARGETS.filter((t) => (PERSONAL_DATA_RETENTION_STEPS as readonly string[]).includes(t.step)).map((t) => [t.step, t.fn, t.tables])).toEqual([
      ['notifications', 'core.purge_expired_notifications(interval,interval,integer,boolean)', ['core.notification', 'core.push_delivery']],
      ['sessions', 'core.worker_cleanup_user_sessions(interval,integer,boolean)', ['core.user_session', 'core.login_handoff']],
      ['login-history', 'core.worker_cleanup_login_history(interval,integer,boolean)', ['core.login_history']],
    ]);
  });

  it('the daily cycle passes its pause, cap scale, budget and override; logs counts, the override and refusals only', async () => {
    const runPersonalData = jest.fn().mockResolvedValue([
      { step: 'notifications', status: 'skipped', skipped: 'disabled', rows: {} },
      { step: 'sessions', status: 'ran', mode: 'purge', rows: { user_session: 7 }, batches: 1, capped: false, overridden: true },
      { step: 'login-history', status: 'ran', mode: 'purge', rows: { login_history: 0 }, batches: 0, capped: false, refusals: [{ scope: 'system', reason: 'share', candidates: 300, total: 1000, period: '365 d' }] },
    ]);
    const override = { steps: new Set<PersonalDataRetentionStep>(['sessions']) };
    const d = {
      runtimeDataSource: {} as DataSource,
      lockDataSource: {} as DataSource,
      tenantContext: {} as never,
      runTokenCleanup: jest.fn().mockResolvedValue({ refreshTokensDeleted: 0, passwordResetTokensDeleted: 0, oauthTransactionsDeleted: 0, batches: 0, capHit: false, steps: [] }),
      runOutboxRetention: jest.fn().mockResolvedValue({ ran: false, skipped: 'disabled', rows: {}, scopes: 0, truncated: 0 }),
      runPersonalData,
    };
    const result = await runDailyRetentionCycle(d as never, {
      batchPauseMs: 200,
      capScale: 24,
      stepBudgetMs: 900_000,
      outbox: { enabled: false, mode: 'report', days: { email_outbox: 30, push_delivery: 30, realtime_event: 7, worker_event: 30 }, batchSize: 1000, maxBatchesPerScope: 20 },
      aiMode: 'off',
      personalData: config(),
      retentionOverride: override,
    });
    expect(runPersonalData.mock.calls[0][1]).toEqual(config());
    expect(runPersonalData.mock.calls[0][2]).toMatchObject({ pauseMs: 200, capScale: 24, budgetMs: 900_000, override });
    const log = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    expect(reportDailyRetentionResult(result, log)).toBe(7);
    expect(log.log).toHaveBeenCalledWith('daily retention: step sessions deleted: user_session=7 batches=1');
    expect(log.warn).toHaveBeenCalledWith('daily retention: step sessions ran with the one-day 10 % guard override (RETENTION_PURGE_OVERRIDE_DATE / _STEPS)');
    expect(log.warn).toHaveBeenCalledWith(
      'daily retention: step login-history refused in 1 system scope by the 10 % guard (candidates=300 total=1000 period=365 d); nothing deleted',
    );
  });
});
