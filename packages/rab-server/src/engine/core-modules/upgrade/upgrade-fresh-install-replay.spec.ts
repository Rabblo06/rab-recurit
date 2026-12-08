/**
 * Lead ruling on #353 (2026-12-08), fresh-install cutover option (A): the FRESH-INSTALL REPLAY RULE (fresh-install-replay.ts,
 * upgrade-runner.ts beforeApply / afterApply). The logbook is an in-memory stand-in for core.upgrade_migration (the same
 * attempt rule as recordUpgradeMigration), as in upgrade-runner-deferral.spec.ts; the real-database cases are
 * fresh-install-replay.integration.spec.ts.
 */
import type { UpgradeCommand } from './upgrade-commands/upgrade-command';
import type { UpgradeSession } from './upgrade-migration.service';
import {
  decideFreshReplay,
  FRESH_REPLAY_EVIDENCE_SQL,
  freshEvidenceProblems,
  FreshInstallReplayPostCheckError,
  FreshInstallReplayRefusedError,
  FreshReplayEvidence,
  freshReplayVersions,
} from './fresh-install-replay';
import { UpgradeRun } from './upgrade-runner';
import { commandStepName, migrationsStepName } from './upgrade-sequence';

interface MockRow {
  name: string;
  status: 'completed' | 'failed';
  attempt: number;
  v: string;
  forced: boolean;
}
const mockLedger: MockRow[] = [];
const mockState = { ledgerExists: false, workspaceRows: 0 };

jest.mock('./upgrade-migration.service', () => {
  const actual = jest.requireActual('./upgrade-migration.service');
  const last = (name: string) => mockLedger.filter((r) => r.name === name).sort((a, b) => b.attempt - a.attempt)[0];
  return {
    ...actual,
    withUpgradeScope: async (_s: unknown, _scope: string, fn: (q: unknown) => Promise<unknown>) => fn(async () => []),
    upgradeLedgerExists: async () => mockState.ledgerExists,
    hasInstanceRows: async () => mockLedger.length > 0,
    instanceVersions: async () => [],
    unforcedInstanceVersions: async () => [],
    versionStartedUnforced: async (_q: unknown, version: string) => mockLedger.some((r) => r.v === version && !r.forced),
    isLastAttemptCompleted: async (_q: unknown, input: { name: string }) => last(input.name)?.status === 'completed',
    lastInstanceAttemptExecutedBy: async (_q: unknown, name: string) => last(name)?.v ?? null,
    upgradeRowCounts: async () => ({ instance: mockLedger.length, workspace: mockState.workspaceRows }),
    anyForcedInstanceAttempt: async () => false,
    markAsInstanceInitial: async () => false,
    recordUpgradeMigration: async (_q: unknown, input: { name: string; status: 'completed' | 'failed'; executedByVersion: string; forced: boolean }) => {
      const attempt = mockLedger.filter((r) => r.name === input.name).length + 1;
      mockLedger.push({ name: input.name, status: input.status, attempt, v: input.executedByVersion, forced: input.forced });
      return attempt;
    },
  };
});

const EMPTY: FreshReplayEvidence = { organisationBytes: 0, workspaceBytes: 0, registryBytes: 0, userBytes: 0, platformAdminBytes: 0, workspaceSchemas: 0 };
let before: FreshReplayEvidence = EMPTY;
let after: FreshReplayEvidence = EMPTY;
let applied = false;
const session = {
  upgradeSession: true,
  query: async (sql: string) => (sql === FRESH_REPLAY_EVIDENCE_SQL ? [applied ? after : before] : /track_counts/.test(sql) ? [{ track_counts: 'on' }] : []),
} as unknown as UpgradeSession;

let deferNow = false;
const cutover: UpgradeCommand = { name: 'ProbeCutover', timestamp: 1786995100001, run: async () => (deferNow ? { deferred: 'probe: HWS off, nothing pending' } : undefined) };
const CUTOVER = commandStepName('0.7.0', cutover);
const PREVIOUS_080 = ['0.4.0', '0.5.0', '0.6.0', '0.7.0'];

const run = (codeVersion: string, lines: string[], previousVersions = PREVIOUS_080) =>
  new UpgradeRun({
    codeVersion,
    previousVersions,
    upgradeFrom: { '0.7.0': ['0.6.0'], '0.8.0': ['0.7.0'] },
    force: false,
    log: (l) => lines.push(l),
    registry: { '0-7': [cutover], '0-8': [] },
    workspaceRegistry: {},
    host: {} as never,
  });

/** One start: beforeApply (fresh or not), the migrations (`applied`), afterApply. */
const start = async (r: UpgradeRun, fresh: boolean, unrestrictedTarget = false) => {
  applied = false;
  await r.beforeApply(session, { fresh, attribution: null, unrestrictedTarget });
  applied = true;
  mockState.ledgerExists = true;
  await r.afterApply(session);
};
const names = () => mockLedger.map((r) => `${r.name}:${r.status}:${r.v}`);

