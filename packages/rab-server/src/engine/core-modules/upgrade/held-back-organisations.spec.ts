import type { DataSource } from 'typeorm';

import { upgradeCard } from '../platform-admin/admin-health.service';
import { HELD_BACK_SUMMARY_SQL, HeldBackStep, readHeldBackOrganisations, UpgradeStatus, UpgradeStatusService } from './upgrade-status.service';
import type { UpgradeSession } from './upgrade-migration.service';

/**
 * §81 (owner-approved 2026-12-10): the held-back summary for the platform-admin Health card. Step names and counts only, read
 * in the `status` scope, held for CACHE_MS, never a rejection (null = not readable, the line is left out), and the card text.
 */
const STEP = '0.8.0_StaffDocumentPermissionsBackfill_1786724200000';
const status = (state: UpgradeStatus['state']): UpgradeStatus => ({ appVersion: '0.8.0', state, step: '0.8.0_TypeOrmMigrations', executedByVersion: '0.8.0', attempt: 1, forced: false, at: '2026-12-10T00:00:00.000Z' });

/** A scripted dedicated session: answers withUpgradeScope's checks and the summary; records every statement. */
function scriptedSession(summary: () => unknown[]) {
  const sql: string[] = [];
  const params: unknown[][] = [];
  const query = jest.fn(async (text: string, values?: unknown[]) => {
    sql.push(text.replace(/\s+/g, ' ').trim());
    params.push(values ?? []);
    if (text.includes('txid_current_if_assigned')) return [{ free: true, fresh: true, scope: '', pid: 7 }];
    if (text.includes('pg_backend_pid() AS pid, COALESCE')) return [{ pid: 7, scope: 'status' }];
    if (text === HELD_BACK_SUMMARY_SQL) return summary();
    return [];
  });
  return { sql, params, query, session: { upgradeSession: true, query } as UpgradeSession };
}

function dataSourceOf(summary: () => unknown[]) {
  const runs: ReturnType<typeof scriptedSession>[] = [];
  const dataSource = {
    createQueryRunner: () => {
      const s = scriptedSession(summary);
      runs.push(s);
      return { connect: async () => undefined, release: async () => undefined, query: s.query };
    },
  } as unknown as DataSource;
  return { dataSource, runs };
}

describe('§81 held-back organisations: the read', () => {
  it('one status-scope transaction running exactly the approved SQL; counts come back as numbers', async () => {
    const s = scriptedSession(() => [{ step: STEP, organisations: '3' }]);
    expect(await readHeldBackOrganisations(s.session)).toEqual([{ step: STEP, organisations: 3 }]);
    expect(s.sql.filter((q) => q === 'BEGIN' || q === 'COMMIT')).toEqual(['BEGIN', 'COMMIT']);
    expect(s.params.some((p) => p.includes('status'))).toBe(true);
    expect(s.query).toHaveBeenCalledWith(HELD_BACK_SUMMARY_SQL);
    // Read only, fixed, nothing bound: no organisation id, message or error class is selected.
    expect(HELD_BACK_SUMMARY_SQL).not.toMatch(/\$\d|error|organisation_id AS|INSERT|UPDATE|DELETE/i);
  });

  it('a failing read rolls back and rejects (the service turns that into null)', async () => {
    const s = scriptedSession(() => {
      throw Object.assign(new Error('permission denied for table upgrade_organisation_step'), { code: '42501' });
    });
    await expect(readHeldBackOrganisations(s.session)).rejects.toThrow('permission denied');
    expect(s.sql).toContain('ROLLBACK');
    expect(s.sql).not.toContain('COMMIT');
  });
});

