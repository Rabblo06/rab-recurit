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
 * 0.7.0 appended by the 0.8.0 release (#353, DRAFT). 0.7.0 was never published (owner fact, H37 / H83, 2026-12-26; see
 * UNPUBLISHED_MINOR_RELEASES), but it STAYS in this list: its bundle (the HWS cutover, workspace levels 22-27) is part of
 * every later sequence (workspace cursors, the fresh-install replay, levels 22-27 before 28). Removing it would break both.
 */
export const CREWFLOW_PREVIOUS_VERSIONS: readonly string[] = Object.freeze(['0.4.0', '0.5.0', '0.6.0', '0.7.0']);

/**
 * H83 (owner decision 2026-12-26 18:20, H37 "0.8.0 accepts an upgrade from 0.6.0"): the MINOR releases of
 * CREWFLOW_PREVIOUS_VERSIONS that were built and released in code but never published as an image, so no real database
 * ever ran them. Rules (assertUpgradeFromList):
 *   - a later release may list a version on an OLDER line only when every minor line in between is in this list;
 *   - a version of an unpublished line is never listed itself (no database can have completed it).
 * A start that skips an unpublished minor runs that minor's steps itself, in the minor's own order, between its own
 * migrations (upgrade-runner.ts phased start, locked-migration-runner.ts phasedApply): migrations up to the minor's
 * release-floor manifest (UNPUBLISHED_MINOR_RELEASE_MANIFESTS), then the minor's instance and workspace steps under the
 * minor's own step names, then the remaining migrations, then the code's own steps. Append only, by owner decision.
 */
export const UNPUBLISHED_MINOR_RELEASES: readonly string[] = Object.freeze(['0.7.0']);

/**
 * H83: the release-floor manifest (release-floor.ts RELEASE_MANIFESTS) of each unpublished minor release: the migration set
 * its steps were built for. Its newest migration is the phased start's boundary.
 */
export const UNPUBLISHED_MINOR_RELEASE_MANIFESTS: Readonly<Record<string, string>> = Object.freeze({ '0.7.0': 'R284' });

/**
 * The versions each MINOR release (`M.m.0`) upgrades FROM: an explicit list, reviewed with that release (owner decision
 * 2026-11-18; Twenty keeps the same kind of explicit list as TWENTY_PREVIOUS_VERSIONS and derives
 * TWENTY_CROSS_UPGRADE_SUPPORTED_VERSIONS from it). Rules (assertUpgradeFromList; AppVersionError = config, exit 64):
 *   - every MINOR code version needs an entry; a missing one refuses every start (fail closed, like an unbumped version);
 *   - each entry is a published version (in CREWFLOW_PREVIOUS_VERSIONS), older than the release, strictly ascending;
 *   - the adoption release 0.6.0 lists exactly its two adoptable histories (R254 = 0.4.0, R256 = 0.5.0);
 *   - any other release lists only versions of the PREVIOUS minor line (e.g. 0.7.0: 0.6.0, 0.6.1, 0.6.2): a release runs only
 *     its own instance commands, so an upgrade from an older line would skip that line's commands. Patches carry no
 *     commands (upgrade-sequence.ts), so every published version of the previous line is safe to list. H83: the one
 *     exception is a line whose newer lines are ALL unpublished (UNPUBLISHED_MINOR_RELEASES): the start then runs the
 *     skipped minors' steps itself (phased start), so nothing is skipped. A version of an unpublished line is never listed;
 *   - a key is a minor release (`M.m.0`); a patch release has no entry (upgradeFromVersions: its own minor line).
 * Append the next release's entry in its release PR, together with the version bump and CREWFLOW_PREVIOUS_VERSIONS; never
 * edit a published release's entry.
 */