beforeEach(() => {
  mockLedger.length = 0;
  mockState.ledgerExists = false;
  mockState.workspaceRows = 0;
  before = EMPTY;
  after = EMPTY;
  applied = false;
  deferNow = false;
});

describe('fresh-install replay rule: pure parts', () => {
  it('replays every published minor release before the code\'s own that has instance commands, in release order', () => {
    const count = (v: string) => (v === '0.7.0' ? 1 : 0);
    expect(freshReplayVersions('0.8.0', PREVIOUS_080, count)).toEqual(['0.7.0']);
    expect(freshReplayVersions('0.8.1', [...PREVIOUS_080, '0.8.0'], count)).toEqual(['0.7.0']);
    expect(freshReplayVersions('0.7.0', ['0.4.0', '0.5.0', '0.6.0'], count)).toEqual([]);
    expect(freshReplayVersions('0.7.1', [...PREVIOUS_080], count)).toEqual([]);
  });

  it('the proof covers organisation, manager_workspace, workspace_schema_registry, "user", platform_admin and workspace schemas', () => {
    expect(freshEvidenceProblems(EMPTY)).toEqual([]);
    expect(freshEvidenceProblems({ ...EMPTY, userBytes: '8192' })).toEqual(['core."user" has been written (pages exist)']);
    expect(freshEvidenceProblems({ ...EMPTY, platformAdminBytes: 8192 })).toEqual(['core.platform_admin has been written (pages exist)']);
    expect(freshEvidenceProblems({ ...EMPTY, organisationBytes: 8192, workspaceSchemas: 2 })).toEqual(['core.organisation has been written (pages exist)', '2 workspace schema(s) exist']);
  });

  it('decides fresh-replay, refused-populated and refused-prior-upgrade-rows; (3) is named first', () => {
    const rows = { instance: 0, workspace: 0 };
    expect(decideFreshReplay({ decisionKind: 'fresh', rows, evidence: EMPTY }).decision).toBe('fresh-replay');
    expect(decideFreshReplay({ decisionKind: 'unchecked', rows, evidence: EMPTY })).toEqual({ decision: 'refused-populated', reasons: ['the start is not a proven fresh install (decision unchecked)'] });
    expect(decideFreshReplay({ decisionKind: 'fresh', rows, evidence: { ...EMPTY, registryBytes: 8192 } }).decision).toBe('refused-populated');
    expect(decideFreshReplay({ decisionKind: 'fresh', rows: { instance: 0, workspace: 4 }, evidence: { ...EMPTY, organisationBytes: 8192 } }).decision).toBe('refused-prior-upgrade-rows');
    expect(() => decideFreshReplay({ decisionKind: 'fresh', rows: { instance: 1, workspace: 0 }, evidence: EMPTY })).toThrow(/only a start with no instance row/);
  });
});

