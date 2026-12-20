import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';

import type { AiTurnJobData } from '@rab/server/engine/worker-shared/ai-queue.constants';
import { WorkerDependencies } from '../../core/scheduler/worker-dependencies';
import { AI_RETENTION_LOCK } from '../rab-maintenance/daily-retention.job';
import { AiMaintenanceProcessor, AiTurnConsumer, aiJobKind } from './ai.processors';

// Idle-quiet E: AI retention is a step of the daily retention job; the token step is stubbed here (covered elsewhere).
jest.mock('../rab-maintenance/token-cleanup.job', () => ({
  TOKEN_CLEANUP_BATCH: 1000,
  runTokenCleanupCycle: jest.fn(async () => ({ refreshTokensDeleted: 0, passwordResetTokensDeleted: 0, oauthTransactionsDeleted: 0, batches: 0, capHit: false, steps: [] })),
}));
jest.mock('../../core/locking/advisory-lock', () => ({
  withAdvisoryLock: jest.fn(async (_ds: unknown, name: string, work: () => Promise<unknown>) => (name === 'locked-elsewhere' ? { acquired: false } : { acquired: true, value: await work() })),
}));

const ids = { turnId: 't', conversationId: 'c', organisationId: 'o', workspaceId: 'w', userId: 'u' };
const job = (name: string, data: unknown) => ({ name, data }) as Job<unknown>;

