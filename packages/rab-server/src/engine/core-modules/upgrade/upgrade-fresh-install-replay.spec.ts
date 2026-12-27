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
  unprovenOwedReplay,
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
    unforcedInstanceVersions: async () => [...new Set(mockLedger.filter((r) => !r.forced).map((r) => r.v))],
    versionStartedUnforced: async (_q: unknown, version: string) => mockLedger.some((r) => r.v === version && !r.forced),
    isLastAttemptCompleted: async (_q: unknown, input: { name: string }) => last(input.name)?.status === 'completed',
    lastInstanceAttemptExecutedBy: async (_q: unknown, name: string) => last(name)?.v ?? null,
    upgradeRowCounts: async (_q: unknown, input: { ownMigrationsSteps: readonly string[]; lineVersions: readonly string[] }) => {
      const own = mockLedger.filter((r) => input.ownMigrationsSteps.includes(r.name));
      return {
        instance: mockLedger.length,
        workspace: mockState.workspaceRows,
        ownFailedMigrations: own.filter((r) => r.status === 'failed' && !r.forced && input.lineVersions.includes(r.v)).length,
        ownMigrations: own.length,
        ownCompletedMigrations: own.filter((r) => r.status === 'completed').length,
      };
    },
    anyForcedInstanceAttempt: async () => false,
    markAsInstanceInitial: async () => false,
    recordUpgradeMigration: async (_q: unknown, input: { name: string; status: 'completed' | 'failed'; executedByVersion: string; forced: boolean }) => {
      const attempt = mockLedger.filter((r) => r.name === input.name).length + 1;
      mockLedger.push({ name: input.name, status: input.status, attempt, v: input.executedByVersion, forced: input.forced });
      return attempt;
    },
  };
});

const EMPTY: FreshReplayEvidence = {
  organisationBytes: 0,
  workspaceBytes: 0,
  registryBytes: 0,
  userBytes: 0,
  platformAdminBytes: 0,
  organisationPresent: true,
  workspacePresent: true,
  registryPresent: true,
  userPresent: true,
  platformAdminPresent: true,
  workspaceSchemas: 0,
};
let before: FreshReplayEvidence = EMPTY;
let after: FreshReplayEvidence = EMPTY;
let applied = false;
let evidenceMissing = false;
const session = {
  upgradeSession: true,
  query: async (sql: string) =>
    sql === FRESH_REPLAY_EVIDENCE_SQL ? (evidenceMissing ? [] : [applied ? after : before]) : /track_counts/.test(sql) ? [{ track_counts: 'on' }] : [],
} as unknown as UpgradeSession;

let deferNow = false;
const cutover: UpgradeCommand = { name: 'ProbeCutover', timestamp: 1786995100001, run: async () => (deferNow ? { deferred: 'probe: HWS off, nothing pending' } : undefined) };
const CUTOVER = commandStepName('0.7.0', cutover);
const PREVIOUS_080 = ['0.4.0', '0.5.0', '0.6.0', '0.7.0'];

