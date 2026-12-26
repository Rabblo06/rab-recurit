/**
 * H83 (owner decision 2026-12-26 18:20): the PHASED start of 0.8.0 on a database that completed 0.6.0, over the never-published
 * 0.7.0 (upgrade-runner.ts decidePhased / phasedBoundary / betweenPhases, driven in the order locked-migration-runner.ts
 * phasedApply calls them: beforeApply, the migrations up to the boundary, betweenPhases, the remaining migrations,
 * afterApply). The logbook is an in-memory stand-in for core.upgrade_migration (the attempt rule of recordUpgradeMigration);
 * the workspace runner is a stand-in that records the options of each pass. The real-database version is
 * phased-upgrade.integration.spec.ts; the published-image walk is upgrade-with-data U1 (R254 -> 0.6.0 -> NEW).
 */
import { createHash } from 'node:crypto';

import type { ReleaseManifest } from '../../../database/typeorm/scripts/migrate/owner-login/release-floor';
import type { UpgradeCommand } from './upgrade-commands/upgrade-command';
import type { WorkspaceUpgradeCommand } from './upgrade-commands/workspace-upgrade-command';
import type { UpgradeSession } from './upgrade-migration.service';
import { MinorReleaseResumeFailedError, UpgradeRun } from './upgrade-runner';
import { commandStepName } from './upgrade-sequence';
import { AppVersionError } from './upgrade-version';
import { UpgradeVersionTooOldError } from './upgrade-version-check';

interface MockRow {
  name: string;
  workspaceId: string | null;
  status: 'completed' | 'failed';
  attempt: number;
  v: string;
  forced: boolean;
}
const mockLedger: MockRow[] = [];
/** Everything that happened, in order: logbook writes, commands, workspace passes, "migrations". */
const mockEvents: string[] = [];
/** Each workspace pass's options (throughVersion / keepBlocks) and the report the stand-in returns for it. */
const mockPasses: Array<{ throughVersion?: string; keepBlocks?: boolean; force: boolean }> = [];
let mockPassFailure: { through: string | undefined; workspaceId: string; step: string } | null = null;
const WS = 'ws-1';

jest.mock('./upgrade-migration.service', () => {
  const actual = jest.requireActual('./upgrade-migration.service');
  const last = (name: string, workspaceId: string | null = null) =>
    mockLedger.filter((r) => r.name === name && r.workspaceId === workspaceId).sort((a, b) => b.attempt - a.attempt)[0];
  return {
    ...actual,
    withUpgradeScope: async (_s: unknown, _scope: string, fn: (q: unknown) => Promise<unknown>) => fn(async () => []),
    upgradeLedgerExists: async () => true,
    hasInstanceRows: async () => mockLedger.some((r) => r.workspaceId === null),
    isLastAttemptCompleted: async (_q: unknown, input: { name: string; workspaceId: string | null }) => last(input.name, input.workspaceId)?.status === 'completed',
    instanceVersions: async () => [...new Set(mockLedger.filter((r) => r.workspaceId === null).map((r) => r.v))],
    versionStartedUnforced: async (_q: unknown, v: string) => mockLedger.some((r) => r.workspaceId === null && !r.forced && r.v === v),
    unforcedInstanceVersions: async () => [...new Set(mockLedger.filter((r) => r.workspaceId === null && !r.forced).map((r) => r.v))],
    lastInstanceAttemptExecutedBy: async (_q: unknown, name: string) => last(name)?.v ?? null,
    anyForcedInstanceAttempt: async (_q: unknown, name: string) => mockLedger.some((r) => r.name === name && r.workspaceId === null && r.forced),
    upgradeRowCounts: async () => ({ instance: mockLedger.filter((r) => r.workspaceId === null).length, workspace: 1, ownFailedMigrations: 0, ownMigrations: 0, ownCompletedMigrations: 0 }),
    markAsInstanceInitial: async () => false,
    getWorkspaceCursors: async () => {
      const mine = mockLedger.filter((r) => r.workspaceId === WS);
      const cursor = mine[mine.length - 1];
      return new Map(cursor ? [[WS, { name: cursor.name, status: cursor.status }]] : []);
    },
    recordUpgradeMigration: async (_q: unknown, input: { name: string; status: 'completed' | 'failed'; executedByVersion: string; forced: boolean }) => {
      const attempt = mockLedger.filter((r) => r.name === input.name && r.workspaceId === null).length + 1;
      mockLedger.push({ name: input.name, workspaceId: null, status: input.status, attempt, v: input.executedByVersion, forced: input.forced });
      mockEvents.push(`record ${input.name} ${input.status} by ${input.executedByVersion}${input.forced ? ' forced' : ''}`);
      return attempt;
    },
  };
});