describe('fresh-install replay rule: through the runner', () => {
  it('fresh-replay: a fresh 0.8.0 install runs 0.7.0\'s instance commands first, each under its own step name, then 0.8.0\'s', async () => {
    const lines: string[] = [];
    const r = run('0.8.0', lines);
    await start(r, true);
    expect(lines.filter((l) => l.startsWith('upgrade fresh-install decision:'))).toEqual(['upgrade fresh-install decision: fresh-replay; earlier release(s) with instance commands: 0.7.0']);
    expect(names()).toEqual([`${migrationsStepName('0.7.0')}:completed:0.8.0`, `${CUTOVER}:completed:0.8.0`, `${migrationsStepName('0.8.0')}:completed:0.8.0`]);
    expect(r.report.commandFailure).toBeNull();
    expect(r.report.deferred).toEqual([]);
  });

  it('the same step names and statuses as a fresh 0.7.0 install upgraded to 0.8.0 (only executed_by_version differs: the 0.8.0 code ran them)', async () => {
    await start(run('0.8.0', []), true);
    const replayed = mockLedger.map((r) => [r.name, r.status, r.attempt]);
    mockLedger.length = 0;
    mockState.ledgerExists = false;
    await start(run('0.7.0', [], ['0.4.0', '0.5.0', '0.6.0']), true);
    await start(run('0.8.0', []), false);
    expect(mockLedger.map((r) => [r.name, r.status, r.attempt])).toEqual(replayed);
    expect(mockLedger.map((r) => r.v)).toEqual(['0.7.0', '0.7.0', '0.8.0']);
  });

  it('HWS off: the replayed cutover DEFERS exactly as on a fresh 0.7.0 install (nothing after it, no workspace pass); every later start runs it again until it completes', async () => {
    deferNow = true;
    const fresh070: string[] = [];
    {
      const r = run('0.7.0', [], ['0.4.0', '0.5.0', '0.6.0']);
      await start(r, true);
      fresh070.push(...mockLedger.map((x) => `${x.name}:${x.status}`));
      expect([r.report.deferred, r.report.workspaces]).toEqual([[CUTOVER], null]);
    }
    mockLedger.length = 0;
    mockState.ledgerExists = false;
    const first = run('0.8.0', []);
    await start(first, true);
    expect([first.report.deferred, first.report.workspaces, first.report.commandFailure]).toEqual([[CUTOVER], null, null]);
    expect(mockLedger.map((x) => `${x.name}:${x.status}`)).toEqual(fresh070);
    // The next 0.8.0 start (no longer fresh): the incomplete replay runs again first and defers again; 0.8.0 is not recorded.
    const lines: string[] = [];
    const second = run('0.8.0', lines);
    await start(second, false);
    expect(second.report.decision).toBe('continue');
    expect(second.report.deferred).toEqual([CUTOVER]);
    expect(lines).toContain('upgrade 0.8.0: re-running the incomplete fresh-install replay of 0.7.0 first');
    expect(mockLedger.map((x) => x.name)).toEqual([migrationsStepName('0.7.0')]);
    // HWS on: the cutover completes, then 0.8.0's own steps.
    deferNow = false;
    const third = run('0.8.0', []);
    await start(third, false);
    expect(names()).toEqual([`${migrationsStepName('0.7.0')}:completed:0.8.0`, `${CUTOVER}:completed:0.8.0`, `${migrationsStepName('0.8.0')}:completed:0.8.0`]);
  });

  it('a 0.7.0-complete database upgraded to 0.8.0 never re-runs 0.7.0 (its migrations step was recorded by 0.7.0 itself)', async () => {
    await start(run('0.7.0', [], ['0.4.0', '0.5.0', '0.6.0']), true);
    const lines: string[] = [];
    await start(run('0.8.0', lines), false);
    expect(lines.some((l) => /fresh-install/.test(l))).toBe(false);
    expect(mockLedger.filter((x) => x.name === CUTOVER)).toHaveLength(1);
  });

  it('refused-populated: a not-proven-fresh start with no instance row (an "unchecked" local / test start) is refused before anything is applied', async () => {
    mockState.ledgerExists = true;
    before = { ...EMPTY, organisationBytes: 16384, userBytes: 8192 };
    const lines: string[] = [];
    const r = run('0.8.0', lines);
    const error = await r.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget: true }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(FreshInstallReplayRefusedError);
    expect(error).toMatchObject({ name: 'FreshInstallReplayRefusedError', decision: 'refused-populated' });
    expect((error as Error).message).toMatch(/^refused-populated: refusing to start 0\.8\.0 on a database with no instance row .* Nothing was applied\.$/);
    expect(lines.filter((l) => l.startsWith('upgrade fresh-install decision:'))).toEqual([
      'upgrade fresh-install decision: refused-populated (the start is not a proven fresh install (decision unchecked); core.organisation has been written (pages exist); core."user" has been written (pages exist)); earlier release(s) with instance commands: 0.7.0',
    ]);
    expect(mockLedger).toEqual([]);
  });

  it('refused-populated: a "fresh" start whose proof fails on core."user" or core.platform_admin is refused', async () => {
    before = { ...EMPTY, platformAdminBytes: 8192 };
    const error = await run('0.8.0', []).beforeApply(session, { fresh: true, attribution: null, unrestrictedTarget: false }).then(() => null, (e: unknown) => e);
    expect(error).toMatchObject({ decision: 'refused-populated' });
  });

  it('refused-prior-upgrade-rows: workspace rows in core.upgrade_migration but no instance row', async () => {
    mockState.ledgerExists = true;
    mockState.workspaceRows = 3;
    const lines: string[] = [];
    const error = await run('0.8.0', lines).beforeApply(session, { fresh: true, attribution: null, unrestrictedTarget: true }).then(() => null, (e: unknown) => e);
    expect(error).toMatchObject({ name: 'FreshInstallReplayRefusedError', decision: 'refused-prior-upgrade-rows' });
    expect(lines.some((l) => l.startsWith('upgrade fresh-install decision: refused-prior-upgrade-rows (3 workspace row(s) in core.upgrade_migration but no instance row)'))).toBe(true);
  });

  it('the proof is read again AFTER the migrations: a page in core.platform_admin then refuses (postCheck), nothing replayed or recorded', async () => {
    after = { ...EMPTY, platformAdminBytes: 8192 };
    const lines: string[] = [];
    const error = await start(run('0.8.0', lines), true).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(FreshInstallReplayPostCheckError);
    expect((error as Error).message).toMatch(/^refused-populated: the fresh-install proof failed after this start's migrations \(core\.platform_admin has been written/);
    expect(lines).toContain('upgrade fresh-install decision: refused-populated (after the migrations: core.platform_admin has been written (pages exist))');
    expect(mockLedger).toEqual([]);
  });

  it('a 0.7.0 code has nothing to replay: no decision line, its own instance commands only', async () => {
    const lines: string[] = [];
    await start(run('0.7.0', lines, ['0.4.0', '0.5.0', '0.6.0']), true);
    expect(lines.some((l) => /fresh-install/.test(l))).toBe(false);
    expect(names()).toEqual([`${migrationsStepName('0.7.0')}:completed:0.7.0`, `${CUTOVER}:completed:0.7.0`]);
  });
});
