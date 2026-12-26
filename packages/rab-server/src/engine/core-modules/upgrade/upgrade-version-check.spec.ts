import type { LedgerAttribution } from '../../../database/typeorm/scripts/migrate/owner-login/release-floor';
import { decideUpgradeStart, UpgradeStartFacts, UpgradeVersionTooOldError, versionsToCheck } from './upgrade-version-check';
import { AppVersionError } from './upgrade-version';

// The 0.6.0 adoption rules, pinned to the previous-versions list 0.6.0 shipped with (release 0.7.0 appended 0.6.0 to
// CREWFLOW_PREVIOUS_VERSIONS; the 0.7.0 cases below pass their own list).
const base = (over: Partial<UpgradeStartFacts> = {}): UpgradeStartFacts => ({
  codeVersion: '0.6.0',
  previousVersions: ['0.4.0', '0.5.0'],
  fresh: false,
  force: false,
  ledgerExists: true,
  hasInstanceRows: true,
  complete: {},
  newerVersions: [],
  attribution: null,
  unrestrictedTarget: false,
  ...over,
});
const release = (id: string): LedgerAttribution => ({ kind: 'release', release: id, beyond: [], remaining: 3 });

describe('decideUpgradeStart (Twenty run-instance-commands.command.ts:124-168)', () => {
  it('a fresh install skips the check', () => {
    expect(decideUpgradeStart(base({ fresh: true, ledgerExists: false, hasInstanceRows: false })).kind).toBe('fresh');
  });

  it('adopts an R254 / R256 history once, only in 0.6.0', () => {
    const r254 = decideUpgradeStart(base({ ledgerExists: false, hasInstanceRows: false, attribution: release('R254') }));
    expect(r254).toMatchObject({ kind: 'adopt', initialName: '0.4.0_TypeOrmMigrations', initialVersion: '0.4.0' });
    const r256 = decideUpgradeStart(base({ ledgerExists: true, hasInstanceRows: false, attribution: release('R256') }));
    expect(r256).toMatchObject({ kind: 'adopt', initialVersion: '0.5.0' });
    expect(() =>
      decideUpgradeStart(
        base({ codeVersion: '0.7.0', previousVersions: ['0.4.0', '0.5.0', '0.6.0'], upgradeFrom: { '0.7.0': ['0.6.0'] }, ledgerExists: false, hasInstanceRows: false, attribution: release('R256') }),
      ),
    ).toThrow(UpgradeVersionTooOldError);
  });

  it('refuses an unknown or older history (production), allows it unrecorded on local / test, and --force skips it', () => {
    const unknown: LedgerAttribution = { kind: 'unknown', detail: 'holes' };
    expect(() => decideUpgradeStart(base({ hasInstanceRows: false, attribution: unknown }))).toThrow(UpgradeVersionTooOldError);
    expect(decideUpgradeStart(base({ hasInstanceRows: false, attribution: unknown, unrestrictedTarget: true })).kind).toBe('unchecked');
    expect(decideUpgradeStart(base({ hasInstanceRows: false, attribution: unknown, force: true })).kind).toBe('forced');
  });

  it('continues when an accepted previous version (or this version) is complete', () => {
    expect(decideUpgradeStart(base({ complete: { '0.4.0': true } }))).toMatchObject({ kind: 'continue', from: '0.4.0' });
    expect(decideUpgradeStart(base({ complete: { '0.6.0': true } }))).toMatchObject({ kind: 'continue', from: '0.6.0' });
  });

  it('CI POST-1: a version an earlier unforced start already moved on to is past the gate (a later failure is retried, never 65)', () => {
    // A fresh 0.6.0 install (0.6.0 completed, no 0.4.0 / 0.5.0 rows), then a start whose post-check failed: the latest
    // attempt of 0.6.0's last step is failed, nothing previous is complete, but 0.6.0 itself was started unforced.
    expect(decideUpgradeStart(base({ complete: { '0.4.0': false, '0.5.0': false, '0.6.0': false }, codeVersionStarted: true }))).toMatchObject({ kind: 'continue', from: '0.6.0' });
    // Strict from 0.7.0 too: a 0.7.0 that was started (passed the check) and then failed retries.
    expect(decideUpgradeStart(base({ codeVersion: '0.7.0', previousVersions: ['0.4.0', '0.5.0', '0.6.0'], upgradeFrom: { '0.7.0': ['0.6.0'] }, complete: { '0.6.0': false }, codeVersionStarted: true })).kind).toBe('continue');
    // Not started (only forced rows, or none of this version): still refused.
    expect(() => decideUpgradeStart(base({ complete: { '0.6.0': false }, codeVersionStarted: false }))).toThrow(UpgradeVersionTooOldError);
  });

  it('0.7.0 from a version not on its list (a skipped release) refuses (65) and --force skips only that', () => {
    const facts = base({ codeVersion: '0.7.0', previousVersions: ['0.4.0', '0.5.0', '0.6.0'], upgradeFrom: { '0.7.0': ['0.6.0'] }, complete: { '0.5.0': true, '0.6.0': false } });
    expect(() => decideUpgradeStart(facts)).toThrow(UpgradeVersionTooOldError);
    expect(decideUpgradeStart({ ...facts, force: true }).kind).toBe('forced');
  });

  it('a newer version in the logbook is a rollback (nothing recorded), even under --force', () => {
    expect(decideUpgradeStart(base({ newerVersions: ['0.7.0'] })).kind).toBe('rollback');
    expect(decideUpgradeStart(base({ newerVersions: ['0.7.0'], force: true })).kind).toBe('rollback');
  });

  it('refuses (config) when the code version was not bumped past the last published version', () => {
    expect(() => decideUpgradeStart(base({ codeVersion: '0.5.0' }))).toThrow(AppVersionError);
    expect(() => decideUpgradeStart(base({ codeVersion: '0.1.0' }))).toThrow(AppVersionError);
  });

  describe('H83: 0.8.0 on a database that completed 0.6.0 (0.7.0 never published)', () => {
    const at080 = (over: Partial<UpgradeStartFacts> = {}) =>
      decideUpgradeStart(base({ codeVersion: '0.8.0', previousVersions: ['0.4.0', '0.5.0', '0.6.0', '0.7.0'], upgradeFrom: { '0.8.0': ['0.6.0'] }, unpublishedMinorReleases: ['0.7.0'], ...over }));

    it('the caller reads 0.7.0 completeness too (the skipped minor)', () => {
      expect(versionsToCheck('0.8.0', ['0.4.0', '0.5.0', '0.6.0', '0.7.0'], { '0.8.0': ['0.6.0'] }, ['0.7.0'])).toEqual(['0.6.0', '0.7.0', '0.8.0']);
      expect(versionsToCheck('0.8.0')).toEqual(['0.6.0', '0.7.0', '0.8.0']);
      // A history where 0.7.0 was published lists nothing extra (and 0.8.0 from 0.6.0 is then refused).
      expect(versionsToCheck('0.8.0', ['0.4.0', '0.5.0', '0.6.0', '0.7.0'], { '0.8.0': ['0.7.0'] })).toEqual(['0.7.0', '0.8.0']);
    });

    it('0.6.0 complete, 0.7.0 not: continue from 0.6.0 with skipped [0.7.0] (the phased start)', () => {
      expect(at080({ complete: { '0.6.0': true } })).toMatchObject({ kind: 'continue', from: '0.6.0', skipped: ['0.7.0'] });
      // A resumed phased start (its own 0.7.0 rows, executed by 0.8.0): the same decision.
      expect(at080({ complete: { '0.6.0': true, '0.7.0': false }, instanceRowVersions: ['0.6.0', '0.8.0'], codeVersionStarted: true })).toMatchObject({ skipped: ['0.7.0'] });
    });

    it('0.7.0 complete (a finished phased start, or a 0.7.0-complete database): an ordinary start, nothing skipped', () => {
      const d = at080({ complete: { '0.6.0': true, '0.7.0': true } });
      expect(d).toMatchObject({ kind: 'continue', from: '0.6.0' });
      expect('skipped' in d).toBe(false);
      expect(at080({ complete: { '0.6.0': true, '0.7.0': true }, instanceRowVersions: ['0.6.0', '0.7.0'] })).not.toHaveProperty('skipped');
    });

    it('a 0.7.0 row written by a 0.7.0 image while 0.7.0 is incomplete refuses 65 (no such database can exist), even with --force', () => {
      for (const force of [false, true]) {
        expect(() => at080({ complete: { '0.6.0': true }, instanceRowVersions: ['0.6.0', '0.7.0'], force })).toThrow(/rows executed by 0\.7\.0, a release that was never published/);
      }
    });

    it('0.6.0 not complete: refused 65 as before (0.5.0 or nothing complete); --force is the forced (ordinary) start', () => {
      expect(() => at080({ complete: { '0.5.0': true } })).toThrow(UpgradeVersionTooOldError);
      expect(() => at080({ complete: {} })).toThrow(UpgradeVersionTooOldError);
      expect(at080({ complete: {}, force: true }).kind).toBe('forced');
    });

    it('0.8.0 itself complete: continue, nothing skipped', () => {
      expect(at080({ complete: { '0.8.0': true, '0.7.0': true } })).toMatchObject({ kind: 'continue', from: '0.8.0' });
      expect(at080({ complete: { '0.8.0': true, '0.7.0': true } })).not.toHaveProperty('skipped');
    });
  });
});