jest.mock('./workspace-command-runner', () => {
  const actual = jest.requireActual('./workspace-command-runner');
  return {
    ...actual,
    listReadyWorkspaces: async () => [{ workspaceId: WS, organisationId: 'org-1', schemaName: 'workspace_x', moduleVersion: 22, blocked: false }],
    WorkspaceCommandRunner: class {
      constructor(private readonly o: { throughVersion?: string; keepBlocks?: boolean; force: boolean; codeVersion: string; workspaceRegistry: Record<string, readonly { name: string; timestamp: number }[]> }) {}
      async run() {
        const through = this.o.throughVersion;
        mockPasses.push({ throughVersion: through, keepBlocks: this.o.keepBlocks, force: this.o.force });
        mockEvents.push(`workspace pass ${through ?? 'all'}`);
        if (mockPassFailure && mockPassFailure.through === through) {
          const outcome = { workspaceId: mockPassFailure.workspaceId, status: 'failed', step: mockPassFailure.step, errorClass: 'ProbeFailure', attempt: 1, completed: [], blocked: true };
          return { outcomes: [outcome], failures: [outcome], blockChanged: true };
        }
        // Record the workspace steps the pass covers as completed for WS (as the real runner does, executed_by = the code).
        const keys = Object.keys(this.o.workspaceRegistry).filter((k) => through === undefined || k <= `${through.split('.')[0]}-${through.split('.')[1]}`);
        const completed: string[] = [];
        for (const k of keys.sort()) {
          for (const c of this.o.workspaceRegistry[k]!) {
            const name = `0.${k.split('-')[1]}.0_${c.name}_${c.timestamp}`;
            if (mockLedger.some((r) => r.workspaceId === WS && r.name === name && r.status === 'completed')) continue;
            mockLedger.push({ name, workspaceId: WS, status: 'completed', attempt: 1, v: this.o.codeVersion, forced: this.o.force });
            mockEvents.push(`workspace ${name}`);
            completed.push(name);
          }
        }
        return { outcomes: [{ workspaceId: WS, status: completed.length ? 'upgraded' : 'up-to-date', completed, blocked: false }], failures: [], blockChanged: false };
      }
    },
  };
});

const ts = 1786995100000;
let cutoverResult: 'ok' | 'fail' | 'defer' = 'ok';
const cutover: UpgradeCommand = {
  name: 'ProbeHwsCutover',
  timestamp: ts + 1,
  run: async () => {
    mockEvents.push(`command ProbeHwsCutover ${cutoverResult}`);
    if (cutoverResult === 'fail') throw Object.assign(new Error('probe: no backup'), { name: 'ProbeNoBackup' });
    return cutoverResult === 'defer' ? { deferred: 'probe: time budget reached' } : undefined;
  },
};
const own080: UpgradeCommand = {
  name: 'ProbeOwn080',
  timestamp: ts + 2,
  run: async () => {
    mockEvents.push('command ProbeOwn080');
  },
};
const wsCommand = (name: string, t: number): WorkspaceUpgradeCommand => ({ kind: 'workspace', name, timestamp: t }) as unknown as WorkspaceUpgradeCommand;
const WS06 = wsCommand('ProbeLevel22', ts + 10);
const WS07 = wsCommand('ProbeLevels23To27', ts + 11);
const WS08 = wsCommand('ProbeLevel28', ts + 12);
const REGISTRY = { '0-7': [cutover], '0-8': [own080] };
const WS_REGISTRY = { '0-6': [WS06], '0-7': [WS07], '0-8': [WS08] };
const CUTOVER = commandStepName('0.7.0', cutover);
const OWN080 = commandStepName('0.8.0', own080);
const WS06_STEP = commandStepName('0.6.0', WS06);

