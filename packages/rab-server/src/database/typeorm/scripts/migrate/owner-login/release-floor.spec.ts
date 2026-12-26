/**
 * Phase X U-1: the upgrade floor (release-floor.ts), the named refusals that feed outcomeOf (SU-07), the non-transactional
 * list (SU-03) and the warning-only entity-cache epoch bump (SU-04). Database-free; the runner on real databases (fresh,
 * R254, R256, a resume, older, unknown, AHEAD) is release-floor.integration.spec.ts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { STARTUP_EXIT_CODES } from '../../../../owner-login/runtime-db-config';
import { MigrationSessionDatabaseError, MigrationsStillPendingError } from '../locked-migration-runner';
import { assertWorkspaceBlockCacheBumped, bumpEntityCacheAfterUpgrade, codeMigrationNames, outcomeOf, WorkspaceBlockCacheError } from './migrate-on-start';
import {
  assertSupportedUpgradeStart,
  attributeLedger,
  manifestDigest,
  manifestProblems,
  ReleaseManifest,
  RELEASE_0_7_0_NEW_MIGRATIONS,
  RELEASE_MANIFESTS,
  releaseBoundaryOf,
  releaseBoundaryProblems,
  SUPPORTED_UPGRADE_FROM,
  supportedListProblems,
  UnsupportedUpgradeStartError,
} from './release-floor';
import { NON_TRANSACTIONAL_MIGRATIONS } from './non-transactional-migrations';

const MIGRATIONS_DIR = join(__dirname, '..', '..', '..', 'core', 'migrations');
const CODE = codeMigrationNames();
const byId = (id: string) => RELEASE_MANIFESTS.find((m) => m.id === id)!;
const R254 = byId('R254').names;
const R256 = byId('R256').names;
const prod = { target: 'production' as const, fresh: false, code: CODE };

describe('the frozen release manifests', () => {
  it('each recorded set matches its count, last name and sha256 (nobody edited a published release)', () => {
    for (const m of RELEASE_MANIFESTS) expect(manifestProblems(m)).toEqual([]);
    expect(byId('R254')).toMatchObject({ count: 254, last: 'WorkspaceGrantParityGuards1786721430000' });
    expect(byId('R256')).toMatchObject({ count: 256, last: 'RefreshTokenReplacedByIndex1786721450000' });
    expect(manifestDigest(R254)).toBe('9571219e4b4737def2d981c80f914cd234d91a53a8197a85673a9ec0839bbfbb');
  });

  it('each release is an ordered prefix of the next; R256 = R254 + the two index migrations', () => {
    for (let i = 1; i < RELEASE_MANIFESTS.length; i += 1) {
      const [older, newer] = [RELEASE_MANIFESTS[i - 1]!.names, RELEASE_MANIFESTS[i]!.names];
      expect(newer.slice(0, older.length)).toEqual(older);
    }
    expect(R256.slice(254)).toEqual(['OutboxClaimIndexes1786721440000', 'RefreshTokenReplacedByIndex1786721450000']);
    expect(R254).toContain('HwsHistoricalRowsPrivilegedCopy1786719520000'); // the ROW_COPY trio is inside the floor
    expect(R254.some((n) => n.endsWith('1786721330000'))).toBe(false); // the gated migration never shipped
  });

  it("every release is inside this code's migrations directory; R254 / R256 are ordered prefixes of it", () => {
    // Up to R256 a release's order is also TypeORM's run order. From R276 (lead decision 100) a manifest is release-history
    // order (the previous release, then the release's new names): 0.7.0 adds migrations OLDER than some of main's, so R276
    // is not a run-order prefix of this chain. attributeLedger reads manifests as sets only, so that order never matters.
    for (const m of RELEASE_MANIFESTS.filter((r) => r.count <= 256)) expect(CODE.slice(0, m.count)).toEqual([...m.names]);
    for (const m of RELEASE_MANIFESTS) expect(m.names.filter((n) => !CODE.includes(n))).toEqual([]);
    // A migration added after the newest release keeps this green; it needs a manifest only when it is published in a
    // release (the 0.7.0 describe below pins main-head and 0.7.0 themselves).
    expect(RELEASE_MANIFESTS[RELEASE_MANIFESTS.length - 1]!.names.length).toBeLessThanOrEqual(CODE.length);
  });

  it('every manifest at or after the oldest supported release is supported (a newer manifest added without its entry would refuse its databases)', () => {
    // Review note (PR #93): SUPPORTED_UPGRADE_FROM is an exact list. The floor (its oldest entry) moves only by owner decision;
    // everything newer than it must be listed, in manifest order.
    expect(supportedListProblems(RELEASE_MANIFESTS, SUPPORTED_UPGRADE_FROM)).toEqual([]);
    // The check itself can fail: a newer R258 manifest without its supported entry is reported.
    const r258: ReleaseManifest = { ...byId('R256'), id: 'R258' };
    expect(supportedListProblems([...RELEASE_MANIFESTS, r258], SUPPORTED_UPGRADE_FROM)).toEqual(['R258 is newer than the floor but not supported']);
    expect(supportedListProblems([...RELEASE_MANIFESTS, r258], [...SUPPORTED_UPGRADE_FROM, 'R258'])).toEqual([]);
    expect(supportedListProblems(RELEASE_MANIFESTS, ['R256', 'R264', 'R276', 'R284'])).toEqual([]); // moving the floor up (owner decision) stays consistent
    expect(supportedListProblems(RELEASE_MANIFESTS, ['R999'])).toEqual(['the floor R999 is not a recorded release']);
  });

  it('the supported upgrade window is R254 and later (owner decision P1-2) and names only recorded releases', () => {
    expect(SUPPORTED_UPGRADE_FROM).toEqual(['R254', 'R256', 'R264', 'R276', 'R284']);
    for (const id of SUPPORTED_UPGRADE_FROM) expect(byId(id)).toBeDefined();
  });

  it('a tampered manifest is reported', () => {
    const bad: ReleaseManifest = { ...byId('R254'), names: [...R254.slice(0, 253), 'Other1786721430000'] };
    expect(manifestProblems(bad).join(' ')).toMatch(/last name|sha256/);
  });
});

describe('attributeLedger', () => {
  const shuffled = (names: readonly string[]) => [...names].reverse();
  it('R254 exactly, in any ledger order', () => {
    expect(attributeLedger(shuffled(R254), CODE)).toEqual({ kind: 'release', release: 'R254', beyond: [], remaining: CODE.length - 254 });
  });
  it('R256 exactly', () => {
    expect(attributeLedger(R256, CODE)).toMatchObject({ kind: 'release', release: 'R256', beyond: [] });
  });
  it('between R254 and R256 (a resumed upgrade): R254 plus a contiguous run', () => {
    expect(attributeLedger([...R254, R256[254]!], CODE)).toEqual({ kind: 'release', release: 'R254', beyond: [R256[254]], remaining: CODE.length - 255 });
  });
  it('a hole after the release is unknown (not something TypeORM leaves behind)', () => {
    expect(attributeLedger([...R254, R256[255]!], CODE)).toMatchObject({ kind: 'unknown', detail: expect.stringMatching(/not contiguously.*OutboxClaimIndexes1786721440000/) });
  });
  it("the code's order does not matter (a DataSource's glob order is not TypeORM's run order): run order is by timestamp", () => {
    // Regression (found by the integration spec): the loaded migrations came in another order, so a hole looked contiguous.
    const scrambled = [...CODE].reverse();
    expect(attributeLedger([...R254, R256[255]!], scrambled)).toMatchObject({ kind: 'unknown' });
    expect(attributeLedger([...R254, R256[254]!], scrambled)).toMatchObject({ kind: 'release', release: 'R254', beyond: [R256[254]] });
  });
  it('older than R254: a prefix, or a holed subset of it', () => {
    expect(attributeLedger(R254.slice(0, 186), CODE)).toMatchObject({ kind: 'older' });
    expect(attributeLedger(R254.filter((_, i) => i !== 10), CODE)).toMatchObject({ kind: 'older' });
    expect(attributeLedger([], CODE)).toMatchObject({ kind: 'older' });
  });
  it('a name no release and no code knows is unknown', () => {
    expect(attributeLedger([...R254.slice(0, 100), 'SomethingElse1786700000001'], CODE)).toMatchObject({ kind: 'unknown' });
    expect(attributeLedger([...R254, 'SomethingElse1786800000000'], CODE)).toMatchObject({ kind: 'unknown', detail: expect.stringMatching(/unknown to this code/) });
  });
});

describe('assertSupportedUpgradeStart: the decision table', () => {
  const refuses = (input: Parameters<typeof assertSupportedUpgradeStart>[0], why: RegExp) => {
    let error: unknown;
    try {
      assertSupportedUpgradeStart(input);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(UnsupportedUpgradeStartError);
    expect((error as Error).name).toBe('UnsupportedUpgradeStartError');
    expect((error as Error).message).toMatch(why);
    expect((error as Error).message).toMatch(/Nothing was applied.*OWNER-LOGIN-RECOVERY\.md/);
  };

  it('a proven fresh install is allowed in every state that can be fresh (EMPTY, BOOTSTRAP-PARTIAL, CHAIN-PARTIAL)', () => {
    for (const state of ['EMPTY', 'BOOTSTRAP-PARTIAL', 'CHAIN-PARTIAL'] as const) {
      expect(assertSupportedUpgradeStart({ ...prod, state, fresh: true, applied: state === 'CHAIN-PARTIAL' ? R254.slice(0, 40) : [] })).toMatchObject({ allowed: true, release: null });
    }
  });

  it('CURRENT and AHEAD are allowed (nothing pending; AHEAD = an image rollback, C-1)', () => {
    expect(assertSupportedUpgradeStart({ ...prod, state: 'CURRENT', applied: CODE }).reason).toMatch(/CURRENT/);
    expect(assertSupportedUpgradeStart({ ...prod, state: 'AHEAD', applied: [...CODE, 'Newer1799999999999'] }).reason).toMatch(/AHEAD/);
  });

  it('an existing R254 database upgrades (the published v0.4.0 / cd7c7e32 / 4c38aa1a set)', () => {
    const d = assertSupportedUpgradeStart({ ...prod, state: 'CHAIN-PARTIAL', applied: R254 });
    expect(d).toMatchObject({ allowed: true, release: 'R254' });
    // Derived from the chain, not a literal: every migration added after R254 is one more to apply (the two R256 index
    // migrations, then XP-09's TokenCleanupRotationOrder1786721460000, the upgrade logbook, then whatever comes next).
    const remaining = CODE.length - R254.length;
    expect(remaining).toBeGreaterThanOrEqual(R256.length - R254.length);
    expect(d.reason).toContain(`contains R254; ${remaining} migration(s) to apply`);
  });

  it('a partial upgrade past R254 resumes', () => {
    expect(assertSupportedUpgradeStart({ ...prod, state: 'CHAIN-PARTIAL', applied: [...R254, R256[254]!] }).reason).toMatch(/resuming a partial upgrade/);
  });

  it('older, holed and unknown histories refuse with the named error', () => {
    refuses({ ...prod, state: 'CHAIN-PARTIAL', applied: R254.slice(0, 186) }, /older than every supported release/);
    refuses({ ...prod, state: 'CHAIN-PARTIAL', applied: R254.filter((n) => !n.endsWith('1786720960000')) }, /older than every supported release/);
    refuses({ ...prod, state: 'CHAIN-PARTIAL', applied: [...R254, R256[255]!] }, /not a supported release .*not contiguously/);
  });

  it('a database that claims to be empty but is not a proven fresh install refuses (fail closed); FOREIGN too', () => {
    refuses({ ...prod, state: 'EMPTY', applied: [] }, /EMPTY database that is not a proven fresh install/);
    refuses({ ...prod, state: 'BOOTSTRAP-PARTIAL', applied: [] }, /BOOTSTRAP-PARTIAL/);
    refuses({ ...prod, state: 'FOREIGN', applied: ['X1786000000000'] }, /FOREIGN/);
  });

  it('a release outside the supported window refuses', () => {
    refuses({ ...prod, state: 'CHAIN-PARTIAL', applied: R254, supported: ['R256'] }, /R254, which is not a supported upgrade start/);
  });

  it('a broken manifest refuses every non-fresh upgrade (fail closed)', () => {
    const broken: ReleaseManifest[] = [{ ...byId('R254'), sha256: '0'.repeat(64) }];
    refuses({ ...prod, state: 'CHAIN-PARTIAL', applied: R254, manifests: broken }, /manifest is not intact/);
  });

  it('local and test targets are unrestricted, exactly like N1; an unknown or staging target is checked', () => {
    for (const target of ['local', 'test'] as const) {
      expect(assertSupportedUpgradeStart({ ...prod, target, state: 'CHAIN-PARTIAL', applied: R254.slice(0, 3) }).reason).toMatch(/production targets only/);
    }
    refuses({ ...prod, target: undefined, state: 'CHAIN-PARTIAL', applied: R254.slice(0, 3) }, /DB_TARGET=<unknown>/);
    refuses({ ...prod, target: 'staging' as never, state: 'CHAIN-PARTIAL', applied: R254.slice(0, 3) }, /older/);
  });
});

describe('release 0.7.0: a main-head database upgrades on production (lead decision 100; REQUIRED, ci-server unit suite)', () => {
  // "main-head" = this code's chain minus the migrations the 0.7.0 chain adds (an explicit list in release-floor.ts).
  const NEW = RELEASE_0_7_0_NEW_MIGRATIONS;
  const ts = (n: string) => Number(n.slice(-13));
  // The 0.7.0 manifest is the one ending in the 0.7.0-new list; the main manifest is the one before it (found, not
  // positional, so a later release's manifest appended after them changes nothing here).
  const releaseAt = RELEASE_MANIFESTS.findIndex((m) => m.names.length > NEW.length && m.names.slice(-NEW.length).join('|') === NEW.join('|'));
  const RELEASE = RELEASE_MANIFESTS[releaseAt]!;
  const MAIN = RELEASE_MANIFESTS[releaseAt - 1]!;
  const RELEASE_LAST = Math.max(...RELEASE.names.map(ts));
  // main-head = this chain minus the 0.7.0-new migrations, up to 0.7.0's newest timestamp. A migration main gains below
  // that (e.g. a queued PR that sorts inside the 0.7.0 range) is part of main-head and must be in the main manifest; one
  // added later, above it, is a later release's business.
  const MAIN_HEAD = CODE.filter((n) => !NEW.includes(n) && ts(n) <= RELEASE_LAST);
  const toApply = CODE.filter((n) => !MAIN.names.includes(n)).length;
  const runOrder = (names: readonly string[]) => [...names].sort((a, b) => Number(a.slice(-13)) - Number(b.slice(-13)));
  const checked = ['production', 'staging'] as const;

  it('MERGE CONDITION: the main manifest equals main-head as a set (regenerate R276 / R284 from current main before merge)', () => {
    expect(releaseAt).toBeGreaterThan(0);
    // Fails when main gains a migration (merged into this chain) that the main manifest does not hold, or when an
    // out-of-order migration is added to the 0.7.0 chain without being listed in RELEASE_0_7_0_NEW_MIGRATIONS.
    expect({ missingFromMainManifest: MAIN_HEAD.filter((n) => !MAIN.names.includes(n)), notInMainHead: MAIN.names.filter((n) => !MAIN_HEAD.includes(n)) }).toEqual({
      missingFromMainManifest: [],
      notInMainHead: [],
    });
    expect(RELEASE.names).toEqual([...MAIN.names, ...NEW]);
    expect(NEW.every((n) => CODE.includes(n))).toBe(true);
    expect([...NEW]).toEqual(runOrder(NEW));
    expect(SUPPORTED_UPGRADE_FROM.slice(-2)).toEqual([MAIN.id, RELEASE.id]);
  });

  it('the 0.7.0 chain really is out of order against main (why the main manifest exists)', () => {
    const newestOnMain = Math.max(...MAIN_HEAD.map((n) => Number(n.slice(-13))));
    expect(NEW.filter((n) => Number(n.slice(-13)) < newestOnMain).length).toBeGreaterThan(0);
  });

  it.each(checked)('a main-head ledger is allowed on target %s: attributed to the main manifest, every 0.7.0 migration still to apply', (target) => {
    for (const applied of [MAIN_HEAD, [...MAIN_HEAD].reverse()]) {
      const d = assertSupportedUpgradeStart({ target: target as never, state: 'CHAIN-PARTIAL', fresh: false, applied, code: CODE });
      expect(d).toMatchObject({ allowed: true, release: MAIN.id });
      expect(d.reason).toContain(`contains ${MAIN.id}; ${toApply} migration(s) to apply`);
    }
  });

  it.each(checked)('a partial 0.7.0 upgrade resumes on target %s (main-head plus a contiguous run of the new migrations, in run order)', (target) => {
    for (let k = 1; k < NEW.length; k += 1) {
      const d = assertSupportedUpgradeStart({ target: target as never, state: 'CHAIN-PARTIAL', fresh: false, applied: [...MAIN_HEAD, ...NEW.slice(0, k)], code: CODE });
      expect(d).toMatchObject({ allowed: true, release: MAIN.id });
      expect(d.reason).toMatch(/resuming a partial upgrade/);
    }
  });

  it.each(checked)('a ledger with a hole refuses on target %s (the contiguity rule is unchanged)', (target) => {
    const refusesWith = (applied: string[]) => {
      expect(() => assertSupportedUpgradeStart({ target: target as never, state: 'CHAIN-PARTIAL', fresh: false, applied, code: CODE })).toThrow(UnsupportedUpgradeStartError);
    };
    // a 0.7.0 migration applied without the one before it
    refusesWith([...MAIN_HEAD, NEW[1]!]);
    // main-head with one of main's own post-R256 migrations missing (what the chain looked like with no main manifest)
    const mainOnly = MAIN.names.filter((n) => !RELEASE_MANIFESTS[1]!.names.includes(n));
    refusesWith(MAIN_HEAD.filter((n) => n !== mainOnly[0]));
    // the very case of review round 4 step 6: without the main manifest a main-head ledger refuses
    expect(() =>
      assertSupportedUpgradeStart({ target: target as never, state: 'CHAIN-PARTIAL', fresh: false, applied: MAIN_HEAD, code: CODE, manifests: RELEASE_MANIFESTS.slice(0, 2), supported: ['R254', 'R256'] }),
    ).toThrow(/not contiguously/);
  });

  it('an R256 database (no main migrations) still upgrades straight to 0.7.0', () => {
    expect(assertSupportedUpgradeStart({ ...prod, state: 'CHAIN-PARTIAL', applied: R256 })).toMatchObject({ allowed: true, release: 'R256' });
  });
});

describe('H83: release 0.6.0 (R264, the rab/v0.6.0 set) and the published 0.6.0 image', () => {
  const R264 = byId('R264');
  // The tag's migration set, regenerated with (needs the tag; the shallow CI checkout has none, so CI relies on the pinned
  // sha256, which manifestProblems checks against the names):
  //   git ls-tree --name-only rab/v0.6.0 -- packages/rab-server/src/database/typeorm/core/migrations/
  // then the codeMigrationNames rule (13-digit file prefix moved to the end of the class name), in filename order.
  const TAG_SHA256 = '24b6221825c228450135a5780f6559fefea1a20717348bf5b2d466224a9569cd';
  const PUBLISHED_EXTRA = 'MetadataVersionBumpOwnTransaction1786721570000';

  it('R264 = R256 + the eight 0.6.0 migrations, pinned to the tag (count, last name, sha256)', () => {
    expect(manifestProblems(R264)).toEqual([]);
    expect(R264).toMatchObject({ count: 264, last: 'MetadataVersionState1786721560000', sha256: TAG_SHA256 });
    expect(R264.names.slice(0, 256)).toEqual([...R256]);
    // An ordered prefix of this chain (the next manifest's prefix too): TypeORM's run order, so the remainder is contiguous.
    expect(CODE.slice(0, 264)).toEqual([...R264.names]);
    expect(byId('R276').names.slice(0, 264)).toEqual([...R264.names]);
    expect(RELEASE_MANIFESTS.map((m) => m.id)).toEqual(['R254', 'R256', 'R264', 'R276', 'R284']);
  });

  it('R264 equals the rab/v0.6.0 tree when the tag is available (local check; CI has the pinned sha256 above)', () => {
    let listing: string | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      listing = (require('node:child_process') as typeof import('node:child_process'))
        .execFileSync('git', ['ls-tree', '--name-only', 'rab/v0.6.0', '--', './'], {
          // ls-tree paths are relative to the working directory: the migrations directory itself.
          cwd: MIGRATIONS_DIR,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
    } catch {
      listing = null;
    }
    if (listing === null) return; // no tag in this checkout: the sha256 pin above is the check
    const names = listing
      .split('\n')
      .map((l) => l.trim().split('/').pop() ?? '')
      .filter((f) => /^[0-9]{13}-[^.]+[.](ts|js)$/.test(f))
      .sort()
      .map((f) => `${f.slice(14).replace(/[.](ts|js)$/, '')}${f.slice(0, 13)}`);
    expect(names).toEqual([...R264.names]);
    expect(manifestDigest(names)).toBe(TAG_SHA256);
  });

  it('a 0.6.0 ledger (the tag set) is allowed on production: R264, every later migration to apply', () => {
    const d = assertSupportedUpgradeStart({ ...prod, state: 'CHAIN-PARTIAL', applied: [...R264.names].reverse() });
    expect(d).toMatchObject({ allowed: true, release: 'R264' });
    expect(d.reason).toContain(`contains R264; ${CODE.length - 264} migration(s) to apply`);
  });

  it('the PUBLISHED 0.6.0 image (main 0afc7651, 265 migrations) attributes to R264 with one contiguous migration beyond', () => {
    expect(CODE[264]).toBe(PUBLISHED_EXTRA);
    const published = [...R264.names, PUBLISHED_EXTRA];
    expect(attributeLedger(published, CODE)).toEqual({ kind: 'release', release: 'R264', beyond: [PUBLISHED_EXTRA], remaining: CODE.length - 265 });
    expect(assertSupportedUpgradeStart({ ...prod, state: 'CHAIN-PARTIAL', applied: published }).reason).toMatch(/contains R264 plus 1 later migration\(s\) \(resuming a partial upgrade\)/);
  });

  it('a phased 0.8.0 start interrupted anywhere up to R284 resumes (R264 plus a contiguous run, in run order)', () => {
    const upTo284 = CODE.filter((n) => byId('R284').names.includes(n) && !R264.names.includes(n));
    expect(upTo284.length).toBe(289 - 264);
    for (let k = 1; k <= upTo284.length; k += 1) {
      const applied = [...R264.names, ...upTo284.slice(0, k)];
      const d = assertSupportedUpgradeStart({ ...prod, state: 'CHAIN-PARTIAL', applied });
      // Once every R276 name is in, the newest contained manifest is R276 (then R284): still a supported start.
      expect(['R264', 'R276', 'R284']).toContain(d.release);
    }
    // A hole refuses (the contiguity rule is unchanged).
    expect(() => assertSupportedUpgradeStart({ ...prod, state: 'CHAIN-PARTIAL', applied: [...R264.names, upTo284[1]!] })).toThrow(UnsupportedUpgradeStartError);
  });

  it("this code's chain up to R284's newest migration is exactly R284's set (the phased start's boundary)", () => {
    const r284 = byId('R284');
    const boundary = Math.max(...r284.names.map((n) => Number(n.slice(-13))));
    expect(boundary).toBe(1786723510000);
    const below = CODE.filter((n) => Number(n.slice(-13)) <= boundary);
    expect([...below].sort()).toEqual([...r284.names].sort());
    expect(releaseBoundaryProblems('R284', CODE)).toEqual([]);
    expect(releaseBoundaryOf('R284', CODE)).toEqual({ upToTimestamp: 1786723510000, last: 'WorkspacePayrollRunTransitionGuard1786723510000' });
  });

  it('a boundary that is not exactly the manifest refuses (fail closed): an older-timestamp migration added later, or a missing one', () => {
    expect(releaseBoundaryProblems('R284', [...CODE, 'Sneaky1786723505000'])).toEqual([expect.stringMatching(/Sneaky1786723505000 is at or below R284's boundary but not in R284/)]);
    expect(releaseBoundaryProblems('R284', CODE.filter((n) => n !== 'RoleKeyNoComma1786721598000'))).toEqual([expect.stringMatching(/RoleKeyNoComma1786721598000.*not in this code/)]);
    expect(releaseBoundaryProblems('R999', CODE)).toEqual(['R999 is not a recorded release']);
    expect(() => releaseBoundaryOf('R999', CODE)).toThrow(/R999 is not a recorded release/);
  });
});

describe('error → startup outcome (SU-07: every refusal is a named class)', () => {
  it('the floor refusal is `behind` (exit 65): fail closed under every CREWFLOW_UPGRADE_FAILURE policy', () => {
    const e = new UnsupportedUpgradeStartError('x');
    expect(outcomeOf(e)).toBe('behind');
    expect(STARTUP_EXIT_CODES.behind).toBe(65);
    // migrate-on-start offers only `migrationFailed` to the C3 assessment; anything else returns serve:false.
    expect(outcomeOf(e)).not.toBe('migrationFailed');
  });

  it('the two former plain-Error refusals are named and fail closed (were `migrationFailed`, which could serve under continue)', () => {
    const mismatch = new MigrationSessionDatabaseError('other', 'crewflow');
    expect(mismatch.name).toBe('MigrationSessionDatabaseError');
    expect(mismatch.message).toBe('the migration session is connected to database "other", not the guarded "crewflow". Refusing.');
    expect(outcomeOf(mismatch)).toBe('identity');
    const still = new MigrationsStillPendingError(['A1786000000000']);
    expect(still.message).toBe('1 migration(s) are still pending after the run: A1786000000000');
    expect(outcomeOf(still)).toBe('postCheck');
    expect([STARTUP_EXIT_CODES.identity, STARTUP_EXIT_CODES.postCheck]).toEqual([67, 68]);
  });

  it('the runner refuses the old way only on the legacy path: N1 stays there, the floor replaces it for the owner login', () => {
    const src = readFileSync(join(__dirname, '..', 'locked-migration-runner.ts'), 'utf8');
    const owner = src.slice(src.indexOf('if (ownerLogin) {\n      // Classify first'), src.indexOf('} else {\n      assertProductionMigrationApproval'));
    expect(owner).toContain('assertSupportedUpgradeStart(');
    expect(owner).not.toContain('assertProductionMigrationApproval(');
    expect(src).toMatch(/\} else \{\n\s+assertProductionMigrationApproval\(\{ target: guarded\.target, pendingMigrationNames: pendingBefore \}\);/);
    expect(src).not.toMatch(/throw new Error\(`the migration session is connected/);
    expect(src).not.toMatch(/throw new Error\(`\$\{still\.length\} migration/);
  });
});

describe('NON_TRANSACTIONAL_MIGRATIONS (SU-03): derived from the migration sources', () => {
  it('equals the set of migrations that declare `transaction = false` (fourteen, 1786721430000, 1786724310000, 1786724340000, 1786724350000 and 1786724410000 included)', () => {
    const fromSources = readdirSync(MIGRATIONS_DIR)
      .filter((f) => /^\d{13}-[^.]+\.ts$/.test(f))
      .filter((f) => /^\s*(public\s+|readonly\s+)*transaction\s*=\s*false\s*;/m.test(readFileSync(join(MIGRATIONS_DIR, f), 'utf8')))
      .map((f) => Number(f.slice(0, 13)))
      .sort((a, b) => a - b);
    expect([...NON_TRANSACTIONAL_MIGRATIONS].sort((a, b) => a - b)).toEqual(fromSources);
    expect(NON_TRANSACTIONAL_MIGRATIONS).toHaveLength(14);
    expect(NON_TRANSACTIONAL_MIGRATIONS).toContain(1786721430000);
    expect(NON_TRANSACTIONAL_MIGRATIONS).toContain(1786724310000);
    expect(NON_TRANSACTIONAL_MIGRATIONS).toContain(1786724340000);
    expect(NON_TRANSACTIONAL_MIGRATIONS).toContain(1786724350000);
    expect(NON_TRANSACTIONAL_MIGRATIONS).toContain(1786724410000);
  });
});

describe('the entity-cache epoch bump after an applying run (SU-04, warning only)', () => {
  const env = { REDIS_URL: 'redis://127.0.0.1:1/0', NODE_ENV: 'production' };
  it('bumps only the allow-listed namespace, once, after something was applied', async () => {
    const calls: string[] = [];
    const lines: string[] = [];
    const r = await bumpEntityCacheAfterUpgrade({ applied: ['A1786000000000'], env, log: (l) => lines.push(l), flush: async (ns) => void calls.push(ns) });
    expect(r).toBe('bumped');
    expect(calls).toEqual(['entitycache']);
  });

  it('does nothing when nothing was applied (CURRENT, AHEAD, a refused run)', async () => {
    const flush = jest.fn(async () => undefined);
    expect(await bumpEntityCacheAfterUpgrade({ applied: [], env, log: () => undefined, flush })).toBe('skipped-nothing-applied');
    expect(flush).not.toHaveBeenCalled();
  });

  it('without REDIS_URL: a warning, no flush, the start continues', async () => {
    const lines: string[] = [];
    const flush = jest.fn(async () => undefined);
    expect(await bumpEntityCacheAfterUpgrade({ applied: ['A1786000000000'], env: { NODE_ENV: 'production' }, log: (l) => lines.push(l), flush })).toBe('skipped-no-redis');
    expect(flush).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/WARNING: REDIS_URL is not set/);
  });

  it('a failing or hanging Redis is a warning, never a throw, and never echoes a URL', async () => {
    const lines: string[] = [];
    const failing = async () => {
      throw new Error('connect ECONNREFUSED redis://user:secret@10.0.0.1:6379');
    };
    expect(await bumpEntityCacheAfterUpgrade({ applied: ['A1786000000000'], env, log: (l) => lines.push(l), flush: failing })).toBe('warning');
    expect(lines.join('\n')).toMatch(/WARNING: the entity-cache epoch bump after the upgrade failed .*continuing the start/);
    expect(lines.join('\n')).not.toMatch(/secret/);
    const hanging = () => new Promise<void>(() => undefined);
    expect(await bumpEntityCacheAfterUpgrade({ applied: ['A1786000000000'], env, log: (l) => lines.push(l), flush: hanging, timeoutMs: 20 })).toBe('warning');
  });

  it('Part D review P2: a failed bump while a workspace block changed or is in force refuses with WorkspaceBlockCacheError (postCheck, 68)', () => {
    let thrown: unknown;
    try {
      assertWorkspaceBlockCacheBumped(true, 'warning');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(WorkspaceBlockCacheError);
    expect((thrown as Error).name).toBe('WorkspaceBlockCacheError');
    expect((thrown as Error).message).toMatch(/^every migration applied, but the entity-cache epoch could not be bumped while a workspace upgrade block changed or is in force/);
    // An accurate outcome: a post-migration gate refused (fail closed, never served), not "a migration failed".
    expect(outcomeOf(thrown)).toBe('postCheck');
    expect(STARTUP_EXIT_CODES[outcomeOf(thrown)]).toBe(68);
    // Not block-sensitive, or the bump did not fail: no refusal (the SU-04 warning-only rule stands).
    for (const bump of ['bumped', 'skipped-no-redis', 'skipped-nothing-applied'] as const) expect(() => assertWorkspaceBlockCacheBumped(true, bump)).not.toThrow();
    expect(() => assertWorkspaceBlockCacheBumped(false, 'warning')).not.toThrow();
  });

  it('the real flush is allow-listed: any other namespace is refused before Redis is touched', async () => {
    const { runCacheFlush } = await import('../../cache-flush');
    await expect(runCacheFlush('bull', env)).rejects.toThrow(/not flushable/);
  });
});
