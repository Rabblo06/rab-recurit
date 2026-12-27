/**
 * OWNER-DB-ULTIMATE Part B3: the previous-version check, Twenty's model (twentyhq/twenty @ eedb0a73
 * `database/commands/run-instance-commands.command.ts:124-168`, re-implemented, not copied):
 *   - `--force` skips ONLY this check (:127-133) and the run records forced = true;
 *   - a fresh install skips it (:135-140, "no provisioned workspace");
 *   - the accepted previous versions: Twenty reads the last TWENTY_PREVIOUS_VERSIONS entry here (:142-143) and supports an
 *     upgrade from every TWENTY_CROSS_UPGRADE_SUPPORTED_VERSIONS entry in its sequence runner; Crewflow keeps an explicit,
 *     reviewed list per MINOR release (upgrade-version.ts CREWFLOW_UPGRADE_FROM_VERSIONS, owner decision 2026-11-18: e.g.
 *     0.7.0 from any published 0.6.x it lists; 0.6.0, the adoption release, from 0.4.0 (R254) and 0.5.0 (R256)); a patch
 *     release (0.6.1) accepts the earlier published versions of its own minor line (0.6.0) and refuses (64) when its minor
 *     .0 is not published;
 *   - Twenty skips the check when there is nothing recorded (:145-152); Crewflow's analogue is the ONE-TIME adoption of an
 *     R254 / R256 history (B3): one is_initial row at 0.4.0 / 0.5.0, then the upgrade in the same start; only 0.6.0 adopts;
 *   - otherwise "version X is complete" (the last step of X has a completed latest attempt) must hold for an accepted
 *     previous version, or for the code's own version (a resumed or repeated start), else refuse (:154-167): exit 65,
 *     nothing applied;
 *   - Twenty's gate asks whether the instance is AT OR PAST the previous version's last step (:154-158,
 *     areAllWorkspacesAtCommand) and never looks at the current version's failed attempts. So an instance an earlier
 *     UNFORCED start already moved on to the code's version (a step row of that version, completed or failed) is past the
 *     gate: a migration or post-check failure inside the version is retried, never refused 65 (CI POST-1: a fresh 0.6.0
 *     install whose later start failed its post-check). Forced rows do not count.
 *   - a PATCH release resumes its minor .0 (owner decision 2026-11-18; Twenty upgrade-sequence-runner.service.ts:98-247 resumes
 *     from the failed step, "Rerun the upgrade to resume from this step"): when an unforced start already moved the instance
 *     on to the .0 (it passed this check then) and every READY workspace has a logbook row, the patch continues and re-runs
 *     the .0's incomplete steps under their own names (upgrade-runner.ts afterApply). A workspace with no row at all is never
 *     resumed by a patch (only 0.6.0 adopts): still refused 65.
 * Pure: the caller reads the facts on the locked session first.
 */
import type { LedgerAttribution } from '../../../database/typeorm/scripts/migrate/owner-login/release-floor';
import {
  ADOPTION_RELEASE_VERSION,
  ADOPTION_VERSION_BY_RELEASE,
  AppVersionError,
  assertPreviousVersions,
  compareVersions,
  CREWFLOW_PREVIOUS_VERSIONS,
  CREWFLOW_UPGRADE_FROM_VERSIONS,
  crossUpgradeSupportedVersions,
  FRESH_INSTALL_FLOOR_VERSION,
  FreshInstallRequiredError,
  freshInstallFloorApplies,
  freshInstallOlderRowsDetail,
  isPatchRelease,
  minorReleaseOf,
  UpgradeFromVersions,
  upgradeFromVersions,
  versionsBelowFloor,
} from './upgrade-version';
import { migrationsStepName } from './upgrade-sequence';

// H140: the floor rule lives in upgrade-version.ts (no heavy imports: the locked migration runner reads it too); re-exported.
export { assertFreshInstallFloor, FreshInstallRequiredError } from './upgrade-version';

/** Refused by the previous-version check. Mapped to outcome `behind` (exit 65) in migrate-on-start.ts outcomeOf. */
export class UpgradeVersionTooOldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpgradeVersionTooOldError';
  }
}