/** A two-migration "0.7.0 manifest" and a code chain one migration longer (the 0.8.0 tail). */
const R7_NAMES = ['ProbeBase1786000000001', 'ProbeSeven1786000000002'];
const MANIFESTS: ReleaseManifest[] = [
  { id: 'RX', refs: [], count: 2, last: R7_NAMES[1]!, sha256: createHash('sha256').update(R7_NAMES.join('\n')).digest('hex'), names: R7_NAMES },
];
const CODE = [...R7_NAMES, 'ProbeEight1786000000003'];

const session = { upgradeSession: true, query: async () => [] } as unknown as UpgradeSession;
const run080 = (over: { force?: boolean; code?: readonly string[] } = {}) => {
  const lines: string[] = [];
  const run = new UpgradeRun({
    codeVersion: '0.8.0',
    previousVersions: ['0.4.0', '0.5.0', '0.6.0', '0.7.0'],
    upgradeFrom: { '0.8.0': ['0.6.0'] },
    unpublishedMinorReleases: ['0.7.0'],
    unpublishedManifests: { '0.7.0': 'RX' },
    releaseManifests: MANIFESTS,
    force: over.force === true,
    log: (l) => lines.push(l),
    registry: REGISTRY,
    workspaceRegistry: WS_REGISTRY,
    host: {} as never,
    flushBlockCache: async () => {
      mockEvents.push('flush block cache');
    },
  });
  return { run, lines, code: over.code ?? CODE };
};
const pendingOf = (code: readonly string[]) => code.filter((n) => !mockEvents.includes(`migration ${n}`) && !APPLIED_AT_START.includes(n));
let APPLIED_AT_START: string[] = [];

/**
 * The locked runner's order (locked-migration-runner.ts step 4 with phasedApply): beforeApply, then (when phased) the
 * migrations up to the boundary, betweenPhases, the rest; then afterApply. A throw from betweenPhases stops it there.
 */
async function start(r: ReturnType<typeof run080>): Promise<unknown> {
  const pendingBefore = pendingOf(r.code);
  // beforeApply runs before the runner's apply block: its refusals never reach onApplyFailure.
  try {
    await r.run.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget: false, pendingMigrations: pendingBefore, code: r.code });
  } catch (error) {
    return error;
  }
  try {
    const bound = r.run.phasedBoundary();
    const apply = (filter: (t: number) => boolean) => {
      for (const n of pendingOf(r.code)) if (filter(Number(n.slice(-13)))) mockEvents.push(`migration ${n}`);
    };
    if (bound !== null) {
      apply((t) => t <= bound);
      await r.run.betweenPhases(session);
    }
    apply(() => true);
    await r.run.afterApply(session);
    return null;
  } catch (error) {
    await r.run.onApplyFailure(session, error);
    return error;
  }
}

/** A database that completed 0.6.0 (instance + its workspace step) and has R7_NAMES[0] applied: a 0.6.0-shaped history. */
function seed060(): void {
  mockLedger.length = 0;
  mockEvents.length = 0;
  mockPasses.length = 0;
  mockPassFailure = null;
  cutoverResult = 'ok';
  APPLIED_AT_START = [R7_NAMES[0]!];
  mockLedger.push({ name: '0.6.0_TypeOrmMigrations', workspaceId: null, status: 'completed', attempt: 1, v: '0.6.0', forced: false });
  mockLedger.push({ name: WS06_STEP, workspaceId: WS, status: 'completed', attempt: 1, v: '0.6.0', forced: false });
}