describe('rab-ai processors (unit)', () => {
  const consumer = () => {
    const run = jest.fn().mockResolvedValue('completed');
    const title = jest.fn().mockResolvedValue('written');
    return { c: new AiTurnConsumer({ run } as never, { run: title } as never), run, title };
  };

  it('ai-turn: hands ONLY the job data (ids) to the shared step loop and returns its outcome (v1 and v2)', async () => {
    const { c, run, title } = consumer();
    const v1: AiTurnJobData = { v: 1, ...ids };
    await expect(c.turn(job('ai-turn', v1))).resolves.toBe('completed');
    expect(run).toHaveBeenCalledWith(v1);
    const v2 = { v: 2, kind: 'turn', ...ids };
    await expect(c.turn(job('ai-turn', v2))).resolves.toBe('completed');
    expect(run).toHaveBeenLastCalledWith(v2);
    expect(title).not.toHaveBeenCalled();
  });

  it('ai-title → the title service; `deferred` from the runner is passed through as a normal result', async () => {
    const { c, run, title } = consumer();
    const data = { v: 2, kind: 'title', ...ids };
    await expect(c.turn(job('ai-title', data))).resolves.toBe('written');
    expect(title).toHaveBeenCalledWith(data);
    run.mockResolvedValueOnce('deferred');
    await expect(c.turn(job('ai-turn', { v: 2, kind: 'turn', ...ids }))).resolves.toBe('deferred');
  });

  it('a kind that does not belong to the job name is skipped (fail closed), nothing called', async () => {
    const { c, run, title } = consumer();
    await expect(c.turn(job('ai-turn', { v: 2, kind: 'title', ...ids }))).resolves.toBe('skipped');
    await expect(c.turn(job('ai-title', { v: 2, kind: 'turn', ...ids }))).resolves.toBe('skipped');
    await expect(c.turn(job('ai-title', { v: 1, ...ids }))).resolves.toBe('skipped');
    await expect(c.turn(job('ai-turn', { v: 2 }))).resolves.toBe('skipped');
    await expect(c.turn(job('something-else', { v: 2, kind: 'turn', ...ids }))).resolves.toBe('skipped');
    expect(run).not.toHaveBeenCalled();
    expect(title).not.toHaveBeenCalled();
  });

  it('Part C1: a not-yet-routable workspace (forged ids, or a workspace mid-creation) is skipped; an integrity refusal still fails', async () => {
    const routing = (code: string) => Object.assign(new Error('Workspace routing refused.'), { name: 'WorkspaceRoutingError', code });
    const { c, run, title } = consumer();
    run.mockRejectedValueOnce(routing('registry-missing'));
    await expect(c.turn(job('ai-turn', { v: 2, kind: 'turn', ...ids }))).resolves.toBe('skipped');
    title.mockRejectedValueOnce(routing('not-ready'));
    await expect(c.turn(job('ai-title', { v: 2, kind: 'title', ...ids }))).resolves.toBe('skipped');
    for (const code of ['name-mismatch', 'unsupported-version', 'missing-context']) {
      run.mockRejectedValueOnce(routing(code));
      await expect(c.turn(job('ai-turn', { v: 2, kind: 'turn', ...ids }))).rejects.toMatchObject({ code });
    }
    run.mockRejectedValueOnce(new Error('database down'));
    await expect(c.turn(job('ai-turn', { v: 2, kind: 'turn', ...ids }))).rejects.toThrow('database down');
  });

  it('5b: a resume job on ai-turn runs the step loop; on any other job name it is skipped', async () => {
    const { c, run } = consumer();
    await c.turn(job('ai-turn', { v: 2, kind: 'resume', ...ids, pausedTurnId: 'p', cause: 'proposal_decided', refId: 'r' }));
    expect(run).toHaveBeenCalledTimes(1);
    await expect(c.turn(job('ai-title', { v: 2, kind: 'resume', ...ids, pausedTurnId: 'p', cause: 'proposal_decided', refId: 'r' }))).resolves.toBe('skipped');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('agent-run (EX-3 not approved) is refused: nothing read, nothing run', async () => {
    const { c, run, title } = consumer();
    await expect(c.turn(job('ai-agent-run', { v: 2, kind: 'agent-run', ...ids, agentId: 'a', triggerId: null }))).resolves.toBe('refused');
    await expect(c.turn(job('ai-agent-run', { v: 2, kind: 'turn', ...ids }))).resolves.toBe('refused');
    expect(run).not.toHaveBeenCalled();
    expect(title).not.toHaveBeenCalled();
  });

  it('aiJobKind: v1 = turn; v2 kinds; anything else null', () => {
    expect(aiJobKind({ v: 1 })).toBe('turn');
    expect(aiJobKind({ v: 2, kind: 'title' })).toBe('title');
    expect(aiJobKind({ v: 2, kind: 'x' })).toBeNull();
    expect(aiJobKind(null)).toBeNull();
    expect(aiJobKind('ai-turn')).toBeNull();
  });

  const depsWith = (mode: string, runtimeDataSource: object = {}) => {
    const deps = new WorkerDependencies();
    const env: Record<string, unknown> = { AI_RETENTION_MODE: mode, OUTBOX_RETENTION_ENABLED: false, RETENTION_BATCH_PAUSE_MS: 0 };
    deps.provide({ runtimeDataSource, directDataSource: {}, tenantContext: {}, environmentService: { get: (k: string) => env[k] }, logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } } as never);
    return deps;
  };
  const ctx = () => ({ setStat: jest.fn() }) as never;

  // #432 step 5 (audit-ship-unshipped) reads CREWFLOW_AUDIT_SINK from the process environment; unset means `none`, which
  // runs the purge. The daily retention cases below are about the other steps, so they run with a sink configured (step 5
  // skipped); the last case covers step 5 through the processor itself. Restored after each test.
  let savedSink: string | undefined;
  beforeEach(() => {
    savedSink = process.env.CREWFLOW_AUDIT_SINK;
    process.env.CREWFLOW_AUDIT_SINK = 'stdout';
  });
  afterEach(() => {
    if (savedSink === undefined) delete process.env.CREWFLOW_AUDIT_SINK;
    else process.env.CREWFLOW_AUDIT_SINK = savedSink;
  });

  it('#432 daily retention step 5 through the processor: sink none purges through the runtime connection (the definer only); any other sink never calls it', async () => {
    const query = jest.fn().mockResolvedValue([{ n: 0 }]);
    const runCycle = jest.fn();
    await new AiMaintenanceProcessor(depsWith('off', { query }), { runCycle } as never).dailyRetention(ctx());
    expect(query).not.toHaveBeenCalled(); // CREWFLOW_AUDIT_SINK=stdout (beforeEach)
    delete process.env.CREWFLOW_AUDIT_SINK; // unset = none
    await new AiMaintenanceProcessor(depsWith('off', { query }), { runCycle } as never).dailyRetention(ctx());
    expect(query.mock.calls).toEqual([['SELECT core.audit_ship_pending_purge_unshipped($1) AS n', [1000]]]);
    query.mockClear();
    process.env.CREWFLOW_AUDIT_SINK = 'file';
    await new AiMaintenanceProcessor(depsWith('off', { query }), { runCycle } as never).dailyRetention(ctx());
    expect(query).not.toHaveBeenCalled();
  });

  it('daily retention, AI step OFF (default): no AI lock, no AI database call', async () => {
    const runCycle = jest.fn();
    const p = new AiMaintenanceProcessor(depsWith('off'), { runCycle } as never);
    await p.dailyRetention(ctx());
    expect(runCycle).not.toHaveBeenCalled();
    const { withAdvisoryLock } = jest.requireMock('../../core/locking/advisory-lock') as { withAdvisoryLock: jest.Mock };
    expect(withAdvisoryLock.mock.calls.filter((c) => c[1] === AI_RETENTION_LOCK)).toHaveLength(0);
  });

  it('daily retention, AI step report/purge: runs under the cross-replica advisory lock with the configured mode and the batch pause', async () => {
    const runCycle = jest.fn().mockResolvedValue({ ran: true, mode: 'report', organisations: 2, conversations: 3, truncated: 0, usageRows: 0 });
    const p = new AiMaintenanceProcessor(depsWith('report'), { runCycle } as never);
    await p.dailyRetention(ctx());
    // Review: no interval in this env ⇒ the daily default scale (24 × the former hourly cap) and the per-step budget.
    expect(runCycle).toHaveBeenCalledWith({}, 'report', { pauseMs: 0, sleep: undefined, batchScale: 24, budgetMs: 15 * 60_000 });
    const { withAdvisoryLock } = jest.requireMock('../../core/locking/advisory-lock') as { withAdvisoryLock: jest.Mock };
    expect(withAdvisoryLock.mock.calls.some((c) => c[1] === AI_RETENTION_LOCK)).toBe(true);
  });

  it('daily retention: a step capped on 3 consecutive runs (streak read from the stats hash) is warned about and the streak is stored', async () => {
    const runCycle = jest.fn().mockResolvedValue({ ran: true, mode: 'purge', organisations: 1, conversations: 9000, truncated: 1, usageRows: 0 });
    const deps = depsWith('purge');
    const hget = jest.fn().mockResolvedValue('ai-conversations=2');
    const moduleRef = { get: jest.fn(() => ({ client: { hget } })) };
    const c = { setStat: jest.fn() };
    await new AiMaintenanceProcessor(deps, { runCycle } as never, undefined, moduleRef as never).dailyRetention(c as never);
    expect(hget).toHaveBeenCalledWith('rab:worker:stats', 'dailyRetentionCappedStreaks');
    expect(c.setStat).toHaveBeenCalledWith('dailyRetentionCappedStreaks', 'ai-conversations=3');
    const warn = (deps.get().logger.warn as jest.Mock).mock.calls.map((x) => String(x[0]));
    expect(warn).toEqual(expect.arrayContaining([expect.stringMatching(/^daily retention: step ai-conversations stopped at its cap on 3 consecutive runs/)]));
  });

  it('boot: a retired retention interval setting is named in one warning (never its value)', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const saved = process.env.AI_RETENTION_INTERVAL_MINUTES;
    process.env.AI_RETENTION_INTERVAL_MINUTES = '4242';
    try {
      new AiMaintenanceProcessor(depsWith('off'), { runCycle: jest.fn() } as never).onModuleInit();
      const lines = warn.mock.calls.map((x) => String(x[0]));
      expect(lines.some((l) => l.includes('AI_RETENTION_INTERVAL_MINUTES') && !l.includes('4242'))).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.AI_RETENTION_INTERVAL_MINUTES;
      else process.env.AI_RETENTION_INTERVAL_MINUTES = saved;
      warn.mockRestore();
    }
  });
});