export interface UpgradeStartFacts {
  codeVersion: string;
  /** A proven fresh install (EMPTY / BOOTSTRAP-PARTIAL / fresh proof): no check, like Twenty :135-140. */
  fresh: boolean;
  /** Only from the manual `upgrade --force` command. */
  force: boolean;
  /** Whether core.upgrade_migration exists now (before this run's migrations). */
  ledgerExists: boolean;
  /** Whether it holds any instance row. */
  hasInstanceRows: boolean;
  /** An earlier unforced start recorded a step row of the code version (it passed this check then). */
  codeVersionStarted?: boolean;
  /** version → "the last step of that version has a completed latest attempt", for every version asked about. */
  complete: Readonly<Record<string, boolean>>;
  /** Versions on instance rows that are newer than the code (an image rollback). */
  newerVersions: readonly string[];
  /** The release attribution of core.migrations (release-floor.ts attributeLedger), or null when not computed. */
  attribution: LedgerAttribution | null;
  /** Targets the release floor does not restrict (local / test): an unattributable history is allowed, unrecorded. */
  unrestrictedTarget: boolean;
  previousVersions?: readonly string[];
  /** The reviewed upgrade-from lists (default CREWFLOW_UPGRADE_FROM_VERSIONS). */
  upgradeFrom?: UpgradeFromVersions;
  /**
   * H140: every executed_by_version on an instance row (completed or not, forced or not, is_initial included). Default: the
   * versions named by `newerVersions` only (a caller that does not read them cannot claim a floor pass: see decideUpgradeStart).
   */
  instanceVersions?: readonly string[];
  /** H140: the fresh-install floor (default FRESH_INSTALL_FLOOR_VERSION; null only in specs modelling pre-floor mechanics). */
  freshInstallFloor?: string | null;
  /**
   * A PATCH code version only: an earlier UNFORCED start recorded an instance row of its minor .0 (that start passed this
   * check), and every READY workspace has a logbook row. The patch then resumes the .0's incomplete steps.
   */
  minorReleaseResumable?: boolean;
}

export type UpgradeStartDecision =
  | { kind: 'fresh'; reason: string }
  | { kind: 'adopt'; initialName: string; initialVersion: string; reason: string }
  | { kind: 'continue'; from: string; reason: string }
  | { kind: 'rollback'; newer: string[]; reason: string }
  | { kind: 'forced'; reason: string }
  | { kind: 'unchecked'; reason: string };

/**
 * The versions whose completeness the decision needs (the caller reads exactly these). An accepted previous PATCH version
 * also needs its minor release (`M.m.0`): the patch carries no step of the .0, so "the patch is complete" says nothing about
 * the .0's commands (security review M-1, see effectiveComplete).
 */
export function versionsToCheck(
  codeVersion: string,
  previous: readonly string[] = CREWFLOW_PREVIOUS_VERSIONS,
  upgradeFrom: UpgradeFromVersions = CREWFLOW_UPGRADE_FROM_VERSIONS,
  floor: string | null = FRESH_INSTALL_FLOOR_VERSION,
): string[] {
  assertPreviousVersions(previous);
  const supported = crossUpgradeSupportedVersions(codeVersion, previous, upgradeFrom, floor);
  const from = supported.filter((v) => v !== codeVersion);
  return [...new Set([...from, ...from.filter((v) => isPatchRelease(v)).map((v) => minorReleaseOf(v)), codeVersion])];
}

/**
 * Security review M-1: a PREVIOUS patch version counts as complete only when its minor release is complete too. A patch
 * owns only its migrations step, so a `--force`d patch start completes it while a workspace may still be short of the .0's
 * last workspace command; without this the next minor would accept the patch and never re-check the .0. The code version's
 * own entry is never folded (a repeated start of the patch itself still continues). A missing .0 entry counts as false.
 */
export function effectiveComplete(codeVersion: string, complete: Readonly<Record<string, boolean>>): Record<string, boolean> {
  const out: Record<string, boolean> = { ...complete };
  for (const v of Object.keys(complete)) {
    if (v !== codeVersion && isPatchRelease(v)) out[v] = complete[v] === true && complete[minorReleaseOf(v)] === true;
  }
  return out;
}

