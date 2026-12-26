import { runOutboxRetentionCycle } from './outbox-retention.job';

/**
 * Idle-quiet E review — the outbox step's time budget (unit): once spent, no further batch or scope starts and the cycle
 * reports `truncated`, so one daily run is bounded however large the backlog. Real deletes: outbox-retention-replay and
 * daily-retention integration specs.
 */
jest.mock('../../core/locking/advisory-lock', () => ({
  withAdvisoryLock: jest.fn(async (_ds: unknown, _name: string, work: () => Promise<unknown>) => ({ acquired: true, value: await work() })),
}));
jest.mock('@rab/server/engine/worker-shared/maintenance-catalogue', () => ({
  storageScopes: async function* () {
    yield { organisationId: 'org-1', workspaceId: null };
    yield { organisationId: 'org-2', workspaceId: null };
  },
}));
const mockCalls: string[] = [];
jest.mock('../../core/database/scoped-job', () => ({
  runScopedForOrg: jest.fn(async (_tc: unknown, org: string, _ws: unknown, work: (m: unknown) => Promise<unknown>) =>
    work({
      query: async (sql: string, params: unknown[]) => {
        mockCalls.push(`${org}:${/core\.(\w+)\(/.exec(sql)?.[1]}`);
        return [{ n: params[1] }]; // always a full batch: an endless backlog
      },
    }),
  ),
}));

const config = { enabled: true, mode: 'purge' as const, days: { email_outbox: 30, push_delivery: 30, realtime_event: 7, worker_event: 30 }, batchSize: 10, maxBatchesPerScope: 1000 };

describe('outbox retention time budget', () => {
  beforeEach(() => (mockCalls.length = 0));

  it('stops starting batches once the budget is spent; reports truncated; later scopes wait for the next run', async () => {
    let t = 0;
    const now = () => t;
    const sleep = jest.fn(async () => {
      t += 100; // each pause advances the clock
    });
    const result = await runOutboxRetentionCycle({} as never, {} as never, {} as never, { ...config, pauseMs: 100, sleep, budgetMs: 350, now });
    expect(result.ran).toBe(true);
    expect(result.truncated).toBe(1);
    // 4 batches fit (t = 0, 100, 200, 300); after the next pause t = 400 ≥ 350: no 5th batch; org-2 never starts.
    expect(mockCalls).toEqual(['org-1:purge_terminal_email_outbox', 'org-1:purge_terminal_email_outbox', 'org-1:purge_terminal_email_outbox', 'org-1:purge_terminal_email_outbox']);
    expect(result.scopes).toBe(1);
  });

  it('without a budget the per-scope cap still bounds each (table, scope)', async () => {
    const result = await runOutboxRetentionCycle({} as never, {} as never, {} as never, { ...config, maxBatchesPerScope: 2 });
    expect(mockCalls.filter((c) => c.startsWith('org-1:purge_terminal_email_outbox'))).toHaveLength(2);
    expect(result.scopes).toBe(2);
    expect(result.truncated).toBe(8); // every table stops at its cap in both organisation scopes
  });
});
