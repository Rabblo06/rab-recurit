import { AiRetentionOrganisationsFailedError, AiRetentionService } from '../services/ai-retention.service';
import { AI_RETENTION_BATCH_SIZE, AI_RETENTION_MAX_BATCHES_PER_ORG } from '../constants/ai.constants';

/**
 * Idle-quiet E review — AiRetentionService.runCycle (unit): one failing organisation does not starve the others (counted,
 * rethrown once at the end), the batch cap scales with `batchScale`, and the time budget stops further work.
 * The real purge is covered by ai-retention.integration.spec.ts.
 */
jest.mock('../../../engine/worker-shared/maintenance-catalogue', () => ({
  organisationIds: async function* () {
    yield 'org-1';
    yield 'org-2';
  },
}));

function serviceWith(perOrg: (org: string, sql: string) => number) {
  const purged: string[] = [];
  const tenantContext = {
    runInTenantContext: jest.fn(async (ctx: { organisationId: string }, work: (m: unknown) => Promise<unknown>) =>
      work({
        query: async (sql: string) => {
          const n = perOrg(ctx.organisationId, sql);
          if (n > 0) purged.push(ctx.organisationId);
          return [{ n }];
        },
      }),
    ),
  };
  const config = { retentionDays: 90, retentionMode: 'purge' };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  return { service: new AiRetentionService(config as never, tenantContext as never, audit as never), purged };
}

describe('AiRetentionService.runCycle isolation and capacity', () => {
  it('organisation 1 throws: organisation 2 is still purged, then one error counts the failure', async () => {
    const { service, purged } = serviceWith((org, sql) => {
      if (org === 'org-1') throw Object.assign(new Error('boom: row value secret@example.test'), { code: '40001' });
      return sql.includes('ai_purge_expired_conversations') ? 3 : 0;
    });
    const error = await service.runCycle({} as never, 'purge').then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AiRetentionOrganisationsFailedError);
    expect((error as AiRetentionOrganisationsFailedError).failedOrganisations).toBe(1);
    expect(String((error as Error).message)).not.toContain('secret@example.test');
    expect(purged).toContain('org-2');
  });

  it('batchScale multiplies the per-organisation cap (bounded 1..24)', async () => {
    let calls = 0;
    const { service } = serviceWith((org, sql) => {
      if (org !== 'org-1' || !sql.includes('ai_purge_expired_conversations')) return 0;
      calls += 1;
      return AI_RETENTION_BATCH_SIZE; // endless backlog
    });
    const result = await service.runCycle({} as never, 'purge', { batchScale: 3 });
    expect(calls).toBe(AI_RETENTION_MAX_BATCHES_PER_ORG * 3);
    expect(result.truncated).toBe(1);
    calls = 0;
    await service.runCycle({} as never, 'purge', { batchScale: 1000 });
    expect(calls).toBe(AI_RETENTION_MAX_BATCHES_PER_ORG * 24);
  });

  it('the time budget stops further batches and organisations', async () => {
    let t = 0;
    const { service, purged } = serviceWith((_org, sql) => (sql.includes('ai_purge_expired_conversations') ? AI_RETENTION_BATCH_SIZE : 0));
    const result = await service.runCycle({} as never, 'purge', {
      budgetMs: 250,
      now: () => t,
      pauseMs: 100,
      sleep: async () => {
        t += 100;
      },
    });
    // org-1: batches at t = 0, 100, 200; after the next pause t = 300 ≥ 250, so it stops. org-2 never starts.
    expect(purged.filter((o) => o === 'org-1')).toHaveLength(3);
    expect(purged).not.toContain('org-2');
    expect(result.truncated).toBe(2); // org-1 cut short + the organisations left for the next run
  });
});
