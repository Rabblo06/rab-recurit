import { WorkspaceRoutingError } from '@rab/server/engine/core-modules/tenant/schema-resolver.service';
import { bindBusinessSchema } from '@rab/server/engine/core-modules/tenant/business-tables';
import { SHIFT_STATEMENT_MAX_ATTEMPTS } from '@rab/server/modules/payroll/constants/shift-statement';

import { processShiftStatementJob, SHIFT_STATEMENT_LEASE_MINUTES, SHIFT_STATEMENT_RETRY_BACKOFF_MINUTES } from './shift-statement.job';

/**
 * Idle-quiet B1: the statement dispatcher no longer polls every 30 s, so a failed or deferred statement tells its consumer
 * when the dispatcher may hand it out again (DUE_SQL, unchanged: a failed record after attempts × 1 min, a paused one after
 * the 10 min lease), and the consumer wakes the dispatcher then. The retry rule, the attempt cap and the audit are the same.
 */
const ORG = '00000000-0000-4000-8000-00000000000a';
const WS = '00000000-0000-4000-8000-0000000000a1';
const JOB = { payrollRecordId: '0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0', organisationId: ORG, workspaceId: WS, generation: 3 };

/** The first tenant transaction (prepare) throws `prepareError`; the second (recordFailure) answers its UPDATE with `update`. */
function deps(prepareError: Error, update: (() => Promise<unknown>) | null) {
  const queries: string[] = [];
  let call = 0;
  const tenantContext = {
    runInTenantContext: async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => {
      call += 1;
      if (call === 1) throw prepareError;
      if (!update) throw new Error('database unavailable');
      const m = {
        queryRunner: { isReleased: false, isTransactionActive: true },
        query: async (sql: string) => (queries.push(sql), update()),
      };
      bindBusinessSchema(m as never, 'core', null);
      return fn(m);
    },
  };
  const onRetryDue = jest.fn();
  const audit = { record: jest.fn(async () => undefined) };
  return { deps: { tenantContext, files: { putObject: jest.fn(), discardUnregistered: jest.fn(async () => undefined) }, notifications: {}, audit, onRetryDue } as never, onRetryDue, queries, audit };
}

describe('idle-quiet B1: shift statement retry wake', () => {
  it('a failed attempt (attempts = 2) asks for a wake when DUE_SQL hands it out again: 2 × 1 min; the failure is audited as before', async () => {
    const h = deps(new Error('render failed'), async () => [[{ statement_attempts: 2 }], 1]);
    await expect(processShiftStatementJob(JOB, h.deps)).resolves.toBe('failed');
    expect(h.onRetryDue).toHaveBeenCalledWith(2 * SHIFT_STATEMENT_RETRY_BACKOFF_MINUTES * 60_000);
    expect(h.queries).toHaveLength(1);
    expect(h.queries[0]).toMatch(/SET statement_status = 'failed', statement_attempts = statement_attempts \+ 1/);
    expect(h.queries[0]).toMatch(/RETURNING statement_attempts$/);
    expect(h.audit.record).toHaveBeenCalledTimes(1);
  });

  it('the last attempt (the cap) asks for no wake: DUE_SQL never hands it out again', async () => {
    const h = deps(new Error('render failed'), async () => [[{ statement_attempts: SHIFT_STATEMENT_MAX_ATTEMPTS }], 1]);
    await expect(processShiftStatementJob(JOB, h.deps)).resolves.toBe('failed');
    expect(h.onRetryDue).not.toHaveBeenCalled();
  });

  it('nothing updated (a newer generation took over), or the failure could not be recorded: no wake (the safety sweep covers it)', async () => {
    const stale = deps(new Error('render failed'), async () => [[], 0]);
    await expect(processShiftStatementJob(JOB, stale.deps)).resolves.toBe('failed');
    expect(stale.onRetryDue).not.toHaveBeenCalled();
    expect(stale.audit.record).not.toHaveBeenCalled();
    const down = deps(new Error('render failed'), null);
    await expect(processShiftStatementJob(JOB, down.deps)).resolves.toBe('failed');
    expect(down.onRetryDue).not.toHaveBeenCalled();
  });

  it('a paused record (workspace upgrading) asks for a wake after the lease; no attempt is counted', async () => {
    const h = deps(new WorkspaceRoutingError('upgrading'), async () => [[], 0]);
    await expect(processShiftStatementJob(JOB, h.deps)).resolves.toBe('deferred');
    expect(h.onRetryDue).toHaveBeenCalledWith(SHIFT_STATEMENT_LEASE_MINUTES * 60_000);
    expect(h.queries).toEqual([]);
  });
});
