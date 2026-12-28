/**
 * H140 / BUG-045 (owner decision 2026-12-27 22:55): FRESH INSTALL ONLY. Release 0.8.0 is the fresh-install floor: it installs
 * on an empty database, or continues a database a release at or after the floor installed, and refuses anything older with
 * exactly "fresh install required; restore your backup into a separate database if you need old data" (exit 65, nothing
 * applied, --force does not skip it).
 *
 * Abuse cases (CLAUDE.md testing floor): a 0.6.0-shaped database is refused at both layers (the locked runner's
 * assertFreshInstallFloor and the upgrade logbook check), under --force too, and the start writes nothing; a fresh install,
 * and a repeated start of a database 0.8.0 installed, go on. The real-database half is
 * src/__tests__/integration/fresh-install-floor.integration.spec.ts.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { STARTUP_EXIT_CODES } from '../../../database/owner-login/runtime-db-config';
import { outcomeOf } from '../../../database/typeorm/scripts/migrate/owner-login/migrate-on-start';
import { deployPrepareFailureExitCode } from '../../../database/typeorm/scripts/deploy-prepare';
import { FreshInstallFloorOptOutError, resolveFreshInstallFloor } from '../../../database/typeorm/scripts/migrate/locked-migration-runner';
import { setupDbExitCode } from '../../../database/typeorm/scripts/setup-db';
import type { UpgradeSession } from './upgrade-migration.service';
import { UpgradeRun } from './upgrade-runner';
import { decideUpgradeStart, UpgradeStartFacts, UpgradeVersionTooOldError } from './upgrade-version-check';
import {
  AppVersionError,
  assertFreshInstallFloor,
  assertUpgradeFromList,
  CREWFLOW_PREVIOUS_VERSIONS,
  CREWFLOW_UPGRADE_FROM_VERSIONS,
  FRESH_INSTALL_FLOOR_VERSION,
  FRESH_INSTALL_REQUIRED_MESSAGE,
  FreshInstallRequiredError,
  readAppVersion,
  upgradeFromVersions,
  versionsBelowFloor,
} from './upgrade-version';

/** The in-memory logbook (core.upgrade_migration stand-in) and every write the runner would make. */
interface MockRow {
  name: string;
  status: 'completed' | 'failed';
  attempt: number;
  v: string;
  forced: boolean;
  initial: boolean;
}
const mockLedger: MockRow[] = [];
const writes: string[] = [];

jest.mock('./upgrade-migration.service', () => {
  const actual = jest.requireActual('./upgrade-migration.service');
  const last = (name: string) => mockLedger.filter((r) => r.name === name).sort((a, b) => b.attempt - a.attempt)[0];
  return {
    ...actual,
    withUpgradeScope: async (_s: unknown, _scope: string, fn: (q: unknown) => Promise<unknown>) => fn(async () => []),
    upgradeLedgerExists: async () => true,
    hasInstanceRows: async () => mockLedger.length > 0,
    instanceVersions: async () => [...new Set(mockLedger.map((r) => r.v))],
    unforcedInstanceVersions: async () => [...new Set(mockLedger.filter((r) => !r.forced && !r.initial).map((r) => r.v))],
    versionStartedUnforced: async (_q: unknown, version: string) => mockLedger.some((r) => r.v === version && !r.forced && !r.initial),
    isLastAttemptCompleted: async (_q: unknown, input: { name: string }) => last(input.name)?.status === 'completed',
    lastInstanceAttemptExecutedBy: async (_q: unknown, name: string) => last(name)?.v ?? null,
    upgradeRowCounts: async () => ({ instance: mockLedger.length, workspace: 0, ownFailedMigrations: 0, ownMigrations: 0, ownCompletedMigrations: 0 }),
    anyForcedInstanceAttempt: async () => false,
    markAsInstanceInitial: async () => {
      writes.push('markAsInstanceInitial');
      return false;
    },
    recordUpgradeMigration: async (_q: unknown, input: { name: string }) => {
      writes.push(`recordUpgradeMigration ${input.name}`);
      return 1;
    },
  };
});