export function decideUpgradeStart(f: UpgradeStartFacts): UpgradeStartDecision {
  const previous = f.previousVersions ?? CREWFLOW_PREVIOUS_VERSIONS;
  // L-2: the published list is strictly ascending and duplicate-free (AppVersionError, config 64), before anything else.
  assertPreviousVersions(previous);
  const last = previous[previous.length - 1];
  if (last && compareVersions(f.codeVersion, last) <= 0) {
    throw new AppVersionError(
      `the code version ${f.codeVersion} is not newer than the last published version ${last}: the release version was not bumped. Refusing.`,
    );
  }
  // Before any outcome (fresh and rollback included): a patch release whose minor .0 is not published, or a minor release
  // without a valid reviewed upgrade-from list, refuses (config, 64).
  const floor = f.freshInstallFloor === undefined ? FRESH_INSTALL_FLOOR_VERSION : f.freshInstallFloor;
  const from = upgradeFromVersions(f.codeVersion, previous, f.upgradeFrom ?? CREWFLOW_UPGRADE_FROM_VERSIONS, floor);
  const floorApplies = freshInstallFloorApplies(f.codeVersion, floor);
  // H140, before every outcome (fresh, rollback and --force included): a logbook row older than the floor refuses.
  if (floorApplies) {
    const older = versionsBelowFloor([...(f.instanceVersions ?? []), ...f.newerVersions], floor!);
    if (older.length) {
      throw new FreshInstallRequiredError(
        freshInstallOlderRowsDetail(older, floor!, f.codeVersion),
      );
    }
  }
  if (f.newerVersions.length) {
    return { kind: 'rollback', newer: [...f.newerVersions], reason: `the logbook holds newer version(s) ${f.newerVersions.join(', ')} than this image (${f.codeVersion}): rollback, nothing recorded` };
  }
  if (f.fresh) return { kind: 'fresh', reason: 'fresh install: no previous-version check' };

  if (f.ledgerExists && f.hasInstanceRows) {
    const complete = effectiveComplete(f.codeVersion, f.complete);
    const done = [...from, f.codeVersion].find((v) => complete[v] === true);
    if (done) return { kind: 'continue', from: done, reason: done === f.codeVersion ? `${done} is already complete` : `previous version ${done} is complete` };
    if (f.codeVersionStarted) return { kind: 'continue', from: f.codeVersion, reason: `${f.codeVersion} was already started by an unforced run (past the previous-version check); retrying it` };
    if (isPatchRelease(f.codeVersion) && f.minorReleaseResumable === true) {
      const minor = minorReleaseOf(f.codeVersion);
      return {
        kind: 'continue',
        from: minor,
        reason: `${minor} was already started by an unforced run (past the previous-version check) but is not complete; ${f.codeVersion} resumes its incomplete steps under their own names`,
      };
    }
    if (f.force) return { kind: 'forced', reason: `--force: the previous-version check is skipped (none of ${from.join(', ') || f.codeVersion} is complete)` };
    if (floorApplies && from.length === 0) {
      // Only rows of the floor release itself (none older: refused above), none completed and no unforced start: an earlier
      // --force start of this release. Refused as any database this release did not install.
      throw new FreshInstallRequiredError(
        `the upgrade logbook holds rows of ${f.codeVersion} but no completed or unforced start of it, and ${f.codeVersion} is the fresh-install floor: it upgrades from nothing (owner decision H140). Nothing was applied.`,
      );
    }
    const accepted = isPatchRelease(f.codeVersion)
      ? `${from.join(' or ')} (a patch upgrades only from its own minor line)`
      : `any version ${f.codeVersion} upgrades from (${from.join(', ')}: its reviewed list in CREWFLOW_UPGRADE_FROM_VERSIONS)`;
    throw new UpgradeVersionTooOldError(
      `the database has not completed ${accepted}, which is needed before ${f.codeVersion}. Upgrade through a listed release first, or run the manual command \`upgrade --force\` (not recommended). Nothing was applied.`,
    );
  }

  // No instance row yet: Twenty's "nothing recorded" case. Only the adoption release adopts (B3).
  const attribution = f.attribution;
  if (floorApplies) {
    // H140: a release at or after the floor never adopts and --force never skips this: a history with no logbook row was
    // written by a release older than the floor. local / test keeps the harness exemption (as the release floor).
    if (f.unrestrictedTarget) return { kind: 'unchecked', reason: 'local / test target: an unattributable history is allowed (as the release floor), no is_initial row' };
    throw new FreshInstallRequiredError(
      `this database has a migration history but no upgrade logbook row (${attribution === null ? 'its history could not be attributed' : attribution.kind === 'release' ? `history ${attribution.release}` : `history ${attribution.kind}: ${attribution.detail}`}): it was installed by a release older than the fresh-install floor ${floor} (owner decision H140). --force does not skip this. Nothing was applied.`,
    );
  }
  if (f.codeVersion === ADOPTION_RELEASE_VERSION && attribution?.kind === 'release') {
    const version = ADOPTION_VERSION_BY_RELEASE[attribution.release];
    if (version) {
      return {
        kind: 'adopt',
        initialName: migrationsStepName(version),
        initialVersion: version,
        reason: `adopting a ${attribution.release} history as ${version} (one is_initial row)${attribution.beyond.length ? `, resuming ${attribution.beyond.length} later migration(s)` : ''}`,
      };
    }
  }
  if (f.force) return { kind: 'forced', reason: '--force: an unadoptable history, the previous-version check is skipped (no is_initial row)' };
  if (f.unrestrictedTarget) return { kind: 'unchecked', reason: 'local / test target: an unattributable history is allowed (as the release floor), no is_initial row' };
  const what =
    f.codeVersion !== ADOPTION_RELEASE_VERSION
      ? `only ${ADOPTION_RELEASE_VERSION} adopts a database without logbook rows (strict from then on)`
      : attribution === null
        ? 'its migration history could not be attributed'
        : attribution.kind === 'release'
          ? `its history ${attribution.release} is not an adoptable release`
          : `its migration history is ${attribution.kind} (${attribution.detail})`;
  throw new UpgradeVersionTooOldError(`refusing to upgrade this database to ${f.codeVersion}: ${what}. Nothing was applied.`);
}
