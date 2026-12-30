import { DAILY_RETENTION_TARGETS } from './daily-retention.job';
import { runOutboxRetentionCycle } from './outbox-retention.job';

/**
 * BUG-014 (SQL-REVIEW §97 C.1): report mode counts exactly what core.purge_terminal_worker_event would delete, and that
 * function never deletes a `no_show` row (the live provisional no-show flag). So the worker_event report count excludes
 * them, and the other three tables' counts are unchanged. Real counts and deletes: worker-event-no-show-retention and
 * outbox-retention-replay integration specs.
 */
jest.mock('../../core/locking/advisory-lock', () => ({
  withAdvisoryLock: jest.fn(async (_ds: unknown, _name: string, work: () => Promise<unknown>) => ({ acquired: true, value: await work() })),
}));
jest.mock('@rab/server/engine/worker-shared/maintenance-catalogue', () => ({
  storageScopes: async function* () {
    yield { organisationId: 'org-1', workspaceId: null };
    yield { organisationId: 'org-1', workspaceId: 'ws-1' };
  },
}));
const mockSql: string[] = [];
jest.mock('../../core/database/scoped-job', () => ({
  runScopedForOrg: jest.fn(async (_tc: unknown, _org: string, _ws: unknown, work: (m: unknown) => Promise<unknown>) =>
    work({
      query: async (sql: string) => {
        mockSql.push(sql.replace(/\s+/g, ' ').trim());
        return [{ n: 0 }];
      },
    }),
  ),
}));

const config = { enabled: true, mode: 'report' as const, days: { email_outbox: 30, push_delivery: 30, realtime_event: 7, worker_event: 30 }, batchSize: 10, maxBatchesPerScope: 1 };

describe('outbox retention report mode and no-show flags (BUG-014)', () => {
  beforeEach(() => (mockSql.length = 0));

  it('the worker_event count skips no_show rows, in every scope; the other tables do not mention no_show', async () => {
    const result = await runOutboxRetentionCycle({} as never, {} as never, {} as never, config);
    expect(result.ran).toBe(true);
    const counts = mockSql.filter((s) => s.startsWith('SELECT count(*)'));
    const workerEvent = counts.filter((s) => s.includes('FROM core.worker_event'));
    expect(workerEvent).toHaveLength(2); // organisation scope + one workspace scope
    for (const s of workerEvent) {
      expect(s).toBe(
        "SELECT count(*)::int AS n FROM core.worker_event WHERE status IN ('completed', 'failed', 'cancelled') AND event_type <> 'no_show' AND coalesce(processed_at, last_error_at, updated_at) < now() - make_interval(days => $1) AND workspace_id IS NOT DISTINCT FROM core.current_workspace()",
      );
    }
    for (const s of counts.filter((x) => !x.includes('FROM core.worker_event'))) expect(s).not.toContain('no_show');
    // Report mode never calls a purge function.
    expect(mockSql.some((s) => /core\.purge_terminal_/.test(s))).toBe(false);
  });

  it('the daily retention job reaches core.worker_event only through core.purge_terminal_worker_event, which skips no_show (no other purge path)', () => {
    expect(DAILY_RETENTION_TARGETS.filter((t) => t.tables.includes('core.worker_event')).map((t) => t.fn)).toEqual(['core.purge_terminal_worker_event(interval,integer)']);
  });
});