/** Every statement the runner sends on the session itself (the logbook helpers above are mocked). */
const statements: string[] = [];
const session = {
  upgradeSession: true,
  query: async (sql: string) => {
    statements.push(sql);
    return /track_counts/.test(sql) ? [{ track_counts: 'on' }] : [];
  },
} as unknown as UpgradeSession;
const WRITE = /^\s*(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY)\b/i;

/** A 0.6.0-shaped logbook: the R254 adoption's is_initial row (0.4.0) and 0.6.0's completed migrations step. */
const seed060 = () => {
  mockLedger.length = 0;
  mockLedger.push({ name: '0.4.0_TypeOrmMigrations', status: 'completed', attempt: 1, v: '0.4.0', forced: false, initial: true });
  mockLedger.push({ name: '0.6.0_TypeOrmMigrations', status: 'completed', attempt: 1, v: '0.6.0', forced: false, initial: false });
};

const facts = (over: Partial<UpgradeStartFacts>): UpgradeStartFacts => ({
  codeVersion: FRESH_INSTALL_FLOOR_VERSION,
  fresh: false,
  force: false,
  ledgerExists: true,
  hasInstanceRows: true,
  complete: {},
  newerVersions: [],
  instanceVersions: [],
  attribution: null,
  unrestrictedTarget: false,
  ...over,
});
const thrown = (fn: () => unknown): Error | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return e as Error;
  }
};

beforeEach(() => {
  mockLedger.length = 0;
  writes.length = 0;
  statements.length = 0;
});

describe('H140: the shipped floor', () => {
  it('0.8.0 is the floor, the message is exactly the owner text, and the published numbering is unchanged (append only)', () => {
    expect(FRESH_INSTALL_FLOOR_VERSION).toBe('0.8.0');
    expect(readAppVersion({})).toBe(FRESH_INSTALL_FLOOR_VERSION);
    expect(FRESH_INSTALL_REQUIRED_MESSAGE).toBe('fresh install required; restore your backup into a separate database if you need old data');
    expect(CREWFLOW_PREVIOUS_VERSIONS).toEqual(['0.4.0', '0.5.0', '0.6.0', '0.7.0']);
    expect(CREWFLOW_UPGRADE_FROM_VERSIONS['0.8.0']).toEqual([]);
    expect(upgradeFromVersions('0.8.0')).toEqual([]);
    expect(new FreshInstallRequiredError('x').message).toBe(FRESH_INSTALL_REQUIRED_MESSAGE);
  });

  it('the refusal is outcome `behind`, exit 65 (start and release step)', () => {
    const error = new FreshInstallRequiredError('detail');
    expect(outcomeOf(error)).toBe('behind');
    expect(STARTUP_EXIT_CODES[outcomeOf(error)]).toBe(65);
    expect(deployPrepareFailureExitCode(error)).toBe(65);
  });

  it('the floor list cannot be reopened, and a later release cannot list a version older than the floor (config, 64)', () => {
    const before = [...CREWFLOW_PREVIOUS_VERSIONS];
    expect(() => assertUpgradeFromList('0.8.0', ['0.7.0'], before)).toThrow(/fresh-install floor: it upgrades from nothing/);
    expect(() => assertUpgradeFromList('0.8.0', undefined, before)).toThrow(/needs an explicit empty list/);
    expect(() => assertUpgradeFromList('0.8.0', [], before)).not.toThrow();
    const at090 = [...before, '0.8.0'];
    expect(() => assertUpgradeFromList('0.9.0', ['0.7.0'], at090)).toThrow(AppVersionError);
    expect(() => assertUpgradeFromList('0.9.0', ['0.7.0'], at090)).toThrow(/older than the fresh-install floor 0\.8\.0/);
    expect(() => assertUpgradeFromList('0.9.0', ['0.8.0'], at090)).not.toThrow();
    expect(() => assertUpgradeFromList('0.9.0', [], at090)).toThrow(/is missing/);
    // A patch of the floor line upgrades from the floor (a version published from now on).
    expect(upgradeFromVersions('0.8.1', at090)).toEqual(['0.8.0']);
    // The pre-floor releases keep their published lists (history, not reopened by this change).
    expect(upgradeFromVersions('0.7.0', ['0.4.0', '0.5.0', '0.6.0'])).toEqual(['0.6.0']);
  });

  it('versionsBelowFloor fails closed on a value that is not a version', () => {
    expect(versionsBelowFloor(['0.8.0', '0.6.0', '0.4.0', '0.6.0', '0.9.1'], '0.8.0')).toEqual(['0.4.0', '0.6.0']);
    expect(versionsBelowFloor(['garbage'], '0.8.0')).toEqual(['"garbage"']);
  });
});