export const CREWFLOW_UPGRADE_FROM_VERSIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '0.6.0': Object.freeze(['0.4.0', '0.5.0']),
  // Release 0.7.0 (C3 switched on): every published 0.6.x (owner decision 2026-11-18). Only 0.6.0 was ever published (the
  // 0.6.0 rebuilds kept the version; there is no 0.6.1), so a 0.7.0 start accepts exactly a database that completed 0.6.0.
  '0.7.0': Object.freeze(['0.6.0']),
  // Release 0.8.0 (DRAFT, #353: workspace structure level 28). H83 (owner decision 2026-12-26 18:20): no 0.7.x was ever
  // published (UNPUBLISHED_MINOR_RELEASES), so 0.8.0 upgrades from 0.6.0, the only published 0.6.x. Such a start runs 0.7.0's
  // steps itself before any 0.8.0 migration past 0.7.0's manifest, so the HWS cutover is still done before level 28 adds
  // columns to the core copies (the cutover's column-gap check, lead decision (e)); see upgrade-runner.ts (phased start).
  '0.8.0': Object.freeze(['0.6.0']),
});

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
 * H83: the unpublished-minor list that goes with a release history. The shipped history (the default upgrade-from lists)
 * uses UNPUBLISHED_MINOR_RELEASES; a caller that supplies its own upgrade-from lists (a test's release history) supplies
 * its own unpublished list too, default none (every listed minor published).
 */
export function defaultUnpublishedMinorReleases(upgradeFrom: UpgradeFromVersions): readonly string[] {
  return upgradeFrom === CREWFLOW_UPGRADE_FROM_VERSIONS ? UNPUBLISHED_MINOR_RELEASES : [];
}

/** H83: each entry is a minor release (`M.m.0`), strictly ascending. Throws AppVersionError (config, 64). */
export function assertUnpublishedMinorReleases(unpublished: readonly string[]): void {
  for (let i = 0; i < unpublished.length; i += 1) {
    const v = unpublished[i]!;
    if (isPatchRelease(v)) throw new AppVersionError(`UNPUBLISHED_MINOR_RELEASES lists ${v}, which is not a minor release (M.m.0). Refusing.`);
    if (i > 0 && compareVersions(unpublished[i - 1]!, v) >= 0) throw new AppVersionError(`UNPUBLISHED_MINOR_RELEASES must be strictly ascending with no duplicate. Refusing.`);
  }
}

/**
 * H83, pure: the minor lines of `previous` strictly newer than `from`'s line and older than `codeVersion`'s line, oldest
 * first, as their `M.m.0`. Empty when `from` is on the newest previous line (or is the code version's own line).
 */
export function minorLinesBetween(codeVersion: string, from: string, previous: readonly string[]): string[] {
  const low = minorReleaseOf(from);
  const high = minorReleaseOf(codeVersion);
  const lines = [...new Set(previous.map((v) => minorReleaseOf(v)))].sort(compareVersions);
  return lines.filter((l) => compareVersions(l, low) > 0 && compareVersions(l, high) < 0);
}

/**
 * H83, pure: the unpublished minor releases a start of `codeVersion` from a database that completed `from` must run itself
 * (in order, before the code's own steps): every minor line between the two. Each of them must be unpublished, or the
 * upgrade-from list that accepted `from` was invalid (AppVersionError, 64). ['0.7.0'] for 0.8.0 from 0.6.0; always [] for a
 * patch release and for the adoption release 0.6.0.
 */
export function skippedMinorReleases(
  codeVersion: string,
  from: string,
  previous: readonly string[] = CREWFLOW_PREVIOUS_VERSIONS,
  unpublished: readonly string[] = UNPUBLISHED_MINOR_RELEASES,
): string[] {
  // A patch never changes line; the adoption release accepts its two adoptable histories by design (nothing to run for them).
  if (isPatchRelease(codeVersion) || codeVersion === ADOPTION_RELEASE_VERSION) return [];
  const between = minorLinesBetween(codeVersion, from, previous);
  const published = between.filter((l) => !unpublished.includes(l));
  if (published.length) {
    throw new AppVersionError(`an upgrade of ${codeVersion} from ${from} would skip the published minor release(s) ${published.join(', ')}. Refusing.`);
  }
  return between;
}

/**
 * Fail closed (config, 64): the reviewed upgrade-from list of the MINOR release `codeVersion` (see
 * CREWFLOW_UPGRADE_FROM_VERSIONS). Returns the list. Pure.
 */
export function assertUpgradeFromList(
  codeVersion: string,
  list: readonly string[] | undefined,
  previous: readonly string[],
  unpublished: readonly string[] = UNPUBLISHED_MINOR_RELEASES,
): readonly string[] {
  const where = `CREWFLOW_UPGRADE_FROM_VERSIONS['${codeVersion}']`;
  assertUnpublishedMinorReleases(unpublished);
  if (!Array.isArray(list) || list.length === 0) {
    throw new AppVersionError(`${where} is missing: every minor release lists the versions it upgrades from (an explicit, reviewed list). Refusing.`);
  }
  for (let i = 0; i < list.length; i += 1) {
    const v = list[i]!;
    parseVersion(v);
    if (i > 0 && compareVersions(list[i - 1]!, v) >= 0) throw new AppVersionError(`${where} must be strictly ascending with no duplicate: ${list[i - 1]} is followed by ${v}. Refusing.`);
    if (compareVersions(v, codeVersion) >= 0) throw new AppVersionError(`${where} lists ${v}, which is not older than ${codeVersion}. Refusing.`);
    if (!previous.includes(v)) throw new AppVersionError(`${where} lists ${v}, which is not a published version (CREWFLOW_PREVIOUS_VERSIONS). Refusing.`);
    // H83: no database can have completed a version of a line that was never published.
    if (unpublished.includes(minorReleaseOf(v))) {
      throw new AppVersionError(`${where} lists ${v}, whose minor release ${minorReleaseOf(v)} was never published (UNPUBLISHED_MINOR_RELEASES). Refusing.`);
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
    if (minorReleaseOf(v) === line) continue;
    // H83: an older line is allowed only when every minor line between it and the code is unpublished (the start then runs
    // those minors' steps itself). A published line in between would be skipped: refused, as before.
    const between = minorLinesBetween(codeVersion, v, previous);
    const published = between.filter((l) => !unpublished.includes(l));
    if (!between.length || published.length) {
      throw new AppVersionError(
        `${where} lists ${v}, which is not on the previous minor line (${line ?? 'none'}): ${codeVersion} runs only its own commands, so an upgrade from ${v} would skip the commands of the releases in between${published.length ? ` (${published.join(', ')} published)` : ''}. Refusing.`,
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
  unpublished: readonly string[] = defaultUnpublishedMinorReleases(upgradeFrom),
): string[] {
  if (isPatchRelease(codeVersion)) {
    const line = minorReleaseOf(codeVersion);
    if (!previous.includes(line)) {
      throw new AppVersionError(
        `the patch release ${codeVersion} needs its minor release ${line} in CREWFLOW_PREVIOUS_VERSIONS (a patch upgrades only from its own minor line). Refusing.`,
      );
    }
    return previous.filter((v) => minorReleaseOf(v) === line && compareVersions(v, codeVersion) < 0);
  }
  const own = Object.prototype.hasOwnProperty.call(upgradeFrom, codeVersion) ? upgradeFrom[codeVersion] : undefined;
  return [...assertUpgradeFromList(codeVersion, own, previous, unpublished)];
}

/**
 * Twenty TWENTY_CROSS_UPGRADE_SUPPORTED_VERSIONS: the versions an upgrade to `codeVersion` is supported from, plus the code
 * version itself (a resumed or repeated start). Pure; throws as upgradeFromVersions.
 */
export function crossUpgradeSupportedVersions(
  codeVersion: string,
  previous: readonly string[] = CREWFLOW_PREVIOUS_VERSIONS,
  upgradeFrom: UpgradeFromVersions = CREWFLOW_UPGRADE_FROM_VERSIONS,
  unpublished: readonly string[] = defaultUnpublishedMinorReleases(upgradeFrom),
): string[] {
  return [...upgradeFromVersions(codeVersion, previous, upgradeFrom, unpublished), codeVersion];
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