describe('H83: the phased 0.8.0 start on a 0.6.0 database', () => {
  beforeEach(seed060);

  it('runs exactly: migrations up to 0.7.0s boundary -> 0.7.0 instance steps -> 0.7.0 workspace steps (through 0.7.0) -> the rest -> 0.8.0 steps', async () => {
    const r = run080();
    expect(await start(r)).toBeNull();
    expect(r.run.report.decision).toBe('continue');
    expect(mockEvents).toEqual([
      'migration ProbeSeven1786000000002',
      'record 0.7.0_TypeOrmMigrations completed by 0.8.0',
      'command ProbeHwsCutover ok',
      `record ${CUTOVER} completed by 0.8.0`,
      'workspace pass 0.7.0',
      `workspace ${commandStepName('0.7.0', WS07)}`,
      'migration ProbeEight1786000000003',
      'record 0.8.0_TypeOrmMigrations completed by 0.8.0',
      'command ProbeOwn080',
      `record ${OWN080} completed by 0.8.0`,
      'workspace pass all',
      `workspace ${commandStepName('0.8.0', WS08)}`,
    ]);
    // The 0.7.0 pass is cut at 0.7.0 and keeps blocks; the code's own pass is the ordinary one.
    expect(mockPasses).toEqual([
      { throughVersion: '0.7.0', keepBlocks: true, force: false },
      { throughVersion: undefined, keepBlocks: undefined, force: false },
    ]);
    expect(r.run.report.phased).toMatchObject({ minor: '0.7.0', manifest: 'RX', upToTimestamp: 1786000000002, between: 'done' });
    expect(r.lines.some((l) => /phased start over the never-published 0\.7\.0: migrations up to ProbeSeven1786000000002 \(RX\)/.test(l))).toBe(true);
    // A further start is an ordinary one: 0.7.0 is complete now, nothing runs again.
    mockEvents.length = 0;
    APPLIED_AT_START = [...CODE];
    const again = run080();
    expect(await start(again)).toBeNull();
    expect(again.run.phasedBoundary()).toBeNull();
    expect(again.run.report.phased).toBeNull();
    expect(mockEvents).toEqual(['workspace pass all']);
  });

  it('a crash after phase 1 (the bounded migrations applied, nothing recorded) resumes at the 0.7.0 steps', async () => {
    APPLIED_AT_START = [...R7_NAMES]; // phase 1 done by the crashed start
    const r = run080();
    expect(await start(r)).toBeNull();
    expect(mockEvents.slice(0, 3)).toEqual(['record 0.7.0_TypeOrmMigrations completed by 0.8.0', 'command ProbeHwsCutover ok', `record ${CUTOVER} completed by 0.8.0`]);
    expect(mockEvents.indexOf('migration ProbeEight1786000000003')).toBeGreaterThan(mockEvents.indexOf('workspace pass 0.7.0'));
  });

  it('the cutover FAILS: refused 66 (MinorReleaseResumeFailedError), the rest NOT applied, no 0.8.0 row; the next start resumes at the cutover', async () => {
    cutoverResult = 'fail';
    const r = run080();
    const error = await start(r);
    expect(error).toBeInstanceOf(MinorReleaseResumeFailedError);
    expect(error).toMatchObject({ step: CUTOVER, attempt: 1, deferred: false });
    expect((error as Error).message).toMatch(/the migrations after ProbeSeven1786000000002 were NOT applied/);
    expect(mockEvents).not.toContain('migration ProbeEight1786000000003');
    expect(mockEvents).not.toContain('workspace pass 0.7.0');
    // onApplyFailure writes nothing for it (the failed step is recorded under its own name), and no 0.8.0 step row exists.
    expect(mockLedger.filter((x) => x.name.startsWith('0.8.0_'))).toEqual([]);
    expect(mockLedger.find((x) => x.name === CUTOVER)).toMatchObject({ status: 'failed', attempt: 1, v: '0.8.0' });
    expect(r.run.report.phased).toMatchObject({ between: 'stopped' });

    // Crash-resume after phase 2's failure: 0.7.0's migrations step is already completed (not written again), the cutover
    // runs again (attempt 2), then everything else in order.
    cutoverResult = 'ok';
    mockEvents.length = 0;
    APPLIED_AT_START = [...R7_NAMES];
    const next = run080();
    expect(await start(next)).toBeNull();
    expect(mockEvents[0]).toBe('command ProbeHwsCutover ok');
    expect(mockLedger.filter((x) => x.name === CUTOVER).map((x) => [x.attempt, x.status])).toEqual([
      [1, 'failed'],
      [2, 'completed'],
    ]);
    expect(mockLedger.filter((x) => x.name === '0.7.0_TypeOrmMigrations')).toHaveLength(1);
    expect(mockEvents.indexOf('migration ProbeEight1786000000003')).toBeGreaterThan(mockEvents.indexOf('workspace pass 0.7.0'));
  });

  it('a cutover failure stops the start under --force too (applying the rest would make the cutover impossible)', async () => {
    cutoverResult = 'fail';
    const r = run080({ force: true });
    const error = await start(r);
    expect(error).toBeInstanceOf(MinorReleaseResumeFailedError);
    expect((error as Error).message).toMatch(/also under --force: the cutover cannot run after them/);
    expect(mockEvents).not.toContain('migration ProbeEight1786000000003');
    expect(mockLedger.find((x) => x.name === CUTOVER)).toMatchObject({ status: 'failed', forced: true });
  });

  it('the cutover DEFERS: refused 66 flagged deferred, nothing recorded for it, the rest NOT applied', async () => {
    cutoverResult = 'defer';
    const r = run080();
    const error = await start(r);
    expect(error).toBeInstanceOf(MinorReleaseResumeFailedError);
    expect(error).toMatchObject({ step: CUTOVER, attempt: null, deferred: true });
    expect(mockLedger.some((x) => x.name === CUTOVER)).toBe(false);
    expect(mockEvents).not.toContain('migration ProbeEight1786000000003');
  });

  it('a 0.7.0 WORKSPACE step fails: refused 66, the block cache is flushed, the rest NOT applied; the next start resumes the workspace pass', async () => {
    mockPassFailure = { through: '0.7.0', workspaceId: WS, step: commandStepName('0.7.0', WS07) };
    const r = run080();
    const error = await start(r);
    expect(error).toBeInstanceOf(MinorReleaseResumeFailedError);
    expect(error).toMatchObject({ step: commandStepName('0.7.0', WS07) });
    expect(mockEvents).toContain('flush block cache');
    expect(mockEvents).not.toContain('migration ProbeEight1786000000003');
    expect(r.run.report.phased?.workspaces).toMatchObject({ failures: 1, blocked: [WS] });
    // Next start: the cutover is complete, so only the 0.7.0 workspace pass runs before the rest.
    mockPassFailure = null;
    mockEvents.length = 0;
    APPLIED_AT_START = [...R7_NAMES];
    const next = run080();
    expect(await start(next)).toBeNull();
    expect(mockEvents.slice(0, 2)).toEqual(['workspace pass 0.7.0', `workspace ${commandStepName('0.7.0', WS07)}`]);
    expect(mockEvents).not.toContain('command ProbeHwsCutover ok');
  });

  it('0.7.0 already complete (a finished phased start): no phased boundary, an ordinary start', async () => {
    mockLedger.push({ name: '0.7.0_TypeOrmMigrations', workspaceId: null, status: 'completed', attempt: 1, v: '0.8.0', forced: false });
    mockLedger.push({ name: CUTOVER, workspaceId: null, status: 'completed', attempt: 1, v: '0.8.0', forced: false });
    mockLedger.push({ name: commandStepName('0.7.0', WS07), workspaceId: WS, status: 'completed', attempt: 1, v: '0.8.0', forced: false });
    const r = run080();
    expect(await start(r)).toBeNull();
    expect(r.run.phasedBoundary()).toBeNull();
    expect(mockPasses.map((p) => p.throughVersion)).toEqual([undefined]);
  });

  it('a row a 0.7.0 image wrote while 0.7.0 is incomplete refuses 65 before anything (no such database exists)', async () => {
    mockLedger.push({ name: '0.7.0_TypeOrmMigrations', workspaceId: null, status: 'completed', attempt: 1, v: '0.7.0', forced: false });
    const error = await start(run080());
    expect(error).toBeInstanceOf(UpgradeVersionTooOldError);
    expect(mockEvents).toEqual([]);
  });

  it("a boundary that is not exactly 0.7.0's manifest refuses (config 64) before anything", async () => {
    for (const code of [[R7_NAMES[0]!, 'Sneaky1786000000001', ...CODE.slice(1)], CODE.filter((n) => n !== R7_NAMES[1])]) {
      const error = await start(run080({ code }));
      expect(error).toBeInstanceOf(AppVersionError);
      expect((error as Error).message).toMatch(/is not a usable boundary/);
      expect(mockEvents).toEqual([]);
    }
  });

  it('betweenPhases without a pending phased start, or afterApply before it completed, fails closed', async () => {
    const r = run080();
    await expect(r.run.betweenPhases(session)).rejects.toThrow(/without a pending phased start/);
    await r.run.beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget: false, pendingMigrations: ['ProbeSeven1786000000002'], code: CODE });
    await expect(r.run.afterApply(session)).rejects.toThrow(/0\.7\.0's steps did not complete/);
  });
});

