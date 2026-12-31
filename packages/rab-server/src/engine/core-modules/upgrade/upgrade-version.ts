/**
 * OWNER-DB-ULTIMATE Part B3: the release version, Twenty's model. Twenty: `APP_VERSION` + `TWENTY_PREVIOUS_VERSIONS`, and the
 * versions an upgrade is supported from, `TWENTY_CROSS_UPGRADE_SUPPORTED_VERSIONS` = the previous versions plus the current one
 * (twentyhq/twenty @ eedb0a73 `engine/core-modules/upgrade/constants/twenty-cross-upgrade-supported-version.constant.ts`,
 * read by `upgrade-command-registry.service.ts:166-205`). Re-implemented, not copied.
 *
 * The version is `MAJOR.MINOR.PATCH`, one per release, from the root `package.json` and baked into the image as
 * `CREWFLOW_APP_VERSION` (Dockerfile ARG → ENV). R254 = 0.4.0, R256 = 0.5.0, the first release with the logbook = 0.6.0,
 * the release that switches the HWS cutover (Part C3) on = 0.7.0.
 *
 * Patch releases (owner decision 2026-11-18): a patch carries no command and resumes its minor .0's incomplete instance
 * commands under the .0's own step names. ORDER INVARIANT (review R1 of #240): those commands run BEFORE any migration of
 * the patch's start (never after this start's migrations; on the .0 schema unless an earlier --force or fresh patch start
 * applied later ones), and only when the .0's migrations step is completed; otherwise the start refuses (65, nothing
 * applied) unless --force. Exceptions (after every migration): a start with no instance row
 * (fresh install / unchecked local history) and that --force start. Implemented in upgrade-runner.ts.
 *
 * Pure apart from readAppVersion's file read; no side effects on import.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const CREWFLOW_APP_VERSION_VAR = 'CREWFLOW_APP_VERSION';

/** Strict MAJOR.MINOR.PATCH without leading zeros (the same rule as the table's CHECK). */
export const VERSION_PATTERN = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/;

/**
 * Every published version before the current code's, oldest first (Twenty TWENTY_PREVIOUS_VERSIONS). Append only, strictly
 * ascending, no duplicate (assertPreviousVersions; checked by every start decision). A backport patch on an OLDER line (say
 * 0.6.2 after 0.7.0) is never appended on main: it is built from that line's own branch, whose list ends at its own line.
 * 0.6.0 appended by the 0.7.0 release (C3 switched on): from 0.7.0 on the code upgrades strictly from 0.6.0 only.
 * 0.7.0 appended by the 0.8.0 release (#353, DRAFT): 0.8.0 upgrades strictly from 0.7.0 only.
 * H140 (2026-12-27): numbering kept as is (append only). 0.8.0 is the fresh-install floor (FRESH_INSTALL_FLOOR_VERSION): it
 * upgrades from none of these; 0.9.0 appends 0.8.0 here and lists it as its only upgrade-from version.
 */
export const CREWFLOW_PREVIOUS_VERSIONS: readonly string[] = Object.freeze(['0.4.0', '0.5.0', '0.6.0', '0.7.0']);

/**
 * The versions each MINOR release (`M.m.0`) upgrades FROM: an explicit list, reviewed with that release (owner decision
 * 2026-11-18; Twenty keeps the same kind of explicit list as TWENTY_PREVIOUS_VERSIONS and derives
 * TWENTY_CROSS_UPGRADE_SUPPORTED_VERSIONS from it). Rules (assertUpgradeFromList; AppVersionError = config, exit 64):
 *   - every MINOR code version needs an entry; a missing one refuses every start (fail closed, like an unbumped version);
 *   - each entry is a published version (in CREWFLOW_PREVIOUS_VERSIONS), older than the release, strictly ascending;
 *   - the adoption release 0.6.0 lists exactly its two adoptable histories (R254 = 0.4.0, R256 = 0.5.0);
 *   - any other release lists only versions of the PREVIOUS minor line (e.g. 0.7.0: 0.6.0, 0.6.1, 0.6.2): a release runs only
 *     its own instance commands, so an upgrade from an older line would skip that line's commands. Patches carry no
 *     commands (upgrade-sequence.ts), so every published version of the previous line is safe to list;
 *   - a key is a minor release (`M.m.0`); a patch release has no entry (upgradeFromVersions: its own minor line).
 * Append the next release's entry in its release PR, together with the version bump and CREWFLOW_PREVIOUS_VERSIONS; never
 * edit a published release's entry.
 */
