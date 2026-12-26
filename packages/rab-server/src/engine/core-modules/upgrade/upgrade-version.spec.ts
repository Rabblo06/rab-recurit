import {
  ADOPTION_VERSION_BY_RELEASE,
  AppVersionError,
  assertUpgradeFromList,
  compareVersions,
  CREWFLOW_PREVIOUS_VERSIONS,
  CREWFLOW_UPGRADE_FROM_VERSIONS,
  defaultUnpublishedMinorReleases,
  isPatchRelease,
  majorMinorKey,
  minorReleaseOf,
  readAppVersion,
  skippedMinorReleases,
  UNPUBLISHED_MINOR_RELEASE_MANIFESTS,
  UNPUBLISHED_MINOR_RELEASES,
  upgradeFromVersions,
} from './upgrade-version';

describe('upgrade-version (OWNER-DB-ULTIMATE Part B3)', () => {
  it('compares MAJOR.MINOR.PATCH numerically and refuses anything else', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1);
    expect(compareVersions('0.6.0', '0.6.0')).toBe(0);
    expect(compareVersions('0.5.0', '0.6.0')).toBe(-1);
    for (const bad of ['0.06.0', '1.2', 'v1.2.3', '1.2.3-rc1', '']) expect(() => compareVersions(bad, '0.1.0')).toThrow(AppVersionError);
  });

  it('records R254 = 0.4.0, R256 = 0.5.0, the adoption release 0.6.0 and 0.7.0 (C3) as the previous versions (0.8.0, #353 DRAFT)', () => {
    // 0.7.0 stays listed although it was never published (H83): its bundle is part of every later sequence.
    expect(CREWFLOW_PREVIOUS_VERSIONS).toEqual(['0.4.0', '0.5.0', '0.6.0', '0.7.0']);
    expect(readAppVersion({})).toBe('0.8.0');
    // H83 (owner 2026-12-26): 0.8.0 from a database that completed 0.6.0; the start runs 0.7.0's steps itself first.
    expect(upgradeFromVersions(readAppVersion({}))).toEqual(['0.6.0']);
    expect(ADOPTION_VERSION_BY_RELEASE).toEqual({ R254: '0.4.0', R256: '0.5.0' });
  });

  it('0.6.0 (adoption) upgrades from 0.4.0 or 0.5.0; a later minor release only from the versions on its reviewed list', () => {
    expect(upgradeFromVersions('0.6.0')).toEqual(['0.4.0', '0.5.0']);
    expect(CREWFLOW_UPGRADE_FROM_VERSIONS).toEqual({ '0.6.0': ['0.4.0', '0.5.0'], '0.7.0': ['0.6.0'], '0.8.0': ['0.6.0'] });
    expect(upgradeFromVersions('0.7.0', ['0.4.0', '0.5.0', '0.6.0'], { '0.7.0': ['0.6.0'] })).toEqual(['0.6.0']);
    // No reviewed list for the release: refused (config, 64), never a guessed default.
    expect(() => upgradeFromVersions('0.7.0', ['0.4.0', '0.5.0', '0.6.0'], { '0.6.0': ['0.4.0', '0.5.0'] })).toThrow(/CREWFLOW_UPGRADE_FROM_VERSIONS\['0\.7\.0'\] is missing/);
  });

  it('release 0.7.0: the shipped list accepts an upgrade from 0.6.0 (every published 0.6.x) and nothing older', () => {
    expect(CREWFLOW_UPGRADE_FROM_VERSIONS['0.7.0']).toEqual(['0.6.0']);
    // The shipped defaults (CREWFLOW_PREVIOUS_VERSIONS + CREWFLOW_UPGRADE_FROM_VERSIONS): no AppVersionError (exit 64).
    expect(upgradeFromVersions('0.7.0', ['0.4.0', '0.5.0', '0.6.0'])).toEqual(['0.6.0']);
    expect(upgradeFromVersions('0.7.0', ['0.4.0', '0.5.0', '0.6.0'])).not.toContain('0.5.0');
    expect(upgradeFromVersions('0.7.0', ['0.4.0', '0.5.0', '0.6.0'])).not.toContain('0.4.0');
    // release 0.8.0 (#353, H83): the shipped defaults accept only 0.6.0 (0.7.0 was never published)
    expect(upgradeFromVersions('0.8.0')).toEqual(['0.6.0']);
  });

  describe('H83: an upgrade over a never-published minor release', () => {
    const PREV = ['0.4.0', '0.5.0', '0.6.0', '0.7.0'];

    it('0.7.0 is the one unpublished minor, its manifest is R284, and the shipped lists use it', () => {
      expect(UNPUBLISHED_MINOR_RELEASES).toEqual(['0.7.0']);
      expect(UNPUBLISHED_MINOR_RELEASE_MANIFESTS).toEqual({ '0.7.0': 'R284' });
      expect(defaultUnpublishedMinorReleases(CREWFLOW_UPGRADE_FROM_VERSIONS)).toBe(UNPUBLISHED_MINOR_RELEASES);
      // A caller's own release history (tests) has no unpublished minor unless it says so.
      expect(defaultUnpublishedMinorReleases({ '0.8.0': ['0.7.0'] })).toEqual([]);
    });

    it('0.8.0 accepts 0.6.0 and skips exactly 0.7.0', () => {
      expect(upgradeFromVersions('0.8.0', PREV, { '0.8.0': ['0.6.0'] }, ['0.7.0'])).toEqual(['0.6.0']);
      expect(skippedMinorReleases('0.8.0', '0.6.0', PREV, ['0.7.0'])).toEqual(['0.7.0']);
      expect(skippedMinorReleases('0.8.0', '0.6.0')).toEqual(['0.7.0']);
      // Nothing is skipped from the previous line, from the code's own line, or by a patch release.
      expect(skippedMinorReleases('0.8.0', '0.7.0', PREV, ['0.7.0'])).toEqual([]);
      expect(skippedMinorReleases('0.8.0', '0.8.0', PREV, ['0.7.0'])).toEqual([]);
      expect(skippedMinorReleases('0.8.1', '0.6.0', [...PREV, '0.8.0'], ['0.7.0'])).toEqual([]);
    });

    it('an older line is refused when a PUBLISHED minor sits in between (0.5.0, or 0.6.0 when 0.7.0 is published)', () => {
      expect(() => upgradeFromVersions('0.8.0', PREV, { '0.8.0': ['0.5.0'] }, ['0.7.0'])).toThrow(/not on the previous minor line \(0\.7\.0\).*0\.6\.0 published/);
      expect(() => upgradeFromVersions('0.8.0', PREV, { '0.8.0': ['0.6.0'] }, [])).toThrow(/not on the previous minor line \(0\.7\.0\)/);
      expect(() => skippedMinorReleases('0.8.0', '0.5.0', PREV, ['0.7.0'])).toThrow(/skip the published minor release\(s\) 0\.6\.0/);
    });

    it('a version of an unpublished line is never listed (no database can have completed it)', () => {
      expect(() => upgradeFromVersions('0.8.0', PREV, { '0.8.0': ['0.7.0'] }, ['0.7.0'])).toThrow(/0\.7\.0, whose minor release 0\.7\.0 was never published/);
      expect(() => upgradeFromVersions('0.8.0', PREV, { '0.8.0': ['0.6.0', '0.7.0'] }, ['0.7.0'])).toThrow(AppVersionError);
    });

    it('a 0.6.x other than 0.6.0 is refused (only 0.6.0 was published), and an empty or missing list is refused', () => {
      expect(() => upgradeFromVersions('0.8.0', PREV, { '0.8.0': ['0.6.0', '0.6.1'] }, ['0.7.0'])).toThrow(/0\.6\.1, which is not a published version/);
      expect(() => upgradeFromVersions('0.8.0', PREV, { '0.8.0': ['0.6.1'] }, ['0.7.0'])).toThrow(AppVersionError);
      expect(() => upgradeFromVersions('0.8.0', PREV, { '0.8.0': [] }, ['0.7.0'])).toThrow(/is missing/);
      expect(() => upgradeFromVersions('0.8.0', PREV, {}, ['0.7.0'])).toThrow(/is missing/);
    });

    it('the unpublished list itself must be minor releases, ascending', () => {
      expect(() => assertUpgradeFromList('0.8.0', ['0.6.0'], PREV, ['0.7.1'])).toThrow(/not a minor release/);
      expect(() => assertUpgradeFromList('0.8.0', ['0.6.0'], PREV, ['0.7.0', '0.7.0'])).toThrow(/strictly ascending/);
    });
  });

  it('a patch release (0.6.1) upgrades from the earlier published versions of its own minor line only; its .0 must be published', () => {
    expect(upgradeFromVersions('0.6.1', ['0.4.0', '0.5.0', '0.6.0'])).toEqual(['0.6.0']);
    expect(upgradeFromVersions('0.6.2', ['0.4.0', '0.5.0', '0.6.0', '0.6.1'])).toEqual(['0.6.0', '0.6.1']);
    expect(() => upgradeFromVersions('0.6.1', ['0.4.0', '0.5.0'])).toThrow(AppVersionError);
    expect([isPatchRelease('0.6.1'), isPatchRelease('0.7.0'), minorReleaseOf('0.6.1')]).toEqual([true, false, '0.6.0']);
  });

  it('majorMinorKey names the upgrade-commands folder', () => {
    expect(majorMinorKey('0.6.3')).toBe('0-6');
  });

  it('reads CREWFLOW_APP_VERSION when set (strictly), else the root package.json', () => {
    const shipped = readAppVersion({});
    expect(shipped).toMatch(/^\d+\.\d+\.\d+$/);
    expect(readAppVersion({ CREWFLOW_APP_VERSION: shipped })).toBe(shipped);
    expect(() => readAppVersion({ CREWFLOW_APP_VERSION: '0.6' })).toThrow(AppVersionError);
  });

  it('review R3: CREWFLOW_APP_VERSION set but no root package.json to verify it against refuses (fail closed)', () => {
    const nowhere = require('node:os').tmpdir() as string;
    expect(() => readAppVersion({ CREWFLOW_APP_VERSION: '0.6.0' }, nowhere)).toThrow(/root package.json was not found, so the value cannot be verified/);
    expect(() => readAppVersion({}, nowhere)).toThrow(AppVersionError);
  });

  it('security review I3: a CREWFLOW_APP_VERSION that differs from the shipped package.json refuses (config, 64)', () => {
    expect(() => readAppVersion({ CREWFLOW_APP_VERSION: '9.9.9' })).toThrow(/differs from this code's release version/);
    expect(() => readAppVersion({ CREWFLOW_APP_VERSION: '9.9.9' })).toThrow(AppVersionError);
  });
});