describe('H140 abuse: the locked runner rule (assertFreshInstallFloor), every owner-login start / release step / dry run', () => {
  // Review-591 L-1, option (3): the rule takes no target, so local / test has no exemption.
  const base = { codeVersion: '0.8.0', instanceVersions: [] as string[], fresh: false, pending: 3 };
  const refusal = (over: Partial<typeof base>) => thrown(() => assertFreshInstallFloor({ ...base, ...over }));

  it('a 0.6.0 logbook is refused in EVERY target, with or without pending migrations, fresh proof or not', () => {
    for (const over of [{}, { pending: 0 }, { fresh: true }, { instanceVersions: ['0.6.0', '0.8.0'] }]) {
      const error = refusal({ instanceVersions: ['0.4.0', '0.6.0'], ...over });
      expect(error).toBeInstanceOf(FreshInstallRequiredError);
      expect(error!.message).toBe(FRESH_INSTALL_REQUIRED_MESSAGE);
      expect((error as FreshInstallRequiredError).detail).toMatch(/rows written by (0\.4\.0, )?0\.6\.0, older than the fresh-install floor 0\.8\.0/);
    }
  });

  it('every target, local / test included (review-591 L-1 (3)): a pre-logbook history with migrations pending is refused (R254 / R256 / a 0.6.0 that never recorded a row)', () => {
    expect(refusal({})).toBeInstanceOf(FreshInstallRequiredError);
    expect((refusal({}) as FreshInstallRequiredError).detail).toMatch(/no upgrade logbook row of 0\.8\.0 or later/);
    // Lead B (2026-12-28): this exact case names the release-step setting as a possible cause (a setting name, no value or secret).
    const detail = (refusal({}) as FreshInstallRequiredError).detail;
    expect(detail).toMatch(/CREWFLOW_MIGRATE_ON_START=false, which record no logbook row/);
    // Re-review L-1: the hint names the only working remedy (on for the first start, before any data) and promises no fix for a
    // database that already holds data (layer 2's FR-8 needs empty tenant tables, so such a start is refused too).
    expect(detail).toMatch(/must be on for the first start right after a fresh install, before any data exists/);
    expect(detail).toMatch(/once data exists there is no supported path yet/);
    expect(detail).not.toMatch(/nothing pending, before the next release step/);
    expect(detail).not.toMatch(/postgres|:\/\/|password/i);
    // ...and only this case: the older-rows refusal does not carry it.
    expect((refusal({ instanceVersions: ['0.6.0'] }) as FreshInstallRequiredError).detail).not.toMatch(/CREWFLOW_MIGRATE_ON_START/);
  });

  it('allowed: a fresh install, nothing pending, a database 0.8.0 installed, an older code version', () => {
    expect(refusal({ fresh: true })).toBeNull();
    expect(refusal({ pending: 0 })).toBeNull();
    expect(refusal({ instanceVersions: ['0.8.0'] })).toBeNull();
    expect(refusal({ instanceVersions: ['0.8.0', '0.8.1'], codeVersion: '0.9.0' })).toBeNull();
    expect(refusal({ codeVersion: '0.7.1', instanceVersions: ['0.6.0'] })).toBeNull();
    expect(thrown(() => assertFreshInstallFloor({ ...base, floor: null, instanceVersions: ['0.6.0'] }))).toBeNull();
  });

  it('migrate-on-start (start and dry run) and deploy-prepare pass the floor to the locked runner', () => {
    const src = (p: string) => readFileSync(join(__dirname, '../../../database/typeorm/scripts', p), 'utf8');
    const start = src('migrate/owner-login/migrate-on-start.ts');
    expect(start.match(/freshInstallFloor: \{ codeVersion \}/g)?.length).toBe(2);
    expect(src('deploy-prepare.ts')).toMatch(/freshInstallFloor: \{ codeVersion \}/);
    const runner = src('migrate/locked-migration-runner.ts');
    // Before the release floor and before anything is applied.
    expect(runner.indexOf('assertFreshInstallFloor({')).toBeGreaterThan(0);
    expect(runner.indexOf('assertFreshInstallFloor({')).toBeLessThan(runner.indexOf('const floor = assertSupportedUpgradeStart({'));
    expect(runner.indexOf('assertFreshInstallFloor({')).toBeLessThan(runner.indexOf('runOwnerLoginBootstrap(query'));
    // B3 review-591 M-1 (fix (a)): ONE floor helper, called on BOTH login branches: the owner login before the release floor,
    // the legacy CF-41 login before N1, so a legacy-login deploy-prepare or setup-db is refused too.
    expect(runner.match(/assertFreshInstallFloor\(\{/g)?.length).toBe(1);
    expect(runner.match(/await enforceFreshInstallFloor\(classification, proof\);/g)?.length).toBe(2);
    const LEGACY = '} else {\n      // Review-591 M-1, fix (a)';
    const owner = runner.slice(runner.indexOf('if (ownerLogin) {\n      // Classify first'), runner.indexOf(LEGACY));
    const legacy = runner.slice(runner.indexOf(LEGACY), runner.indexOf('const facts = await readMigrationIdentityFacts('));
    expect(owner.indexOf('await enforceFreshInstallFloor(classification, proof);')).toBeGreaterThan(0);
    expect(owner.indexOf('await enforceFreshInstallFloor(classification, proof);')).toBeLessThan(owner.indexOf('assertSupportedUpgradeStart('));
    expect(legacy.indexOf('await enforceFreshInstallFloor(classification, proof);')).toBeGreaterThan(0);
    expect(legacy.indexOf('await enforceFreshInstallFloor(classification, proof);')).toBeLessThan(legacy.indexOf('assertProductionMigrationApproval('));
  });

  it('review-591 M-1: the floor is DEFAULT ON in the locked runner; only a spec (NODE_ENV=test) can turn it off', () => {
    // Omitted (setup-db, `migration:run`, the lifecycle check): this code's release version.
    expect(resolveFreshInstallFloor(undefined, { NODE_ENV: 'production' })).toEqual({ codeVersion: '0.8.0' });
    expect(resolveFreshInstallFloor(undefined, {})).toEqual({ codeVersion: '0.8.0' });
    expect(resolveFreshInstallFloor({ codeVersion: '0.8.0' }, { NODE_ENV: 'production' })).toEqual({ codeVersion: '0.8.0' });
    // An opt-out outside a spec refuses (fail closed), whatever NODE_ENV says other than 'test'.
    for (const env of [{}, { NODE_ENV: 'production' }, { NODE_ENV: 'development' }, { NODE_ENV: 'TEST' }]) {
      expect(() => resolveFreshInstallFloor(null, env)).toThrow(FreshInstallFloorOptOutError);
      expect(() => resolveFreshInstallFloor({ codeVersion: '0.8.0', floor: null }, env)).toThrow(FreshInstallFloorOptOutError);
    }
    expect(resolveFreshInstallFloor(null, { NODE_ENV: 'test' })).toBeNull();
    // An unverifiable code version refuses rather than skipping the floor.
    expect(() => resolveFreshInstallFloor(undefined, { CREWFLOW_APP_VERSION: '0.6.0' })).toThrow(/differs from this code's release version/);
    // setup-db exits 65 on the refusal, like migrate-on-start and deploy-prepare.
    expect(setupDbExitCode(new FreshInstallRequiredError('x'))).toBe(STARTUP_EXIT_CODES.behind);
    expect(setupDbExitCode(new Error('other'))).toBe(1);
  });

  it('re-review L-2 (a): EVERY place that can apply migrations (runMigrations( / executePendingMigrations( / runLockedMigrations) is reviewed here', () => {
    const SRC = join(__dirname, '../../..');
    const WORKER_SRC = join(SRC, '..', '..', 'rab-worker', 'src');
    const walk = (dir: string): string[] => {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return [];
      }
      return names.flatMap((name) => {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) return name === 'node_modules' || name === 'dist' ? [] : walk(p);
        return name.endsWith('.ts') ? [p] : [];
      });
    };
    const APPLIER = /\brunMigrations\(|\bexecutePendingMigrations\(|\brunLockedMigrations\b/;
    const found = [
      ...walk(SRC).map((f) => relative(SRC, f).replace(/\\/g, '/')),
      ...walk(WORKER_SRC).map((f) => `rab-worker/${relative(WORKER_SRC, f).replace(/\\/g, '/')}`),
    ]
      .filter((rel) => !rel.endsWith('.spec.ts') && !rel.includes('__tests__/'))
      .filter((rel) => APPLIER.test(readFileSync(rel.startsWith('rab-worker/') ? join(WORKER_SRC, rel.slice('rab-worker/'.length)) : join(SRC, rel), 'utf8')))
      .sort();
    // Each one with the reason it is (or is not) behind the fresh-install floor. A new applier fails here until reviewed.
    const REVIEWED: Record<string, string> = {
      // Behind the floor (the locked runner's default, or an explicit code version).
      'database/typeorm/scripts/deploy-prepare.ts': 'floor: passes its code version to the locked runner',
      'database/typeorm/scripts/setup-db.ts': 'floor: the runner default, on the owner AND the legacy login (B3 review-591 M-1)',
      'database/typeorm/scripts/migrate/owner-login/migrate-on-start.ts': 'floor: passes its code version (start and dry run)',
      'database/typeorm/scripts/migrate/locked-migration-runner.ts': 'the runner: floor on both login branches before executePendingMigrations (B3 review-591 M-1)',
      'database/typeorm/scripts/migrate/owner-login/owner-login-chain.ts': 'called only by the locked runner, after the floor',
      // Floor-free on local / test only (THREAT-MODEL H140 residual, re-review L-2); refused on staging / production by N1.
      'database/typeorm/core/core.datasource.ts': 'floor-free (i): GuardedMigrationDataSource.runMigrations (`typeorm migration:run`, the CI database builds)',
      // CI harnesses on disposable clusters (never a deployment).
      'database/typeorm/scripts/migration-security-check.ts': 'harness: builds the CI test databases through GuardedMigrationDataSource, phase by phase',
      'database/typeorm/scripts/migrate/owner-login/owner-login-lifecycle-check.ts': 'harness: reference / partial builds through the runner (default floor) and the separated-layout build through GuardedMigrationDataSource',
    };
    expect(found).toEqual(Object.keys(REVIEWED).sort());
    // The chain is reached only from the runner (after the floor), never directly.
    const chainCallers = found.filter((rel) => readFileSync(join(SRC, rel), 'utf8').includes('runOwnerLoginChain('));
    expect(chainCallers.sort()).toEqual(['database/typeorm/scripts/migrate/locked-migration-runner.ts', 'database/typeorm/scripts/migrate/owner-login/owner-login-chain.ts']);
  });

  it('review-591 M-1: EVERY non-spec caller of runLockedMigrations is listed here, and none can turn the floor off', () => {
    const SRC = join(__dirname, '../../..');
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) return name === 'node_modules' || name === 'dist' ? [] : walk(p);
        return name.endsWith('.ts') ? [p] : [];
      });
    const callers = walk(SRC)
      .map((f) => relative(SRC, f).replace(/\\/g, '/'))
      .filter((rel) => !rel.endsWith('.spec.ts') && !rel.includes('__tests__/'))
      .filter((rel) => /\brunLockedMigrations\b/.test(readFileSync(join(SRC, rel), 'utf8')))
      .sort();
    // A new caller fails this test until it is reviewed here. The runner's default puts the floor on for all of them.
    expect(callers).toEqual([
      'database/typeorm/scripts/deploy-prepare.ts',
      'database/typeorm/scripts/migrate/locked-migration-runner.ts',
      'database/typeorm/scripts/migrate/owner-login/migrate-on-start.ts',
      'database/typeorm/scripts/migrate/owner-login/owner-login-lifecycle-check.ts',
      'database/typeorm/scripts/setup-db.ts',
    ]);
    for (const rel of callers) {
      const text = readFileSync(join(SRC, rel), 'utf8');
      expect([rel, /freshInstallFloor:\s*(null|undefined)\b/.test(text)]).toEqual([rel, false]);
      expect([rel, /\bfloor:\s*null\b/.test(text)]).toEqual([rel, false]);
    }
    // setup-db passes no option (the default applies) and maps the refusal to 65.
    const setupDb = readFileSync(join(SRC, 'database/typeorm/scripts/setup-db.ts'), 'utf8');
    expect(setupDb).not.toMatch(/freshInstallFloor\s*:/);
    expect(setupDb).toMatch(/process\.exit\(setupDbExitCode\(error\)\)/);
    // The runner resolves the default before it connects and checks the resolved value, never the raw option.
    const runner = readFileSync(join(SRC, 'database/typeorm/scripts/migrate/locked-migration-runner.ts'), 'utf8');
    expect(runner).toMatch(/const freshInstallFloor = resolveFreshInstallFloor\(options\.freshInstallFloor, env\);/);
    expect(runner).not.toMatch(/if \(options\.freshInstallFloor\)/);
    // Re-review I-1: an opt-out also needs the server-side disposable-test-database marker and a non-production target.
    expect(runner).toMatch(/if \(freshInstallFloor === null \|\| freshInstallFloor\.floor === null\) \{[\s\S]{0,400}readDeploymentMarker\(query as never\);[\s\S]{0,120}if \(!disposableTestDatabase \|\| guarded\.target === 'production'\)/);
    expect(runner.indexOf('readDeploymentMarker(query as never)')).toBeLessThan(runner.indexOf('assertFreshInstallFloor({'));
    // Review-591 L-1 (3): the floor call carries no target (no local / test exemption).
    const call = runner.slice(runner.indexOf('assertFreshInstallFloor({'), runner.indexOf('});', runner.indexOf('assertFreshInstallFloor({')));
    expect(call).not.toMatch(/unrestrictedTarget|guarded\.target/);
    expect(runner.indexOf('resolveFreshInstallFloor(options.freshInstallFloor, env)')).toBeLessThan(runner.indexOf('dataSource.createQueryRunner()'));
  });
});

describe('H140 abuse: the upgrade logbook check (decideUpgradeStart) at 0.8.0 with the shipped lists', () => {
  it('a 0.6.0-shaped logbook is refused before every outcome: plain, --force, "fresh", rollback, completed', () => {
    const older = { instanceVersions: ['0.4.0', '0.6.0'], complete: { '0.6.0': true } };
    for (const over of [{}, { force: true }, { fresh: true }, { newerVersions: ['0.9.0'] }, { complete: { '0.8.0': true } }, { codeVersionStarted: true }]) {
      const error = thrown(() => decideUpgradeStart(facts({ ...older, ...over })));
      expect([JSON.stringify(over), error?.name, error?.message]).toEqual([JSON.stringify(over), 'FreshInstallRequiredError', FRESH_INSTALL_REQUIRED_MESSAGE]);
    }
  });

  it('nothing recorded: no adoption at the floor, --force does not skip it, and local / test is refused too (review-591 L-1 (3))', () => {
    const r256 = { kind: 'release' as const, release: 'R256', beyond: [], remaining: 9 };
    for (const unrestrictedTarget of [false, true]) {
      for (const over of [{ attribution: r256 }, { attribution: r256, force: true }, { attribution: null }, { attribution: { kind: 'older' as const, detail: 'x' }, force: true }]) {
        const error = thrown(() => decideUpgradeStart(facts({ ledgerExists: false, hasInstanceRows: false, unrestrictedTarget, ...over })));
        expect([unrestrictedTarget, error?.name, error?.message]).toEqual([unrestrictedTarget, 'FreshInstallRequiredError', FRESH_INSTALL_REQUIRED_MESSAGE]);
      }
    }
    // Moved, not removed: before (3) this asserted `unchecked` for local / test; the pre-floor model (floor null, specs only)
    // keeps that branch.
    expect(decideUpgradeStart(facts({ ledgerExists: false, hasInstanceRows: false, attribution: r256, unrestrictedTarget: true, freshInstallFloor: null, upgradeFrom: { '0.8.0': ['0.7.0'] } }))).toMatchObject({
      kind: 'unchecked',
    });
  });

  it('a fresh install, a repeated or resumed start of 0.8.0 go on; only forced 0.8.0 rows are refused unless --force', () => {
    expect(decideUpgradeStart(facts({ fresh: true, ledgerExists: false, hasInstanceRows: false }))).toMatchObject({ kind: 'fresh' });
    expect(decideUpgradeStart(facts({ instanceVersions: ['0.8.0'], complete: { '0.8.0': true } }))).toMatchObject({ kind: 'continue', from: '0.8.0' });
    expect(decideUpgradeStart(facts({ instanceVersions: ['0.8.0'], codeVersionStarted: true }))).toMatchObject({ kind: 'continue', from: '0.8.0' });
    expect(thrown(() => decideUpgradeStart(facts({ instanceVersions: ['0.8.0'] })))?.name).toBe('FreshInstallRequiredError');
    expect(decideUpgradeStart(facts({ instanceVersions: ['0.8.0'], force: true }))).toMatchObject({ kind: 'forced' });
  });

  it('the next release upgrades from the floor only (versions published from now on)', () => {
    const at090 = { codeVersion: '0.9.0', previousVersions: [...CREWFLOW_PREVIOUS_VERSIONS, '0.8.0'], upgradeFrom: { ...CREWFLOW_UPGRADE_FROM_VERSIONS, '0.9.0': ['0.8.0'] } };
    expect(decideUpgradeStart(facts({ ...at090, instanceVersions: ['0.8.0'], complete: { '0.8.0': true } }))).toMatchObject({ kind: 'continue', from: '0.8.0' });
    expect(thrown(() => decideUpgradeStart(facts({ ...at090, instanceVersions: ['0.6.0', '0.8.0'], complete: { '0.8.0': true } })))?.name).toBe('FreshInstallRequiredError');
    const notDone = thrown(() => decideUpgradeStart(facts({ ...at090, instanceVersions: ['0.8.0'] })));
    expect(notDone).toBeInstanceOf(UpgradeVersionTooOldError);
    expect(notDone?.name).toBe('UpgradeVersionTooOldError');
  });

  it('floor null (specs modelling the pre-floor mechanics only) keeps the earlier rule', () => {
    const error = thrown(() => decideUpgradeStart(facts({ freshInstallFloor: null, upgradeFrom: { '0.8.0': ['0.7.0'] }, instanceVersions: ['0.6.0'] })));
    expect(error?.name).toBe('UpgradeVersionTooOldError');
  });
});

describe('H140 abuse: UpgradeRun.beforeApply on a 0.6.0-shaped logbook writes nothing', () => {
  const run = (force: boolean, lines: string[]) =>
    new UpgradeRun({ codeVersion: '0.8.0', force, log: (l) => lines.push(l), registry: { '0-8': [] }, workspaceRegistry: {}, host: {} as never });

  it.each([false, true])('force=%s: refused with the exact message, the reason logged once, no logbook write, no write statement', async (force) => {
    seed060();
    const lines: string[] = [];
    const error = await run(force, lines)
      .beforeApply(session, { fresh: false, attribution: null, unrestrictedTarget: false })
      .then(() => null, (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(FreshInstallRequiredError);
    expect(error!.message).toBe(FRESH_INSTALL_REQUIRED_MESSAGE);
    expect(lines.filter((l) => /refused: the upgrade logbook holds rows written by 0\.4\.0, 0\.6\.0/.test(l))).toHaveLength(1);
    expect(writes).toEqual([]);
    expect(statements.filter((s) => WRITE.test(s))).toEqual([]);
    expect(mockLedger).toHaveLength(2);
  });

  it('a fresh install is not refused by the floor', async () => {
    const lines: string[] = [];
    const decision = await run(false, lines).beforeApply(session, { fresh: true, attribution: null, unrestrictedTarget: false });
    expect(decision).toMatchObject({ kind: 'fresh' });
  });
});