export const CREWFLOW_UPGRADE_FROM_VERSIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '0.6.0': Object.freeze(['0.4.0', '0.5.0']),
  // Release 0.7.0 (C3 switched on): every published 0.6.x (owner decision 2026-11-18). Only 0.6.0 was ever published (the
  // 0.6.0 rebuilds kept the version; there is no 0.6.1), so a 0.7.0 start accepts exactly a database that completed 0.6.0.
  '0.7.0': Object.freeze(['0.6.0']),
  // Release 0.8.0 is the FRESH-INSTALL FLOOR (owner decision H140 / BUG-045, 2026-12-27 22:55: "fresh install, no upgrade
  // from 0.6.0"): it upgrades from NOTHING. 0.7.0 was never published (no rab/v0.7.0 tag; production runs 0.6.0), and 0.6.0 is
  // refused. The empty list is allowed for the floor only (assertUpgradeFromList); 0.9.0 will list ['0.8.0'] (and any later
  // 0.8.x it ships after). Until 2026-12-27 this entry was ['0.7.0'] (#353): see FRESH_INSTALL_FLOOR_VERSION.
  '0.8.0': Object.freeze([]),
});

/**
 * Owner decision H140 / BUG-045 (2026-12-27 22:55): FRESH INSTALL ONLY. The first release a database may be upgraded FROM is
 * this one: a release at or after the floor never upgrades a database that a release older than the floor wrote (an upgrade
 * logbook row executed by an older version, or, outside local / test, a migration history with no logbook row at or after the
 * floor). Such a start is refused with FRESH_INSTALL_REQUIRED_MESSAGE (FreshInstallRequiredError, outcome `behind`, exit 65)
 * before anything is applied, bootstrapped, bound or recorded, and `--force` does not skip it. The 0.6.0 -> 0.8.0 upgrade
 * path (#524, H83 option B) and the 0.6.0 upgrade-with-data test (#475, BUG-010) are dropped; their code stays in git history
 * (docs/HANDOFF.md names the PRs, branches and SHAs). CREWFLOW_PREVIOUS_VERSIONS keeps its numbering (append only): the floor
 * is a separate constant, so the published history, the bump check and the published-steps pin are unchanged.
 * Moving the floor is an owner decision.
 */
export const FRESH_INSTALL_FLOOR_VERSION = '0.8.0';

/** The owner's exact refusal text (H140, 2026-12-27 22:55). */
export const FRESH_INSTALL_REQUIRED_MESSAGE = 'fresh install required; restore your backup into a separate database if you need old data';

/**
 * Whether the fresh-install floor applies to `codeVersion`. `floor` null = no floor: ONLY for specs that model the pre-floor
 * upgrade mechanics (0.6.0 / 0.7.x -> 0.8.0) with injected lists; production passes nothing and gets the constant.
 */
export function freshInstallFloorApplies(codeVersion: string, floor: string | null = FRESH_INSTALL_FLOOR_VERSION): boolean {
  return floor !== null && compareVersions(codeVersion, floor) >= 0;
}

/** Pure: the versions older than the floor (a value that is not MAJOR.MINOR.PATCH counts as older: fail closed). Sorted, unique. */
export function versionsBelowFloor(versions: readonly string[], floor: string): string[] {
  const below = versions.filter((v) => !isVersion(v) || compareVersions(v, floor) < 0).map((v) => (isVersion(v) ? v : JSON.stringify(String(v).slice(0, 20))));
  return [...new Set(below)].sort();
}

/**
 * H140 (owner decision 2026-12-27 22:55, fresh install only): this release does not upgrade a database written by a release
 * older than the fresh-install floor. The message is exactly the owner's text; `detail` (never a value from the database other
 * than version strings) says why, and is logged separately. Its name maps to outcome `behind` (exit 65, nothing applied) in
 * migrate-on-start.ts outcomeOf and deploy-prepare. --force never skips it.
 */
export class FreshInstallRequiredError extends Error {
  constructor(readonly detail: string) {
    super(FRESH_INSTALL_REQUIRED_MESSAGE);
    this.name = 'FreshInstallRequiredError';
  }
}

export const freshInstallOlderRowsDetail = (older: readonly string[], floor: string, codeVersion: string): string =>
  `the upgrade logbook holds rows written by ${older.join(', ')}, older than the fresh-install floor ${floor}: ${codeVersion} installs only on an empty database or upgrades a database a release at or after ${floor} installed (owner decision H140). --force does not skip this. Nothing was applied.`;