describe('§81 UpgradeStatusService.heldBackOrganisations: cache, single flight, never rejects', () => {
  let now = 1_000;
  beforeEach(() => {
    now = 1_000;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads once, then serves the held value for CACHE_MS; re-reads after it', async () => {
    let rows: unknown[] = [{ step: STEP, organisations: 2 }];
    const { dataSource, runs } = dataSourceOf(() => rows);
    const service = new UpgradeStatusService(dataSource);
    expect(await service.heldBackOrganisations()).toEqual([{ step: STEP, organisations: 2 }]);
    rows = [];
    now += UpgradeStatusService.CACHE_MS - 1;
    expect(await service.heldBackOrganisations()).toEqual([{ step: STEP, organisations: 2 }]);
    expect(runs).toHaveLength(1);
    now += 1;
    expect(await service.heldBackOrganisations()).toEqual([]);
    expect(runs).toHaveLength(2);
  });

  it('concurrent callers on a cold cache share ONE read (one connection)', async () => {
    const { dataSource, runs } = dataSourceOf(() => [{ step: STEP, organisations: 1 }]);
    const service = new UpgradeStatusService(dataSource);
    const all = await Promise.all([service.heldBackOrganisations(), service.heldBackOrganisations(), service.heldBackOrganisations()]);
    expect(all).toEqual([[{ step: STEP, organisations: 1 }], [{ step: STEP, organisations: 1 }], [{ step: STEP, organisations: 1 }]]);
    expect(runs).toHaveLength(1);
  });

  it('a failed read resolves null (never rejects) and is held too: no retry storm inside CACHE_MS', async () => {
    const { dataSource, runs } = dataSourceOf(() => {
      throw new Error('relation "core.upgrade_organisation_step" does not exist');
    });
    const service = new UpgradeStatusService(dataSource);
    await expect(service.heldBackOrganisations()).resolves.toBeNull();
    await expect(service.heldBackOrganisations()).resolves.toBeNull();
    expect(runs).toHaveLength(1);
  });

  it('a connection failure resolves null as well', async () => {
    const dataSource = { createQueryRunner: () => ({ connect: async () => Promise.reject(new Error('ECONNREFUSED')), release: async () => undefined, query: jest.fn() }) } as unknown as DataSource;
    await expect(new UpgradeStatusService(dataSource).heldBackOrganisations()).resolves.toBeNull();
  });

  it('the /readyz path never reads it: cachedStatus() and status() do not run the held-back SQL', async () => {
    const { dataSource, runs } = dataSourceOf(() => [{ step: STEP, organisations: 1 }]);
    const service = new UpgradeStatusService(dataSource);
    await service.refresh();
    service.cachedStatus();
    await service.status();
    expect(runs.flatMap((r) => r.sql)).not.toContain(HELD_BACK_SUMMARY_SQL.replace(/\s+/g, ' ').trim());
  });
});

describe('§81 the upgrade card line', () => {
  const held: HeldBackStep[] = [{ step: STEP, organisations: 2 }];

  it('ok + held back: warning, "N organisation(s) held back on step X" and the retry hint', () => {
    const card = upgradeCard(status('ok'), held);
    expect(card.status).toBe('warning');
    expect(card.detail).toBe(
      `Version 0.8.0 · upgrade complete · last step 0.8.0_TypeOrmMigrations (attempt 1) · 2 organisation(s) held back on step ${STEP}. They are retried on every start: fix the cause, then restart the API or run \`upgrade\`.`,
    );
  });

  it('never lowers a worse card: failed stays degraded, unknown stays unavailable; behind stays warning', () => {
    expect(upgradeCard(status('failed'), held).status).toBe('degraded');
    expect(upgradeCard(status('unknown'), held).status).toBe('unavailable');
    expect(upgradeCard(status('behind'), held).status).toBe('warning');
    expect(upgradeCard(status('failed'), held).detail).toContain('held back on step');
  });

  it.each([
    ['null (not readable)', null],
    ['empty', []],
    ['zero counts', [{ step: STEP, organisations: 0 }]],
  ])('%s: the card is exactly the one without the line', (_label, value) => {
    for (const state of ['ok', 'failed', 'behind', 'ahead', 'none', 'unknown'] as const) {
      expect(upgradeCard(status(state), value as HeldBackStep[] | null)).toEqual(upgradeCard(status(state)));
    }
  });

  it('at most five steps are named; the rest are counted', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ step: `0.8.0_Step${i}_178672420000${i}`, organisations: i + 1 }));
    const card = upgradeCard(status('ok'), many);
    expect(card.detail.match(/held back on step/g)).toHaveLength(5);
    expect(card.detail).toContain('(+2 more step(s))');
    expect(card.detail).not.toContain('Step5');
  });
});
