import { DataSource } from 'typeorm';

import { securityAuditSinkConfig } from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';

import {
  auditShipPurgeEnabled,
  AUDIT_SHIP_PURGE_BATCH,
  AUDIT_SHIP_PURGE_MAX_BATCHES,
  capScaleFor,
  DAILY_RETENTION_CAPPED_WARN_RUNS,
  DAILY_RETENTION_STEP_BUDGET_MS,
  DailyRetentionConfig,
  formatCappedStreaks,
  nextCappedStreaks,
  parseCappedStreaks,
  retiredRetentionEnvVarsSet,
  warnPersistentlyCapped,
  warnRetiredRetentionEnvVars,
  DailyRetentionDeps,
  errorLabelOf,
  reportDailyRetentionResult,
  resolveDailyRetentionConfig,
  runAuditShipUnshippedPurge,
  runDailyRetentionCycle,
} from './daily-retention.job';
import { runOutboxRetentionCycle } from './outbox-retention.job';
import { runTokenCleanupCycle, TOKEN_CLEANUP_BATCH } from './token-cleanup.job';

/**
 * Idle-quiet E — the ONE daily retention job (unit): step order and isolation, the owner gates of the outbox and AI steps,
 * the batch size and the pause between batches reaching every step, per-type counts in the log, and the fixed-message
 * failure after every step has run. The real deletes are covered against PostgreSQL by daily-retention.integration.spec.ts.
 */
jest.mock('../../core/locking/advisory-lock', () => ({
  withAdvisoryLock: jest.fn(async (_ds: unknown, _name: string, work: () => Promise<unknown>) => ({ acquired: true, value: await work() })),
}));

const config = (over: Partial<DailyRetentionConfig> = {}): DailyRetentionConfig => ({
  batchPauseMs: 200,
  outbox: { enabled: true, mode: 'purge', days: { email_outbox: 30, push_delivery: 30, realtime_event: 7, worker_event: 30 }, batchSize: 1000, maxBatchesPerScope: 20 },
  aiMode: 'purge',
  ...over,
});

const tokenResult = (over: Partial<Awaited<ReturnType<typeof runTokenCleanupCycle>>> = {}) => ({
  refreshTokensDeleted: 1200,
  passwordResetTokensDeleted: 5,
  oauthTransactionsDeleted: 7,
  batches: 3,
  capHit: false,
  steps: [
    { step: 'auth-tokens' as const, batches: 2, rowsDeleted: 1205, drained: true, stoppedBy: null, failed: false, sqlState: null },
    { step: 'oauth-transaction-state' as const, batches: 1, rowsDeleted: 7, drained: true, stoppedBy: null, failed: false, sqlState: null },
  ],
  ...over,
});

function depsWith(over: Partial<DailyRetentionDeps> = {}) {
  const runTokenCleanup = jest.fn().mockResolvedValue(tokenResult());
  const runOutboxRetention = jest.fn().mockResolvedValue({ ran: true, mode: 'purge', rows: { email_outbox: 10, push_delivery: 0, realtime_event: 2, worker_event: 3 }, scopes: 4, truncated: 0 });
  const aiRetention = { runCycle: jest.fn().mockResolvedValue({ ran: true, mode: 'purge', organisations: 2, conversations: 4, truncated: 0, usageRows: 1 }) };
  const sleep = jest.fn().mockResolvedValue(undefined);
  const deps: DailyRetentionDeps = {
    runtimeDataSource: { tag: 'runtime' } as unknown as DataSource,
    lockDataSource: { tag: 'lock' } as unknown as DataSource,
    tenantContext: { tag: 'tenant' } as never,
    aiRetention,
    sleep,
    runTokenCleanup: runTokenCleanup as unknown as typeof runTokenCleanupCycle,
    runOutboxRetention: runOutboxRetention as unknown as typeof runOutboxRetentionCycle,
    ...over,
  };
  return { deps, runTokenCleanup, runOutboxRetention, aiRetention, sleep };
}

const logger = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });

describe('daily retention job (idle-quiet E)', () => {
  it('runs every step in order, each with the batch size and the pause between batches; logs the count per data type', async () => {
    const { deps, runTokenCleanup, runOutboxRetention, aiRetention, sleep } = depsWith();
    const result = await runDailyRetentionCycle(deps, config());
    expect(result.steps.map((s) => [s.step, s.status, s.mode])).toEqual([
      ['auth-tokens', 'ran', 'purge'],
      ['oauth-transaction-state', 'ran', 'purge'],
      ['outbox', 'ran', 'purge'],
      ['ai-conversations', 'ran', 'purge'],
      ['audit-ship-unshipped', 'skipped', undefined],
      // Phase D-1 N1-N4: no personalData config = every mode off.
      ['notifications', 'skipped', undefined],
      ['sessions', 'skipped', undefined],
      ['login-history', 'skipped', undefined],
    ]);
    // Batches: 1 000 token rows per call; the outbox step keeps OUTBOX_RETENTION_BATCH_SIZE; every step gets the same pause.
    expect(runTokenCleanup).toHaveBeenCalledWith(deps.runtimeDataSource, { batchSize: TOKEN_CLEANUP_BATCH, pauseMs: 200, sleep });
    expect(TOKEN_CLEANUP_BATCH).toBe(1000);
    // No capScale / budget in this config: the outbox and AI caps are the configured ones (scale 1), no time budget.
    expect(runOutboxRetention).toHaveBeenCalledWith(deps.runtimeDataSource, deps.lockDataSource, deps.tenantContext, { ...config().outbox, pauseMs: 200, sleep });
    expect(aiRetention.runCycle).toHaveBeenCalledWith(deps.runtimeDataSource, 'purge', { pauseMs: 200, sleep, batchScale: 1 });

    const log = logger();
    expect(reportDailyRetentionResult(result, log)).toBe(1200 + 5 + 7 + 10 + 0 + 2 + 3 + 4 + 1);
    expect(log.log.mock.calls.map((c) => c[0])).toEqual([
      'daily retention: step auth-tokens deleted: refresh_token=1200 password_reset_token=5 batches=2',
      'daily retention: step oauth-transaction-state deleted: oauth_transaction_state=7 batches=1',
      'daily retention: step outbox deleted: email_outbox=10 push_delivery=0 realtime_event=2 worker_event=3',
      'daily retention: step ai-conversations deleted: ai_conversation=4 ai_usage=1',
      'daily retention: step audit-ship-unshipped skipped (disabled)',
      'daily retention: step notifications skipped (disabled)',
      'daily retention: step sessions skipped (disabled)',
      'daily retention: step login-history skipped (disabled)',
    ]);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('owner gates stay as they were: outbox OFF and AI off skip their steps without any call; token cleanup still runs', async () => {
    const { deps, runTokenCleanup, runOutboxRetention, aiRetention } = depsWith();
    runOutboxRetention.mockResolvedValue({ ran: false, skipped: 'disabled', rows: {}, scopes: 0, truncated: 0 });
    const result = await runDailyRetentionCycle(deps, config({ outbox: { ...config().outbox, enabled: false }, aiMode: 'off' }));
    expect(runTokenCleanup).toHaveBeenCalledTimes(1);
    // The outbox cycle itself returns before any query when disabled (its own guard, outbox-retention.job.ts).
    expect(runOutboxRetention.mock.calls[0][3].enabled).toBe(false);
    expect(aiRetention.runCycle).not.toHaveBeenCalled();
    expect(result.steps.slice(2).map((s) => [s.step, s.status, s.skipped])).toEqual([
      ['outbox', 'skipped', 'disabled'],
      ['ai-conversations', 'skipped', 'disabled'],
      ['audit-ship-unshipped', 'skipped', 'disabled'],
      ['notifications', 'skipped', 'disabled'],
      ['sessions', 'skipped', 'disabled'],
      ['login-history', 'skipped', 'disabled'],
    ]);
    const log = logger();
    reportDailyRetentionResult(result, log);
    expect(log.log).toHaveBeenCalledWith('daily retention: step outbox skipped (disabled)');
    expect(log.log).toHaveBeenCalledWith('daily retention: step ai-conversations skipped (disabled)');
  });

  it('report mode counts only and says so', async () => {
    const { deps, runOutboxRetention, aiRetention } = depsWith();
    runOutboxRetention.mockResolvedValue({ ran: true, mode: 'report', rows: { email_outbox: 9, push_delivery: 0, realtime_event: 0, worker_event: 0 }, scopes: 1, truncated: 0 });
    aiRetention.runCycle.mockResolvedValue({ ran: true, mode: 'report', organisations: 1, conversations: 2, truncated: 0, usageRows: 0 });
    const result = await runDailyRetentionCycle(deps, config({ aiMode: 'report' }));
    expect(aiRetention.runCycle).toHaveBeenCalledWith(deps.runtimeDataSource, 'report', expect.anything());
    const log = logger();
    reportDailyRetentionResult(result, log);
    expect(log.log).toHaveBeenCalledWith('daily retention: step outbox would delete (report mode, nothing deleted): email_outbox=9 push_delivery=0 realtime_event=0 worker_event=0');
    expect(log.log).toHaveBeenCalledWith('daily retention: step ai-conversations would delete (report mode, nothing deleted): ai_conversation=2 ai_usage=0');
  });

  it('isolation: a failing step never stops the next ones; the run then fails with a fixed message (no error text, no row data)', async () => {
    const { deps, runTokenCleanup, runOutboxRetention, aiRetention } = depsWith();
    runTokenCleanup.mockRejectedValue(Object.assign(new Error('connection to user@secret-host refused'), { code: '08006' }));
    runOutboxRetention.mockRejectedValue(new TypeError('boom with person@example.test'));
    const result = await runDailyRetentionCycle(deps, config());
    expect(aiRetention.runCycle).toHaveBeenCalledTimes(1);
    expect(result.steps.map((s) => [s.step, s.status, s.error])).toEqual([
      ['auth-tokens', 'failed', 'SQLSTATE 08006'],
      ['oauth-transaction-state', 'failed', 'SQLSTATE 08006'],
      ['outbox', 'failed', 'TypeError'],
      ['ai-conversations', 'ran', undefined],
      ['audit-ship-unshipped', 'skipped', undefined],
      ['notifications', 'skipped', undefined],
      ['sessions', 'skipped', undefined],
      ['login-history', 'skipped', undefined],
    ]);
    const log = logger();
    expect(() => reportDailyRetentionResult(result, log)).toThrow('daily retention: 3 step(s) failed: auth-tokens, oauth-transaction-state, outbox (details in the worker log)');
    const printed = JSON.stringify([log.log.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
    expect(printed).not.toMatch(/secret-host|example\.test|boom/);
    expect(log.log).toHaveBeenCalledWith('daily retention: step ai-conversations deleted: ai_conversation=4 ai_usage=1');
  });

  it('#432 O5 (a): the audit-ship purge step runs only when the sink is none (auditShipPurge), capped per run, isolated', async () => {
    const runAuditShipPurge = jest.fn().mockResolvedValue({ purged: 1500, batches: 2, capped: false });
    const { deps, sleep } = depsWith({ runAuditShipPurge: runAuditShipPurge as unknown as typeof runAuditShipUnshippedPurge });
    const off = await runDailyRetentionCycle(deps, config());
    expect(runAuditShipPurge).not.toHaveBeenCalled();
    expect(off.steps[4]).toEqual({ step: 'audit-ship-unshipped', status: 'skipped', skipped: 'disabled', rows: {} });

    const on = await runDailyRetentionCycle(deps, config({ auditShipPurge: true, capScale: 24 }));
    expect(runAuditShipPurge).toHaveBeenCalledWith(deps.runtimeDataSource, { pauseMs: 200, sleep, maxBatches: AUDIT_SHIP_PURGE_MAX_BATCHES * 24 });
    expect(on.steps[4]).toEqual({ step: 'audit-ship-unshipped', status: 'ran', mode: 'purge', rows: { audit_ship_pending: 1500 }, batches: 2, capped: false });
    const log = logger();
    reportDailyRetentionResult(on, log);
    expect(log.log).toHaveBeenCalledWith('daily retention: step audit-ship-unshipped deleted: audit_ship_pending=1500 batches=2');

    runAuditShipPurge.mockRejectedValue(Object.assign(new Error('x@secret'), { code: '42501' }));
    const failed = await runDailyRetentionCycle(deps, config({ auditShipPurge: true }));
    expect(failed.steps.slice(0, 4).every((s) => s.status === 'ran')).toBe(true);
    expect(failed.steps[4]).toEqual({ step: 'audit-ship-unshipped', status: 'failed', rows: {}, error: 'SQLSTATE 42501' });
  });

  // §85.9a item 4 (owner, 20 Dec): step 5 is skipped whenever CREWFLOW_AUDIT_SINK is not none. Each case also checks the
  // Worker's decision against the server's own sink parser: runs only where the parser accepts the env AND says `none`.
  const parserSaysNone = (env: Record<string, string>) => {
    try {
      return securityAuditSinkConfig(env).mode === 'none';
    } catch {
      return false;
    }
  };
  it.each([
    ['stdout', { CREWFLOW_AUDIT_SINK: 'stdout' }],
    ['file', { CREWFLOW_AUDIT_SINK: 'file', CREWFLOW_AUDIT_SINK_FILE: '/var/log/crewflow-audit.jsonl' }],
    ['file without its path (does not validate)', { CREWFLOW_AUDIT_SINK: 'file' }],
    ['an unknown value (does not validate)', { CREWFLOW_AUDIT_SINK: 'syslog' }],
    ['a differently cased none (does not validate)', { CREWFLOW_AUDIT_SINK: 'NONE' }],
    ['none with surrounding spaces (does not validate)', { CREWFLOW_AUDIT_SINK: ' none' }],
    ['stdout in production', { CREWFLOW_AUDIT_SINK: 'stdout', NODE_ENV: 'production', CREWFLOW_AUDIT_SINK_FAILURE: 'refuse' }],
    ['none in production (does not validate)', { CREWFLOW_AUDIT_SINK: 'none', NODE_ENV: 'production' }],
    ['unset in production (RAB_RUNTIME_ENV; the A12 stdout default)', { RAB_RUNTIME_ENV: 'production' }],
    ['unset in production (NODE_ENV; the A12 stdout default)', { NODE_ENV: 'production' }],
    ['none with a stray sink file (does not validate)', { CREWFLOW_AUDIT_SINK: 'none', CREWFLOW_AUDIT_SINK_FILE: '/tmp/x' }],
    ['none with an invalid failure policy (does not validate)', { CREWFLOW_AUDIT_SINK: 'none', CREWFLOW_AUDIT_SINK_FAILURE: 'ignore' }],
  ] as Array<[string, Record<string, string>]>)('#432 item 4: step 5 is skipped and the purge never called when the sink is %s', async (_label, env) => {
    const runAuditShipPurge = jest.fn().mockResolvedValue({ purged: 1, batches: 1, capped: false });
    const { deps } = depsWith({ runAuditShipPurge: runAuditShipPurge as unknown as typeof runAuditShipUnshippedPurge });
    expect(parserSaysNone(env)).toBe(false);
    const enabled = auditShipPurgeEnabled(env);
    expect(enabled).toBe(false);
    const result = await runDailyRetentionCycle(deps, config({ auditShipPurge: enabled }));
    expect(runAuditShipPurge).not.toHaveBeenCalled();
    expect(result.steps[4]).toEqual({ step: 'audit-ship-unshipped', status: 'skipped', skipped: 'disabled', rows: {} });
  });

  it.each([
    ['none', { CREWFLOW_AUDIT_SINK: 'none' }],
    ['unset (the sink rule: unset = none)', {}],
    ['empty (the sink rule: empty = none)', { CREWFLOW_AUDIT_SINK: '' }],
    ['none with failure policy log', { CREWFLOW_AUDIT_SINK: 'none', CREWFLOW_AUDIT_SINK_FAILURE: 'log' }],
  ] as Array<[string, Record<string, string>]>)('#432 item 4: step 5 runs, and calls the purge once, only when the sink is %s', async (_label, env) => {
    const runAuditShipPurge = jest.fn().mockResolvedValue({ purged: 3, batches: 1, capped: false });
    const { deps } = depsWith({ runAuditShipPurge: runAuditShipPurge as unknown as typeof runAuditShipUnshippedPurge });
    expect(parserSaysNone(env)).toBe(true);
    const enabled = auditShipPurgeEnabled(env);
    expect(enabled).toBe(true);
    const result = await runDailyRetentionCycle(deps, config({ auditShipPurge: enabled }));
    expect(runAuditShipPurge).toHaveBeenCalledTimes(1);
    expect(result.steps[4]).toMatchObject({ step: 'audit-ship-unshipped', status: 'ran', rows: { audit_ship_pending: 3 } });
  });

  it('#432 runAuditShipUnshippedPurge: bounded batches through the definer only; stops when a batch comes back short, or at its cap', async () => {
    const calls: Array<[string, unknown[]]> = [];
    const counts = [AUDIT_SHIP_PURGE_BATCH, AUDIT_SHIP_PURGE_BATCH, 7];
    const ds = { query: jest.fn(async (sql: string, params: unknown[]) => (calls.push([sql, params]), [{ n: String(counts.shift() ?? 0) }])) } as unknown as DataSource;
    const sleep = jest.fn().mockResolvedValue(undefined);
    expect(await runAuditShipUnshippedPurge(ds, { pauseMs: 200, sleep, maxBatches: 10 })).toEqual({ purged: 2 * AUDIT_SHIP_PURGE_BATCH + 7, batches: 3, capped: false });
    expect(calls).toEqual(Array.from({ length: 3 }, () => ['SELECT core.audit_ship_pending_purge_unshipped($1) AS n', [AUDIT_SHIP_PURGE_BATCH]]));
    expect(sleep).toHaveBeenCalledTimes(2);
    const full = { query: jest.fn(async () => [{ n: AUDIT_SHIP_PURGE_BATCH }]) } as unknown as DataSource;
    expect(await runAuditShipUnshippedPurge(full, { pauseMs: 0, sleep, maxBatches: 2 })).toEqual({ purged: 2 * AUDIT_SHIP_PURGE_BATCH, batches: 2, capped: true });
  });

  it('a token step failure inside the token cycle (Q2 isolation) is reported per step with its SQLSTATE only', async () => {
    const { deps, runTokenCleanup } = depsWith();
    runTokenCleanup.mockResolvedValue(
      tokenResult({
        refreshTokensDeleted: 0,
        steps: [
          { step: 'auth-tokens', batches: 1, rowsDeleted: 0, drained: false, stoppedBy: null, failed: true, sqlState: '23503' },
          { step: 'oauth-transaction-state', batches: 1, rowsDeleted: 7, drained: true, stoppedBy: null, failed: false, sqlState: null },
        ],
      }),
    );
    const result = await runDailyRetentionCycle(deps, config());
    expect(result.steps[0]).toMatchObject({ step: 'auth-tokens', status: 'failed', error: 'SQLSTATE 23503' });
    expect(result.steps[1]).toMatchObject({ step: 'oauth-transaction-state', status: 'ran' });
    expect(() => reportDailyRetentionResult(result, logger())).toThrow(/1 step\(s\) failed: auth-tokens/);
  });

  it('a step stopped at its cap warns that the rest goes on the next run', async () => {
    const { deps, runOutboxRetention } = depsWith();
    runOutboxRetention.mockResolvedValue({ ran: true, mode: 'purge', rows: { email_outbox: 20000, push_delivery: 0, realtime_event: 0, worker_event: 0 }, scopes: 1, truncated: 1 });
    const log = logger();
    reportDailyRetentionResult(await runDailyRetentionCycle(deps, config()), log);
    expect(log.warn).toHaveBeenCalledWith('daily retention: step outbox stopped at its cap; the rest is handled on the next run');
  });

  it('the AI step is skipped as unavailable when no AI service is wired, and as locked when another replica holds its lock', async () => {
    const { deps } = depsWith({ aiRetention: undefined });
    const r1 = await runDailyRetentionCycle(deps, config());
    expect(r1.steps[3]).toMatchObject({ step: 'ai-conversations', status: 'skipped', skipped: 'unavailable' });
    const { withAdvisoryLock } = jest.requireMock('../../core/locking/advisory-lock') as { withAdvisoryLock: jest.Mock };
    withAdvisoryLock.mockResolvedValueOnce({ acquired: false });
    const { deps: d2, aiRetention } = depsWith();
    const r2 = await runDailyRetentionCycle(d2, config());
    expect(aiRetention.runCycle).not.toHaveBeenCalled();
    expect(r2.steps[3]).toMatchObject({ step: 'ai-conversations', status: 'skipped', skipped: 'locked' });
  });

  it('resolveDailyRetentionConfig: reads the existing gates and windows; anything unexpected keeps a step off (fail closed)', () => {
    const env: Record<string, unknown> = {
      RETENTION_BATCH_PAUSE_MS: 250,
      OUTBOX_RETENTION_ENABLED: true,
      OUTBOX_RETENTION_MODE: 'purge',
      OUTBOX_RETENTION_EMAIL_DAYS: 90,
      OUTBOX_RETENTION_PUSH_DAYS: 30,
      OUTBOX_RETENTION_REALTIME_DAYS: 7,
      OUTBOX_RETENTION_WORKER_EVENT_DAYS: 30,
      OUTBOX_RETENTION_BATCH_SIZE: 1000,
      OUTBOX_RETENTION_MAX_BATCHES_PER_SCOPE: 20,
      AI_RETENTION_MODE: 'report',
      WORKER_DAILY_RETENTION_INTERVAL_SECONDS: 86_400,
    };
    expect(resolveDailyRetentionConfig({ get: (k) => env[k] })).toEqual({
      batchPauseMs: 250,
      capScale: 24,
      stepBudgetMs: DAILY_RETENTION_STEP_BUDGET_MS,
      outbox: { enabled: true, mode: 'purge', days: { email_outbox: 90, push_delivery: 30, realtime_event: 7, worker_event: 30 }, batchSize: 1000, maxBatchesPerScope: 20 },
      aiMode: 'report',
    });
    for (const bad of ['true', 1, undefined, null]) {
      expect(resolveDailyRetentionConfig({ get: (k) => (k === 'OUTBOX_RETENTION_ENABLED' ? bad : env[k]) }).outbox.enabled).toBe(false);
    }
    for (const bad of ['PURGE', 'purge ', undefined, true]) {
      expect(resolveDailyRetentionConfig({ get: (k) => (k === 'AI_RETENTION_MODE' ? bad : env[k]) }).aiMode).toBe('off');
      expect(resolveDailyRetentionConfig({ get: (k) => (k === 'OUTBOX_RETENTION_MODE' ? bad : env[k]) }).outbox.mode).toBe('report');
    }
  });

  it('errorLabelOf: SQLSTATE or class name only, never a message', () => {
    expect(errorLabelOf(Object.assign(new Error('x'), { code: '55P03' }))).toBe('SQLSTATE 55P03');
    expect(errorLabelOf({ driverError: { code: '42501' } })).toBe('SQLSTATE 42501');
    expect(errorLabelOf(new RangeError('secret'))).toBe('RangeError');
    expect(errorLabelOf({ name: 'not a name; DROP' })).toBe('Error');
    expect(errorLabelOf(undefined)).toBe('Error');
  });
});

describe('batch pause inside the existing cycles (idle-quiet E)', () => {
  it('token cleanup pauses between two batches of a step, never before a step\'s first call', async () => {
    const sleep = jest.fn().mockResolvedValue(undefined);
    let auth = 0;
    const ds = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('worker_cleanup_auth_tokens')) return [{ refresh_tokens_deleted: auth++ < 2 ? 1000 : 3, password_reset_tokens_deleted: 0 }];
        return [{ rows_deleted: 0 }];
      }),
    } as unknown as DataSource;
    const r = await runTokenCleanupCycle(ds, { batchSize: 1000, pauseMs: 150, sleep });
    expect(r.refreshTokensDeleted).toBe(2003);
    // auth-tokens: 3 calls → 2 pauses; oauth: 1 call → 0 pauses.
    expect(sleep.mock.calls).toEqual([[150], [150]]);
    expect((ds.query as jest.Mock).mock.calls.map((c) => c[1])).toEqual([[1000], [1000], [1000], [1000]]);
  });

  it('token cleanup with no pause configured never sleeps (unchanged behaviour)', async () => {
    const sleep = jest.fn();
    const ds = { query: jest.fn(async () => [{ refresh_tokens_deleted: 0, password_reset_tokens_deleted: 0, rows_deleted: 0 }]) } as unknown as DataSource;
    await runTokenCleanupCycle(ds, { sleep });
    expect(sleep).not.toHaveBeenCalled();
  });

  // ----------------------------------------------------------------------------------------- review: capacity

  it('capacity: at the daily interval the outbox and AI caps are 24 × the former hourly cap, with a per-step time budget', async () => {
    expect(capScaleFor(86_400)).toBe(24);
    expect(capScaleFor(3_600)).toBe(1);
    expect(capScaleFor(5_400)).toBe(2);
    expect(capScaleFor(Number.NaN)).toBe(24);
    const { deps, runOutboxRetention, aiRetention, sleep } = depsWith();
    await runDailyRetentionCycle(deps, config({ capScale: 24, stepBudgetMs: 900_000 }));
    expect(runOutboxRetention.mock.calls[0][3]).toMatchObject({ maxBatchesPerScope: 20 * 24, budgetMs: 900_000, batchSize: 1000 });
    expect(aiRetention.runCycle).toHaveBeenCalledWith(deps.runtimeDataSource, 'purge', { pauseMs: 200, sleep, batchScale: 24, budgetMs: 900_000 });
    // Out-of-range scales are clamped to 1..24.
    const again = depsWith();
    await runDailyRetentionCycle(again.deps, config({ capScale: 500 }));
    expect(again.runOutboxRetention.mock.calls[0][3].maxBatchesPerScope).toBe(20 * 24);
  });

  it('capped on N consecutive runs: the streak counts per step, resets when a run drains, is kept on skip/fail, and warns from N on', () => {
    const capped = { steps: [
      { step: 'auth-tokens' as const, status: 'ran' as const, rows: {}, capped: false },
      { step: 'outbox' as const, status: 'ran' as const, rows: {}, capped: true },
      { step: 'ai-conversations' as const, status: 'skipped' as const, skipped: 'disabled' as const, rows: {} },
    ] };
    let streaks = parseCappedStreaks(null);
    const log = logger();
    for (let run = 1; run < DAILY_RETENTION_CAPPED_WARN_RUNS; run++) {
      streaks = parseCappedStreaks(formatCappedStreaks(nextCappedStreaks(streaks, capped))); // round-trips through the stat
      expect(warnPersistentlyCapped(streaks, log)).toEqual([]);
    }
    streaks = nextCappedStreaks(streaks, capped);
    expect(formatCappedStreaks(streaks)).toBe(`outbox=${DAILY_RETENTION_CAPPED_WARN_RUNS}`);
    expect(warnPersistentlyCapped(streaks, log)).toEqual(['outbox']);
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/^daily retention: step outbox stopped at its cap on 3 consecutive runs/));
    // A failed or skipped outbox run keeps the streak; a run that drains resets it.
    expect(nextCappedStreaks(streaks, { steps: [{ step: 'outbox', status: 'failed', rows: {}, error: 'Error' }] }).outbox).toBe(3);
    expect(nextCappedStreaks(streaks, { steps: [{ step: 'outbox', status: 'ran', rows: {}, capped: false }] }).outbox).toBeUndefined();
    // A malformed or foreign stat is ignored.
    expect(parseCappedStreaks('outbox=x,nope=4,ai-conversations=2, auth-tokens=1')).toEqual({ 'ai-conversations': 2, 'auth-tokens': 1 });
  });

  it('retired interval settings: one boot warning naming the ones that are set, never their values', () => {
    expect(retiredRetentionEnvVarsSet({})).toEqual([]);
    const log = logger();
    expect(warnRetiredRetentionEnvVars({ AI_RETENTION_INTERVAL_MINUTES: '60', OUTBOX_RETENTION_INTERVAL_MINUTES: '' }, log)).toEqual(['AI_RETENTION_INTERVAL_MINUTES']);
    const env = { WORKER_TOKEN_CLEANUP_INTERVAL_SECONDS: '7777', AI_RETENTION_INTERVAL_MINUTES: '4242', OUTBOX_RETENTION_INTERVAL_MINUTES: '5151' };
    expect(warnRetiredRetentionEnvVars(env, log)).toEqual(['WORKER_TOKEN_CLEANUP_INTERVAL_SECONDS', 'OUTBOX_RETENTION_INTERVAL_MINUTES', 'AI_RETENTION_INTERVAL_MINUTES']);
    expect(log.warn).toHaveBeenCalledTimes(2);
    const lines = log.warn.mock.calls.map((c) => String(c[0])).join(' | ');
    expect(lines).toMatch(/WORKER_TOKEN_CLEANUP_INTERVAL_SECONDS, OUTBOX_RETENTION_INTERVAL_MINUTES, AI_RETENTION_INTERVAL_MINUTES are set but no longer read/);
    for (const value of ['60', '7777', '4242', '5151']) expect(lines).not.toContain(value);
    expect(warnRetiredRetentionEnvVars({ UNRELATED: '1' }, logger())).toEqual([]);
  });
});