const run = (codeVersion: string, lines: string[], previousVersions = PREVIOUS_080, force = false) =>
  new UpgradeRun({
    codeVersion,
    previousVersions,
    upgradeFrom: { '0.7.0': ['0.6.0'], '0.8.0': ['0.7.0'] },
    // H140: these cases model the replay MECHANICS with 0.8.0 as "the release after 0.7.0" (pre-floor lists); the shipped
    // 0.8.0 is the fresh-install floor (upgrade-fresh-install-floor.spec.ts), so the floor is off for this model only.
    freshInstallFloor: null,
    force,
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
  evidenceMissing = false;
});
/** What onApplyFailure records when a start of `version` fails after core.upgrade_migration exists. */
const seedFailedMigrations = (version: string, forced = false) => {
  mockState.ledgerExists = true;
  mockLedger.push({ name: migrationsStepName(version), status: 'failed', attempt: mockLedger.filter((r) => r.name === migrationsStepName(version)).length + 1, v: version, forced });
};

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

  it('F3: BEFORE the migrations an absent table reads as empty; AFTER them every one of the five must exist', () => {
    const absent = { ...EMPTY, userPresent: false, platformAdminPresent: false };
    expect(freshEvidenceProblems(absent)).toEqual([]);
    expect(freshEvidenceProblems(absent, 'before')).toEqual([]);
    expect(freshEvidenceProblems(absent, 'after')).toEqual(['core."user" does not exist after the migrations', 'core.platform_admin does not exist after the migrations']);
    expect(freshEvidenceProblems(EMPTY, 'after')).toEqual([]);
  });

  it('decides fresh-replay, refused-populated and refused-prior-upgrade-rows; (3) is named first', () => {
    const rows = { instance: 0, workspace: 0, ownFailedMigrations: 0, ownMigrations: 0, ownCompletedMigrations: 0 };
    expect(decideFreshReplay({ decisionKind: 'fresh', rows, evidence: EMPTY }).decision).toBe('fresh-replay');
    expect(decideFreshReplay({ decisionKind: 'unchecked', rows, evidence: EMPTY })).toEqual({ decision: 'refused-populated', reasons: ['the start is not a proven fresh install (decision unchecked)'] });
    expect(decideFreshReplay({ decisionKind: 'continue', rows, evidence: EMPTY }).decision).toBe('refused-populated'); // 'continue' only with (3)'s exception
    expect(decideFreshReplay({ decisionKind: 'fresh', rows, evidence: { ...EMPTY, registryBytes: 8192 } }).decision).toBe('refused-populated');
    expect(decideFreshReplay({ decisionKind: 'fresh', rows: { ...rows, workspace: 4 }, evidence: { ...EMPTY, organisationBytes: 8192 } }).decision).toBe('refused-prior-upgrade-rows');
    expect(() => decideFreshReplay({ decisionKind: 'fresh', rows: { ...rows, instance: 1 }, evidence: EMPTY })).toThrow(/only a start with no instance row other than/);
    // (3)'s exception: only the code version's own non-forced failed migrations attempts.
    const own = { ...rows, instance: 2, ownFailedMigrations: 2, ownMigrations: 2 };
    expect(decideFreshReplay({ decisionKind: 'fresh', rows: own, evidence: EMPTY }).decision).toBe('fresh-replay');
    expect(decideFreshReplay({ decisionKind: 'continue', rows: own, evidence: EMPTY }).decision).toBe('fresh-replay');
    expect(decideFreshReplay({ decisionKind: 'forced', rows: own, evidence: EMPTY }).decision).toBe('refused-populated');
    expect(decideFreshReplay({ decisionKind: 'continue', rows: { ...own, workspace: 1 }, evidence: EMPTY }).decision).toBe('refused-prior-upgrade-rows');
    expect(decideFreshReplay({ decisionKind: 'continue', rows: own, evidence: { ...EMPTY, userBytes: 8192 } }).decision).toBe('refused-populated');
  });

  it('F1: an owed replay with no row of the earlier release is unproven while the code\'s migrations step never completed', () => {
    const rows = { instance: 1, workspace: 0, ownFailedMigrations: 0, ownMigrations: 1, ownCompletedMigrations: 0 };
    expect(unprovenOwedReplay(rows, ['0.7.0'], '0.8.0')).toBe("no row of 0.7.0's migrations step while the 0.8.0 line's migrations steps have 1 attempt(s), none completed");
    expect(unprovenOwedReplay(rows, [], '0.8.0')).toBeNull(); // the earlier release has rows: pendingFreshReplay's job
    expect(unprovenOwedReplay({ ...rows, ownCompletedMigrations: 1, ownMigrations: 2 }, ['0.7.0'], '0.8.0')).toBeNull(); // a --force decision, not reopened
    expect(unprovenOwedReplay({ ...rows, ownMigrations: 0 }, ['0.7.0'], '0.8.0')).toBeNull(); // the code line has no rows: the version check decides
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
  it('F1: a fresh install whose first start failed after the logbook existed (decision fresh) still replays: 0.7.0 first, never 0.8.0 alone', async () => {
    seedFailedMigrations('0.8.0');
    const lines: string[] = [];
    const r = run('0.8.0', lines);
    await start(r, true);
    expect(r.report.decision).toBe('fresh');
    expect(lines.filter((l) => l.startsWith('upgrade fresh-install decision:'))).toEqual(['upgrade fresh-install decision: fresh-replay; earlier release(s) with instance commands: 0.7.0']);
    expect(mockLedger.map((x) => `${x.name}:${x.status}:${x.attempt}`)).toEqual([
      `${migrationsStepName('0.8.0')}:failed:1`,
      `${migrationsStepName('0.7.0')}:completed:1`,
      `${CUTOVER}:completed:1`,
      `${migrationsStepName('0.8.0')}:completed:2`,
    ]);
  });

  it('F1: the same after a failed post-check (the next start is decision continue): replays, never completes 0.8.0 without 0.7.0', async () => {
    seedFailedMigrations('0.8.0');
    const lines: string[] = [];
    const r = run('0.8.0', lines);
    await start(r, false);
    expect(r.report.decision).toBe('continue');
    expect(lines.filter((l) => l.startsWith('upgrade fresh-install decision:'))).toEqual(['upgrade fresh-install decision: fresh-replay; earlier release(s) with instance commands: 0.7.0']);
    expect(mockLedger.map((x) => `${x.name}:${x.status}`)).toEqual([
      `${migrationsStepName('0.8.0')}:failed`,
      `${migrationsStepName('0.7.0')}:completed`,
      `${CUTOVER}:completed`,
      `${migrationsStepName('0.8.0')}:completed`,
    ]);
  });

  it('F1: with a failed 0.8.0 attempt and a populated database, fresh and continue both REFUSE (65) and record nothing', async () => {
    for (const fresh of [true, false]) {
      mockLedger.length = 0;
      seedFailedMigrations('0.8.0');
      before = { ...EMPTY, organisationBytes: 8192 };
      const error = await run('0.8.0', []).beforeApply(session, { fresh, attribution: null, unrestrictedTarget: false }).then(() => null, (e: unknown) => e);
      expect(error).toMatchObject({ name: 'FreshInstallReplayRefusedError', decision: 'refused-populated' });
      expect(mockLedger).toHaveLength(1);
    }
  });

  it('F1: a FORCED failed 0.8.0 attempt is not (3)\'s exception: 0.7.0 has no row, 0.8.0 never completed, so the start is refused', async () => {
    seedFailedMigrations('0.8.0', true);
    const lines: string[] = [];
    const error = await run('0.8.0', lines).beforeApply(session, { fresh: true, attribution: null, unrestrictedTarget: false }).then(() => null, (e: unknown) => e);
    expect(error).toMatchObject({ name: 'FreshInstallReplayRefusedError', decision: 'refused-prior-upgrade-rows' });
    expect((error as Error).message).toMatch(/would otherwise skip the instance command\(s\) of 0\.7\.0 for good\. .* Nothing was applied\.$/);
    expect(lines).toContain(
      "upgrade fresh-install decision: refused-prior-upgrade-rows (no row of 0.7.0's migrations step while the 0.8.0 line's migrations steps have 1 attempt(s), none completed); earlier release(s) with instance commands: 0.7.0",
    );
    expect(mockLedger).toHaveLength(1);
  });

  it('F1: a completed 0.8.0 migrations step without any 0.7.0 row (an operator --force history) is not reopened, but WARNS naming every missing step', async () => {
    mockState.ledgerExists = true;
    mockLedger.push({ name: migrationsStepName('0.8.0'), status: 'completed', attempt: 1, v: '0.8.0', forced: true });
    const lines: string[] = [];
    await start(run('0.8.0', lines), false);
    expect(lines.filter((l) => /fresh-install/.test(l))).toEqual([
      `WARNING: fresh-install replay: 0.7.0 instance steps absent (${migrationsStepName('0.7.0')}, ${CUTOVER}), a --force history; ProbeCutover was not run`,
    ]);
    expect(lines.some((l) => l.startsWith('upgrade fresh-install decision:'))).toBe(false);
    expect(mockLedger).toHaveLength(1);
  });

  it('no WARN when the earlier release has rows (a normal 0.7.0 -> 0.8.0 upgrade)', async () => {
    await start(run('0.7.0', [], ['0.4.0', '0.5.0', '0.6.0']), true);
    const lines: string[] = [];
    await start(run('0.8.0', lines), false);
    expect(lines.some((l) => /fresh-install replay/.test(l))).toBe(false);
  });

  it('F2: a forced fresh install whose replayed cutover deferred runs it first on the next --force start (decision forced)', async () => {
    deferNow = true;
    const first = run('0.8.0', [], PREVIOUS_080, true);
    await start(first, true);
    expect([first.report.decision, first.report.deferred]).toEqual(['fresh', [CUTOVER]]);
    expect(mockLedger.map((x) => `${x.name}:${x.status}:${x.forced}`)).toEqual([`${migrationsStepName('0.7.0')}:completed:true`]);
    deferNow = false;
    const lines: string[] = [];
    const second = run('0.8.0', lines, PREVIOUS_080, true);
    await start(second, false);
    expect(second.report.decision).toBe('forced');
    expect(lines).toContain('upgrade 0.8.0: re-running the incomplete fresh-install replay of 0.7.0 first');
    expect(mockLedger.map((x) => x.name)).toEqual([migrationsStepName('0.7.0'), CUTOVER, migrationsStepName('0.8.0')]);
  });

  it('F3: AFTER the migrations a missing core."user" is a failed proof (postCheck, 68), nothing replayed or recorded', async () => {
    before = { ...EMPTY, userPresent: false }; // BEFORE may see absent tables
    after = { ...EMPTY, userPresent: false };
    const lines: string[] = [];
    const error = await start(run('0.8.0', lines), true).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(FreshInstallReplayPostCheckError);
    expect(lines).toContain('upgrade fresh-install decision: refused-populated (after the migrations: core."user" does not exist after the migrations)');
    expect(mockLedger).toEqual([]);
  });

  it('F5: an unreadable evidence row BEFORE the migrations is a refusal (65), not a post-check', async () => {
    evidenceMissing = true;
    const error = await run('0.8.0', []).beforeApply(session, { fresh: true, attribution: null, unrestrictedTarget: false }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(FreshInstallReplayRefusedError);
    expect(error).toMatchObject({ decision: 'refused-populated' });
    expect((error as Error).message).toMatch(/cannot read the fresh-install evidence before the migrations \(fail closed\)\. Nothing was applied\.$/);
  });
  const PREVIOUS_081 = [...PREVIOUS_080, '0.8.0'];
  const WARN_070 = `WARNING: fresh-install replay: 0.7.0 instance steps absent (${migrationsStepName('0.7.0')}, ${CUTOVER}), a --force history; ProbeCutover was not run`;

  it('R1: a failed fresh 0.8.0 start (migration failure) then the hotfix 0.8.1 (decision fresh): replays 0.7.0 before the 0.8.0 and 0.8.1 steps', async () => {
    seedFailedMigrations('0.8.0');
    const lines: string[] = [];
    const r = run('0.8.1', lines, PREVIOUS_081);
    await start(r, true);
    expect(r.report.decision).toBe('fresh');
    expect(lines.filter((l) => l.startsWith('upgrade fresh-install decision:'))).toEqual(['upgrade fresh-install decision: fresh-replay; earlier release(s) with instance commands: 0.7.0']);
    expect(mockLedger.map((x) => `${x.name}:${x.status}:${x.v}`)).toEqual([
      `${migrationsStepName('0.8.0')}:failed:0.8.0`,
      `${migrationsStepName('0.7.0')}:completed:0.8.1`,
      `${CUTOVER}:completed:0.8.1`,
      `${migrationsStepName('0.8.0')}:completed:0.8.1`,
      `${migrationsStepName('0.8.1')}:completed:0.8.1`,
    ]);
  });

  it('R1: the post-check variant (the hotfix 0.8.1 start is decision continue): replays, never records 0.8.0 / 0.8.1 without 0.7.0', async () => {
    seedFailedMigrations('0.8.0');
    const lines: string[] = [];
    const r = run('0.8.1', lines, PREVIOUS_081);
    await start(r, false);
    expect(r.report.decision).toBe('continue');
    expect(lines.filter((l) => l.startsWith('upgrade fresh-install decision:'))).toEqual(['upgrade fresh-install decision: fresh-replay; earlier release(s) with instance commands: 0.7.0']);
    expect(mockLedger.map((x) => x.name)).toEqual([migrationsStepName('0.8.0'), migrationsStepName('0.7.0'), CUTOVER, migrationsStepName('0.8.0'), migrationsStepName('0.8.1')]);
  });

  it('L2: the .0 has an instance command: after a failed fresh 0.8.0 post-check, the 0.8.1 start replays 0.7.0 and runs the .0 command after the migrations (no 65)', async () => {
    const probe08: UpgradeCommand = { name: 'Probe08', timestamp: 1786995200001, run: async () => undefined };
    seedFailedMigrations('0.8.0');
    const lines: string[] = [];
    const r = new UpgradeRun({
      codeVersion: '0.8.1',
      previousVersions: PREVIOUS_081,
      upgradeFrom: { '0.7.0': ['0.6.0'], '0.8.0': ['0.7.0'] },
      freshInstallFloor: null, // H140: the pre-floor replay model (see run() above)
      force: false,
      log: (l) => lines.push(l),
      registry: { '0-7': [cutover], '0-8': [probe08] },
      workspaceRegistry: {},
      host: {} as never,
    });
    await start(r, false);
    expect(r.report.decision).toBe('continue');
    expect(lines.filter((l) => l.startsWith('upgrade fresh-install decision:'))).toEqual(['upgrade fresh-install decision: fresh-replay; earlier release(s) with instance commands: 0.7.0']);
    const names = mockLedger.map((x) => `${x.name}:${x.status}`);
    expect(names).toContain(`${commandStepName('0.8.0', probe08)}:completed`);
    expect(names.indexOf(`${CUTOVER}:completed`)).toBeLessThan(names.indexOf(`${commandStepName('0.8.0', probe08)}:completed`));
    expect(names[names.length - 1]).toBe(`${migrationsStepName('0.8.1')}:completed`);
  });

  it('R2: a completed 0.8.0 line without 0.7.0 (a --force history) WARNs on every 0.8.1 start, naming every missing step', async () => {
    mockState.ledgerExists = true;
    mockLedger.push({ name: migrationsStepName('0.8.0'), status: 'completed', attempt: 1, v: '0.8.0', forced: true });
    for (let i = 0; i < 2; i++) {
      const lines: string[] = [];
      await start(run('0.8.1', lines, PREVIOUS_081), false);
      expect(lines.filter((l) => /fresh-install/.test(l))).toEqual([WARN_070]);
    }
    expect(mockLedger.some((x) => x.name === CUTOVER)).toBe(false);
  });

  it('R3: a POPULATED database with a forced failed 0.8.0 attempt and no 0.7.0 row proceeds under --force exactly as after a forced success, with the WARNING', async () => {
    seedFailedMigrations('0.8.0', true);
    before = { ...EMPTY, organisationBytes: 8192 };
    after = before;
    const lines: string[] = [];
    const r = run('0.8.0', lines, PREVIOUS_080, true);
    await start(r, false);
    expect(r.report.decision).toBe('forced');
    expect(lines.filter((l) => /fresh-install/.test(l))).toEqual([WARN_070]);
    expect(mockLedger.map((x) => `${x.name}:${x.status}`)).toEqual([`${migrationsStepName('0.8.0')}:failed`, `${migrationsStepName('0.8.0')}:completed`]);
    // Ruling 2 still holds: the same logbook on a FRESH database is refused (65).
    mockLedger.length = 0;
    seedFailedMigrations('0.8.0', true);
    before = EMPTY;
    after = EMPTY;
    applied = false;
    const error = await run('0.8.0', [], PREVIOUS_080, true).beforeApply(session, { fresh: true, attribution: null, unrestrictedTarget: false }).then(() => null, (e: unknown) => e);
    expect(error).toMatchObject({ name: 'FreshInstallReplayRefusedError', decision: 'refused-prior-upgrade-rows' });
  });

  describe('FR-8 (lead ruling on #353): the API start after a migrations-only deploy-prepare run on an empty database', () => {
    const MIGRATIONS_ONLY = 'upgrade 0.8.0: every migration was applied by a migrations-only step (state CURRENT, no logbook row, the fresh-install proof holds): a fresh install';
    /** deploy-prepare applied every migration (core.upgrade_migration exists) and wrote no logbook row; nothing is pending. */
    const chainOnly = () => {
      mockState.ledgerExists = true;
    };
    const startCurrent = async (r: UpgradeRun, unrestrictedTarget: boolean) => {
      await r.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget, chainCurrent: true });
      await r.afterApply(session);
    };
    const refusal = (r: UpgradeRun, unrestrictedTarget: boolean, chainCurrent: boolean) =>
      r.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget, chainCurrent }).then(() => null, (e: unknown) => e);

    it('is a fresh install on a production and on a test target: fresh-replay, 0.7.0 steps before the 0.8.0 migrations step', async () => {
      for (const unrestrictedTarget of [false, true]) {
        mockLedger.length = 0;
        chainOnly();
        const lines: string[] = [];
        const r = run('0.8.0', lines);
        await startCurrent(r, unrestrictedTarget);
        expect(r.report.decision).toBe('fresh');
        expect(lines.filter((l) => /fresh install|fresh-install/.test(l))).toEqual([
          MIGRATIONS_ONLY,
          'upgrade check (0.8.0): fresh: fresh install: no previous-version check',
          'upgrade fresh-install decision: fresh-replay; earlier release(s) with instance commands: 0.7.0',
          'upgrade 0.8.0: fresh install: replaying the instance commands of 0.7.0 first, each under its own step name',
        ]);
        expect(names()).toEqual([`${migrationsStepName('0.7.0')}:completed:0.8.0`, `${CUTOVER}:completed:0.8.0`, `${migrationsStepName('0.8.0')}:completed:0.8.0`]);
      }
    });

    it('without chainCurrent the same database is refused, 65 on production and refused-populated on a test target (the blocker it fixes)', async () => {
      chainOnly();
      expect(await refusal(run('0.8.0', []), false, false)).toMatchObject({ name: 'UpgradeVersionTooOldError' });
      expect(await refusal(run('0.8.0', []), true, false)).toMatchObject({ name: 'FreshInstallReplayRefusedError', decision: 'refused-populated' });
    });

    it('is NOT fresh when the database is populated, when the logbook has a workspace row, or when a proof table is absent', async () => {
      const cases: Array<() => void> = [
        () => (before = { ...EMPTY, userBytes: 8192 }),
        () => (before = { ...EMPTY, workspaceSchemas: 1 }),
        () => (mockState.workspaceRows = 1),
        () => (before = { ...EMPTY, platformAdminPresent: false }),
      ];
      for (const arrange of cases) {
        before = EMPTY;
        mockState.workspaceRows = 0;
        chainOnly();
        arrange();
        const lines: string[] = [];
        expect(await refusal(run('0.8.0', lines), false, true)).toMatchObject({ name: 'UpgradeVersionTooOldError' });
        expect(lines).not.toContain(MIGRATIONS_ONLY);
        const test: string[] = [];
        expect(await refusal(run('0.8.0', test), true, true)).toMatchObject({ name: 'FreshInstallReplayRefusedError' });
        expect(test).not.toContain(MIGRATIONS_ONLY);
        expect(mockLedger).toEqual([]);
      }
    });

    it('is NOT fresh once any instance row exists (a restart after the replay continues; nothing is replayed twice)', async () => {
      chainOnly();
      await startCurrent(run('0.8.0', []), false);
      const rows = names();
      const lines: string[] = [];
      const r = run('0.8.0', lines);
      await startCurrent(r, false);
      expect(r.report.decision).toBe('continue');
      expect(lines).not.toContain(MIGRATIONS_ONLY);
      expect(names()).toEqual(rows);
    });

    describe('D6 after deploy-prepare: migrationsOnlyFreshInstall is exactly this FR-8 decision (the identity auto-bind reads it)', () => {
      /** The API start's beforeApply on the CURRENT chain, then the auto-bind's question (after the migrations, before afterApply). */
      const askAfterCurrent = async (r: UpgradeRun, unrestrictedTarget = false) => {
        await r.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget, chainCurrent: true });
        applied = true;
        return r.migrationsOnlyFreshInstall(session);
      };

      it('true after deploy-prepare on an empty database, on a production and on a test target', async () => {
        for (const unrestrictedTarget of [false, true]) {
          mockLedger.length = 0;
          applied = false;
          chainOnly();
          const r = run('0.8.0', []);
          expect(await askAfterCurrent(r, unrestrictedTarget)).toBe(true);
          expect(r.report.decision).toBe('fresh');
        }
      });

      it('true for a code with nothing to replay too (the decision does not depend on an earlier release having commands)', async () => {
        chainOnly();
        const r = run('0.7.0', [], ['0.4.0', '0.5.0', '0.6.0']);
        expect(await askAfterCurrent(r, true)).toBe(true);
      });

      it('false for an ordinary fresh install (the classification decides that one), and before beforeApply ever ran', async () => {
        const r = run('0.8.0', []);
        expect(await r.migrationsOnlyFreshInstall(session)).toBe(false);
        await r.beforeApply(session, { fresh: true, attribution: null, unrestrictedTarget: false });
        expect(r.report.decision).toBe('fresh');
        expect(await r.migrationsOnlyFreshInstall(session)).toBe(false);
      });

      it('false without chainCurrent (not a CURRENT chain): the start is refused or continues, never this path', async () => {
        chainOnly();
        const r = run('0.7.0', [], ['0.4.0', '0.5.0', '0.6.0']);
        await r.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget: true, chainCurrent: false });
        expect(r.report.decision).not.toBe('fresh');
        expect(await r.migrationsOnlyFreshInstall(session)).toBe(false);
      });

      it('false on a populated database, with a workspace logbook row, with an absent proof table, or with any instance row', async () => {
        const cases: Array<() => void> = [
          () => (before = { ...EMPTY, userBytes: 8192 }),
          () => (before = { ...EMPTY, organisationBytes: 8192 }),
          () => (before = { ...EMPTY, workspaceSchemas: 1 }),
          () => (mockState.workspaceRows = 1),
          () => (before = { ...EMPTY, platformAdminPresent: false }),
          () => seedFailedMigrations('0.7.0'),
        ];
        for (const arrange of cases) {
          mockLedger.length = 0;
          before = EMPTY;
          mockState.workspaceRows = 0;
          applied = false;
          chainOnly();
          arrange();
          // A code with nothing to replay on a test target: beforeApply does not refuse, so only the decision is under test.
          const r = run('0.7.0', [], ['0.4.0', '0.5.0', '0.6.0']);
          await r.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget: true, chainCurrent: true }).catch(() => undefined);
          applied = true;
          expect(await r.migrationsOnlyFreshInstall(session)).toBe(false);
        }
      });

      it('false on the restart after the first start (instance rows exist: decision continue)', async () => {
        chainOnly();
        await startCurrent(run('0.8.0', []), false);
        const r = run('0.8.0', []);
        expect(await askAfterCurrent(r)).toBe(false);
        expect(r.report.decision).toBe('continue');
      });

      it('re-checked at bind time: a proof table written after beforeApply turns it false (logged); an unreadable row throws (68)', async () => {
        chainOnly();
        after = { ...EMPTY, platformAdminBytes: 8192 };
        const lines: string[] = [];
        expect(await askAfterCurrent(run('0.8.0', lines))).toBe(false);
        expect(lines.some((l) => l.includes('the migrations-only fresh-install proof no longer holds') && l.includes('core.platform_admin'))).toBe(true);
        after = EMPTY;
        mockLedger.length = 0;
        applied = false;
        const r = run('0.8.0', []);
        await r.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget: false, chainCurrent: true });
        evidenceMissing = true;
        await expect(r.migrationsOnlyFreshInstall(session)).rejects.toBeInstanceOf(FreshInstallReplayPostCheckError);
      });
    });
  });
});