/**
 * Pure, the one fresh-install floor rule (H140), shared by the locked migration runner (every owner-login start, release
 * step and dry run, before anything is applied) and decideUpgradeStart (the upgrade logbook check):
 *   - an upgrade logbook instance row executed by a version older than the floor -> refused, in EVERY target;
 *   - a database that is not a proven fresh install, has migrations pending, and has no instance row executed at or after
 *     the floor (a pre-logbook or pre-floor history, e.g. R254 / R256 / a 0.6.0 that never recorded a row) -> refused, in
 *     EVERY target as well: there is no local / test exemption (review-591 L-1, option (3); the rule takes no target).
 * Returns nothing when the start may go on; throws FreshInstallRequiredError otherwise. `floor` null = no floor (specs that
 * model the pre-floor mechanics only).
 */
export function assertFreshInstallFloor(input: {
  codeVersion: string;
  floor?: string | null;
  /** Every executed_by_version on an instance row of core.upgrade_migration (empty when the table does not exist). */
  instanceVersions: readonly string[];
  /** A proven fresh install (EMPTY / BOOTSTRAP-PARTIAL / the fresh proof / FR-8). */
  fresh: boolean;
  /** Migrations this start would apply (0 = nothing to change; CURRENT / AHEAD). */
  pending: number;
}): void {
  const floor = input.floor === undefined ? FRESH_INSTALL_FLOOR_VERSION : input.floor;
  if (floor === null || !freshInstallFloorApplies(input.codeVersion, floor)) return;
  const older = versionsBelowFloor(input.instanceVersions, floor);
  if (older.length) {
    throw new FreshInstallRequiredError(
      freshInstallOlderRowsDetail(older, floor, input.codeVersion),
    );
  }
  // Review-591 L-1, option (3) (lead OK 2026-12-28): no local / test exemption under the floor. A pre-floor database can hold
  // no instance row (R254 / R256; a release-step or legacy 0.6.0 install), so "no row" never means "built by a harness".
  if (input.fresh || input.pending === 0) return;
  if (input.instanceVersions.length === 0) {
    throw new FreshInstallRequiredError(
      `this database is not a proven fresh install, has ${input.pending} migration(s) pending and no upgrade logbook row of ${floor} or later: it was installed by a release older than the fresh-install floor ${floor} (owner decision H140), or a fresh install that only ever migrated by release steps with CREWFLOW_MIGRATE_ON_START=false, which record no logbook row (that setting must be on for the first start right after a fresh install, before any data exists; once data exists there is no supported path yet, an owner decision). --force does not skip this. Nothing was applied.`,
    );
  }
}

export type UpgradeFromVersions = Readonly<Record<string, readonly string[]>>;

/** The adoption release (B3): the one version that accepts an R254 or R256 history with no logbook rows. */
export const ADOPTION_RELEASE_VERSION = '0.6.0';

/** B3 adoption: the release manifest id (release-floor.ts) → the version its one is_initial row records. */
export const ADOPTION_VERSION_BY_RELEASE: Readonly<Record<string, string>> = Object.freeze({ R254: '0.4.0', R256: '0.5.0' });

export class AppVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppVersionError';
  }
}

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