describe('H83: the shipped release history (real registries, pure)', () => {
  const { UPGRADE_COMMANDS, WORKSPACE_UPGRADE_COMMANDS } = jest.requireActual('./upgrade-commands/registry') as typeof import('./upgrade-commands/registry');
  const { workspaceRegistryThrough } = jest.requireActual('./workspace-command-runner') as typeof import('./workspace-command-runner');
  const { codeWorkspaceStructureLevel } = jest.requireActual('./workspace-structure-level') as typeof import('./workspace-structure-level');
  const seq = jest.requireActual('./upgrade-sequence') as typeof import('./upgrade-sequence');

  it("0.7.0's steps are the HWS cutover, then workspace levels 23-27; cut at 0.7.0 the target level is 27, the code's is above it", () => {
    expect(seq.instanceStepsForVersion('0.7.0', UPGRADE_COMMANDS)).toEqual(['0.7.0_TypeOrmMigrations', expect.stringMatching(/^0\.7\.0_HwsCutover_\d{13}$/)]);
    const ws07 = seq.workspaceCommandsForVersion('0.7.0', WORKSPACE_UPGRADE_COMMANDS);
    expect(ws07.map((c) => c.structure?.level)).toEqual([23, 24, 25, 26, 27]);
    const through = workspaceRegistryThrough(WORKSPACE_UPGRADE_COMMANDS, '0.7.0');
    expect(Object.keys(through).sort()).toEqual(['0-6', '0-7']);
    expect(codeWorkspaceStructureLevel(through)).toBe(27);
    expect(codeWorkspaceStructureLevel(WORKSPACE_UPGRADE_COMMANDS)).toBeGreaterThanOrEqual(28);
    // Level 28 (0.8.0's first structural step) expects 27: only a workspace that completed 0.7.0's levels can take it.
    expect(seq.workspaceCommandsForVersion('0.8.0', WORKSPACE_UPGRADE_COMMANDS).find((c) => c.structure)?.structure?.level).toBe(28);
  });

  it('the 0.6.0 -> 0.8.0 sequence over the real registries: 0.7.0 instance, 0.7.0 workspace (23-27), then 0.8.0', () => {
    const steps = seq.sequenceForVersions(['0.6.0', '0.7.0', '0.8.0'], UPGRADE_COMMANDS, WORKSPACE_UPGRADE_COMMANDS);
    const at = (pred: (s: (typeof steps)[number]) => boolean) => steps.findIndex(pred);
    const cutover = at((s) => /^0\.7\.0_HwsCutover_/.test(s.name));
    const firstWs07 = at((s) => s.version === '0.7.0' && s.kind === 'workspace');
    const lastWs07 = steps.length - 1 - [...steps].reverse().findIndex((s) => s.version === '0.7.0' && s.kind === 'workspace');
    const migrations080 = at((s) => s.name === '0.8.0_TypeOrmMigrations');
    const level28 = at((s) => s.command?.structure?.level === 28);
    expect(cutover).toBeGreaterThan(-1);
    expect(cutover).toBeLessThan(firstWs07);
    expect(lastWs07).toBeLessThan(migrations080);
    expect(migrations080).toBeLessThan(level28);
  });

  it('workspaceRegistryThrough keeps only bundles at or below the version and refuses a bad key', () => {
    expect(Object.keys(workspaceRegistryThrough({ '0-6': [], '0-7': [], '0-8': [], '0-10': [] }, '0.8.0')).sort()).toEqual(['0-6', '0-7', '0-8']);
    expect(Object.keys(workspaceRegistryThrough({ '0-6': [], '0-7': [] }, '0.6.0'))).toEqual(['0-6']);
    expect(() => workspaceRegistryThrough({ 'x-7': [] } as never, '0.7.0')).toThrow(/is not <major>-<minor>/);
  });
});