export function parseVersion(value: string): ParsedVersion {
  const m = VERSION_PATTERN.exec(value);
  if (!m) throw new AppVersionError(`not a MAJOR.MINOR.PATCH version: ${JSON.stringify(value.slice(0, 40))}`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION_PATTERN.test(value);
}

/** -1 / 0 / 1. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  }
  return 0;
}

/**
 * Security review L-2: the published list must be valid versions, strictly ascending, with no duplicate. The upgrade-from
 * rules read its LAST entry (a minor release's list must stay on that entry's line) and, for a patch, the entries of its own
 * line; an out-of-order entry (a backport patch appended after a newer minor) would make either read the wrong version.
 * Throws AppVersionError (config, 64).
 */
export function assertPreviousVersions(previous: readonly string[]): void {
  for (let i = 0; i < previous.length; i += 1) {
    parseVersion(previous[i]!);
    if (i > 0 && compareVersions(previous[i - 1]!, previous[i]!) >= 0) {
      throw new AppVersionError(
        `CREWFLOW_PREVIOUS_VERSIONS must be strictly ascending with no duplicate: ${previous[i - 1]} is followed by ${previous[i]}. Refusing.`,
      );
    }
  }
}

/** `<major>-<minor>`: the upgrade-commands folder of a version (Twenty `upgrade-version-command/<major-minor>/`). */
export function majorMinorKey(version: string): string {
  const v = parseVersion(version);
  return `${v.major}-${v.minor}`;
}

/**
 * A PATCH release (PATCH > 0, e.g. 0.6.1). Upgrade commands are per minor release and belong to its `.0` (Twenty: the
 * commands live in `upgrade-version-command/<major-minor>/` and a patch runs none): a patch release carries NO upgrade
 * command, NO workspace command and NO structure level. Throws AppVersionError on anything that is not MAJOR.MINOR.PATCH.
 */
export function isPatchRelease(version: string): boolean {
  return parseVersion(version).patch > 0;
}

/** The minor release a version belongs to (`M.m.0`): the one release of that line that owns the `M-m` command bundle. */
export function minorReleaseOf(version: string): string {
  const v = parseVersion(version);
  return `${v.major}.${v.minor}.0`;
}

/**
 * Fail closed (config, 64): the reviewed upgrade-from list of the MINOR release `codeVersion` (see
 * CREWFLOW_UPGRADE_FROM_VERSIONS). Returns the list. Pure.
 */
export function assertUpgradeFromList(
  codeVersion: string,
  list: readonly string[] | undefined,
  previous: readonly string[],
  floor: string | null = FRESH_INSTALL_FLOOR_VERSION,
): readonly string[] {
  const where = `CREWFLOW_UPGRADE_FROM_VERSIONS['${codeVersion}']`;
  // H140: the fresh-install floor upgrades from nothing; its entry must be present and EMPTY (a listed version would reopen an
  // upgrade from a release older than the floor). A release after the floor lists only versions at or after the floor.
  if (floor !== null && codeVersion === floor) {
    if (!Array.isArray(list)) throw new AppVersionError(`${where} is missing: the fresh-install floor ${floor} needs an explicit empty list. Refusing.`);
    if (list.length !== 0) {
      throw new AppVersionError(`${where} lists ${list.join(', ')}, but ${floor} is the fresh-install floor: it upgrades from nothing (owner decision H140). Refusing.`);
    }
    return list;
  }
  if (!Array.isArray(list) || list.length === 0) {
    throw new AppVersionError(`${where} is missing: every minor release lists the versions it upgrades from (an explicit, reviewed list). Refusing.`);
  }
  for (let i = 0; i < list.length; i += 1) {
    const v = list[i]!;
    parseVersion(v);
    if (i > 0 && compareVersions(list[i - 1]!, v) >= 0) throw new AppVersionError(`${where} must be strictly ascending with no duplicate: ${list[i - 1]} is followed by ${v}. Refusing.`);
    if (compareVersions(v, codeVersion) >= 0) throw new AppVersionError(`${where} lists ${v}, which is not older than ${codeVersion}. Refusing.`);
    if (!previous.includes(v)) throw new AppVersionError(`${where} lists ${v}, which is not a published version (CREWFLOW_PREVIOUS_VERSIONS). Refusing.`);
    if (freshInstallFloorApplies(codeVersion, floor) && compareVersions(v, floor!) < 0) {
      throw new AppVersionError(`${where} lists ${v}, which is older than the fresh-install floor ${floor} (owner decision H140). Refusing.`);
    }
  }
  if (codeVersion === ADOPTION_RELEASE_VERSION) {
    const adoptable = [...Object.values(ADOPTION_VERSION_BY_RELEASE)].sort(compareVersions);
    if (list.join(',') !== adoptable.join(',')) {
      throw new AppVersionError(`${where} must be exactly the adoptable histories ${adoptable.join(', ')} (the adoption release). Refusing.`);
    }
    return list;
  }
  const last = previous[previous.length - 1];
  const line = last ? minorReleaseOf(last) : null;
  for (const v of list) {
    if (minorReleaseOf(v) !== line) {
      throw new AppVersionError(
        `${where} lists ${v}, which is not on the previous minor line (${line ?? 'none'}): ${codeVersion} runs only its own commands, so an upgrade from ${v} would skip the commands of the releases in between. Refusing.`,
      );
    }
  }
  return list;
}

/**
 * The versions the code may upgrade FROM (B3).
 *
 * A MINOR release (`M.m.0`, the adoption release 0.6.0 included) accepts exactly the versions on its reviewed list in
 * CREWFLOW_UPGRADE_FROM_VERSIONS (owner decision 2026-11-18: 0.7.0 upgrades from any published 0.6.x it lists; this replaces
 * the earlier "only the last CREWFLOW_PREVIOUS_VERSIONS entry" rule). A missing or invalid list refuses (AppVersionError, 64).
 *
 * A patch release M.m.p (p > 0) has no step of its own beyond its migrations step, so it accepts every EARLIER published
 * version of its own minor line (M.m.0 … M.m.(p-1)); with an append-only list that set already holds the last entry. It
 * never accepts another minor line: the minor release's own commands (and, for 0.6.x, the adoption) run only on the `.0`,
 * so a jump from the previous minor straight to a patch would skip them. Fail closed: a patch whose `.0` is not a
 * published previous version refuses (AppVersionError, config 64), like an unbumped version.
 */
export function upgradeFromVersions(
  codeVersion: string,
  previous: readonly string[] = CREWFLOW_PREVIOUS_VERSIONS,
  upgradeFrom: UpgradeFromVersions = CREWFLOW_UPGRADE_FROM_VERSIONS,
  floor: string | null = FRESH_INSTALL_FLOOR_VERSION,
): string[] {
  if (isPatchRelease(codeVersion)) {
    const line = minorReleaseOf(codeVersion);
    if (!previous.includes(line)) {
      throw new AppVersionError(
        `the patch release ${codeVersion} needs its minor release ${line} in CREWFLOW_PREVIOUS_VERSIONS (a patch upgrades only from its own minor line). Refusing.`,
      );
    }
    // H140: a patch of a line below the floor is never built on main; were it, the floor still applies (nothing below it).
    return previous.filter((v) => minorReleaseOf(v) === line && compareVersions(v, codeVersion) < 0 && !(freshInstallFloorApplies(codeVersion, floor) && compareVersions(v, floor!) < 0));
  }
  const own = Object.prototype.hasOwnProperty.call(upgradeFrom, codeVersion) ? upgradeFrom[codeVersion] : undefined;
  return [...assertUpgradeFromList(codeVersion, own, previous, floor)];
}

/**
 * Twenty TWENTY_CROSS_UPGRADE_SUPPORTED_VERSIONS: the versions an upgrade to `codeVersion` is supported from, plus the code
 * version itself (a resumed or repeated start). Pure; throws as upgradeFromVersions.
 */
export function crossUpgradeSupportedVersions(
  codeVersion: string,
  previous: readonly string[] = CREWFLOW_PREVIOUS_VERSIONS,
  upgradeFrom: UpgradeFromVersions = CREWFLOW_UPGRADE_FROM_VERSIONS,
  floor: string | null = FRESH_INSTALL_FLOOR_VERSION,
): string[] {
  return [...upgradeFromVersions(codeVersion, previous, upgradeFrom, floor), codeVersion];
}

/** The workspace root package.json (the one with `workspaces`), walking up from `start`. */
function findRootPackageJson(start: string): string | null {
  let dir = start;
  for (let i = 0; i < 12; i += 1) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { workspaces?: unknown };
        if (parsed.workspaces !== undefined) return candidate;
      } catch {
        // not JSON: keep walking
      }
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/**
 * The code's release version: `CREWFLOW_APP_VERSION` (baked into the image) when set, otherwise the root package.json
 * `version`. Anything that is not a strict MAJOR.MINOR.PATCH refuses (fail closed): the upgrade check cannot run on an
 * unknown version. Security review I3: a set CREWFLOW_APP_VERSION that differs from the root package.json shipped with
 * the code refuses too (a runtime override could otherwise claim another release and skip or fake the version check).
 */
export function readAppVersion(env: Record<string, string | undefined> = process.env, start: string = __dirname): string {
  const baked = env[CREWFLOW_APP_VERSION_VAR]?.trim();
  const file = findRootPackageJson(start);
  if (baked) {
    if (!isVersion(baked)) throw new AppVersionError(`${CREWFLOW_APP_VERSION_VAR} must be MAJOR.MINOR.PATCH (no leading zeros). Refusing.`);
    // Review R3: fail closed when the shipped package.json cannot be found (nothing to compare the override with).
    if (!file) throw new AppVersionError(`${CREWFLOW_APP_VERSION_VAR} is set but this code's root package.json was not found, so the value cannot be verified. Refusing.`);
    const shipped = (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version;
    if (shipped !== baked) {
      throw new AppVersionError(`${CREWFLOW_APP_VERSION_VAR} (${baked}) differs from this code's release version (${String(shipped).slice(0, 20)}). Remove the override. Refusing.`);
    }
    return baked;
  }
  if (!file) throw new AppVersionError(`${CREWFLOW_APP_VERSION_VAR} is not set and the root package.json was not found. Refusing.`);
  const version = (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version;
  if (!isVersion(version)) throw new AppVersionError(`the root package.json version is not MAJOR.MINOR.PATCH. Refusing.`);
  return version;
}
