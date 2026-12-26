/**
 * OWNER-DB-ULTIMATE Part B3: the upgrade sequence on the LOCKED migration session (the migrate-on-start child and the
 * manual `upgrade --force` command). Twenty: `database/commands/run-instance-commands.command.ts:124-180` (check, then
 * the pending TypeORM migrations, then the instance commands, each recorded by `upgrade-migration.service.ts`).
 * Re-implemented, not copied.
 *
 * Order of one start, every step with the migration lock held:
 *   1. beforeApply   read the logbook ('status' scope), decide (upgrade-version-check.ts); a refusal throws before anything
 *                    is applied (exit 65);
 *   2. (the runner applies the pending TypeORM migrations and runs the post-checks)
 *   3. afterApply    adoption: the one is_initial row; then `<v>_TypeOrmMigrations` completed (unless its latest attempt is
 *                    already completed); then each command of <v> whose latest attempt is not completed: run it, record
 *                    completed or failed. A failed COMMAND stops the sequence and is reported (warn and serve, exit 70);
 *   on a migration or post-check failure: `<v>_TypeOrmMigrations` failed (attempt + 1) when the table exists, then the
 *   failure propagates (refuse, exit 66 / 68). A crash writes no row: the step re-runs on the next start.
 * Every row of a forced run has forced = true. Rows are written in their own short transactions (withUpgradeScope), never
 * inside a migration's transaction, so a failed migration's rollback cannot take its own failure row with it.
 *
 * OWNER-DB-ULTIMATE Part D: after the instance commands of <v> completed, the WORKSPACE commands of <v> run once per workspace
 * (workspace-command-runner.ts; Twenty upgrade-sequence-runner.service.ts:180-211), and on the adoption release every READY
 * workspace without a logbook row is adopted (one is_initial row). A failed workspace step is reported like a failed command
 * (warn and serve, exit 70); the other workspaces are not affected. The previous-version check also needs every workspace to
 * have completed the previous version's last workspace command (Twenty run-instance-commands.command.ts:124-168).
 *
 * PATCH releases (owner decision 2026-11-18, Twenty upgrade-sequence-runner.service.ts:98-247 "Rerun the upgrade to resume
 * from this step" + resumeWorkspaceCommandsFromCursors): a patch carries no command of its own; it resumes its minor .0. Every
 * .0 instance COMMAND whose latest attempt is not completed runs again under the .0's own step name, recorded with
 * executed_by_version = the patch. ORDER INVARIANT (review R1 of #240; Twenty runs migrations as steps of the sequence): the
 * .0's commands run in beforeApply, BEFORE any migration of this start is applied (never after this start's migrations; on
 * the .0 schema unless an earlier --force or fresh patch start applied later ones), and only when the .0's migrations step
 * is completed (nothing maps a migration to a release, so that step is the proof that every migration the .0 ships is
 * applied). Then the migrations apply, then (afterApply) the patch's own migrations step is recorded and the workspace pass
 * runs. If a .0 command fails again with migrations pending: an unforced start is refused (MinorReleaseResumeFailedError,
 * exit 66, fail closed: this code cannot serve with its migrations unapplied); a --force start goes on (review B of #240:
 * the migrations apply and it serves degraded, exit 70, every row forced; the blocked workspace stays 503). With nothing
 * pending it serves degraded (exit 70). A degraded start does not record the patch's own step. Release 0.7.0: a .0 command
 * that DEFERS on that retry (returns `{ deferred }`, e.g. the HWS cutover with HWS off and nothing pending) is not complete
 * either, but it is no failure: with migrations pending an unforced start is refused the same way (66; the error carries
 * `deferred: true`; nothing applied, nothing recorded); a --force start records ONE forced marker for the step (a 'failed'
 * attempt, error `DeferredUnderForce: ...`; it keeps #240's forced trace, so the later retry on the schema this start moves
 * past the .0 is recorded forced too, and /readyz reads 'failed' meanwhile), applies the migrations and ends there: no patch
 * migrations step, no workspace pass, outcome ok (exit 0, "schema current"; no command FAILED). With nothing pending a
 * deferral records nothing and stops the start the same way (exit 0). A .0 command left with its
 * migrations step incomplete refuses 65 ("Nothing was applied") unless --force: the hotfix case (a .0 migration failed and
 * the patch ships the fix) therefore needs --force when the .0 has instance commands, because the .0's commands must not
 * run on a schema whose .0 migrations are not all applied, and the patch can only apply them together with its own. Two documented exceptions run the .0's
 * commands AFTER every migration (afterApply): a start with no instance row yet (fresh install, or an unchecked local / test
 * history: nothing of the .0 has run) and that --force start (logged as a WARNING).
 * H83 PHASED START (owner decision 2026-12-26 18:20; upgrade-version.ts UNPUBLISHED_MINOR_RELEASES): a minor release whose
 * accepted previous version is on an OLDER line (0.8.0 from 0.6.0) skips a minor that was never published (0.7.0). When that
 * minor is not complete, the start runs it itself, in its own order, on the locked session (locked-migration-runner.ts
 * phasedApply): (1) the pending migrations up to the newest of the minor's release-floor manifest (R284), proven to be exactly
 * that set; (2) betweenPhases: the minor's instance steps (its migrations step completed, then the HWS cutover) and its
 * workspace steps only (levels 23-27; WorkspaceCommandRunner throughVersion, blocks kept), all under the minor's own step
 * names with executed_by_version = this code; (3) the remaining migrations; (4) afterApply as usual (this code's own steps,
 * levels 28+). A failed or deferred step in (2) refuses the start (MinorReleaseResumeFailedError, 66) with (3) NOT applied,
 * also under --force: the cutover's column-gap check cannot pass once (3) added columns to the core copies (lead decision
 * (e)). Every phase resumes after a crash: the next start is phased again until the minor is complete (then it is ordinary).
 * A row executed by the skipped minor's own release (a database it ran on; none exists) refuses 65 while it is incomplete.
 * The workspace pass walks each workspace's sequence from its cursor, so a failed .0 WORKSPACE step runs again the same way
 * (that workspace stays blocked until it passes). Every command must be safe to run twice (upgrade-command.ts /
 * workspace-upgrade-command.ts).
 */
import type { LedgerAttribution, ReleaseManifest } from '../../../database/typeorm/scripts/migrate/owner-login/release-floor';
import { RELEASE_MANIFESTS, releaseBoundaryOf, releaseBoundaryProblems } from '../../../database/typeorm/scripts/migrate/owner-login/release-floor';
import { UpgradeCommand, UpgradeCommandHost, UpgradeCommandResult } from './upgrade-commands/upgrade-command';
import { createUpgradeCommandHost } from './upgrade-command-host';
import { isOrganisationCommand } from './upgrade-commands/organisation-upgrade-command';
import { heldBackOrganisations, OrganisationStepReport, runOrganisationStep } from './organisation-command-runner';
import type { WorkspaceUpgradeCommand } from './upgrade-commands/workspace-upgrade-command';
import { UPGRADE_COMMANDS, WORKSPACE_UPGRADE_COMMANDS } from './upgrade-commands/registry';
import {
  getLastAttemptedInstanceStep,
  getWorkspaceCursors,
  hasInstanceRows,
  instanceVersions,
  isLastAttemptCompleted,
  lastInstanceAttemptExecutedBy,
  upgradeRowCounts,
  markAsInstanceInitial,
  recordUpgradeMigration,
  UpgradeSession,
  upgradeLedgerExists,
  versionStartedUnforced,
  withUpgradeScope,
  unforcedInstanceVersions,
  anyForcedInstanceAttempt,
} from './upgrade-migration.service';
import {
  commandsForVersion,
  commandStepName,
  instanceVersionsOfStart,
  lastInstanceStepOfVersion,
  lastWorkspaceStepOfVersion,
  migrationsStepName,
  sequenceForVersions,
} from './upgrade-sequence';
import { assertRegistryKeys } from './upgrade-registry-key';
import {
  decideFreshReplay,
  FRESH_REPLAY_EVIDENCE_SQL,
  freshEvidenceProblems,
  FreshInstallReplayPostCheckError,
  FreshInstallReplayRefusedError,
  FreshReplayEvidence,
  freshReplayVersions,
  onlyOwnFailedMigrationRows,
  unprovenOwedReplay,
  UpgradeRowCounts,
} from './fresh-install-replay';
import { decideUpgradeStart, UpgradeStartDecision, UpgradeVersionTooOldError, versionsToCheck } from './upgrade-version-check';
import {
  ADOPTION_RELEASE_VERSION,
  AppVersionError,
  compareVersions,
  CREWFLOW_PREVIOUS_VERSIONS,
  CREWFLOW_UPGRADE_FROM_VERSIONS,
  defaultUnpublishedMinorReleases,
  isPatchRelease,
  isVersion as isVersionOf,
  minorReleaseOf,
  UNPUBLISHED_MINOR_RELEASE_MANIFESTS,
  UpgradeFromVersions,
} from './upgrade-version';
import { cursorHasCompleted, listReadyWorkspaces, WorkspaceCommandRunner, WorkspaceOutcome, WorkspaceRunOptions } from './workspace-command-runner';
import { codeWorkspaceStructureLevel } from './workspace-structure-level';

/**
 * A PATCH start resumed its minor .0's failed instance command before the migrations (owner decision 2026-11-18, review R1
 * of #240) and the command failed again while migrations of this code are pending: the start is refused (exit 66, outcomeOf
 * default 'migrationFailed'); the patch's migrations are NOT applied and the failed attempt is recorded. The next start retries.
 */
export class MinorReleaseResumeFailedError extends Error {
  constructor(
    message: string,
    /** The .0 step that failed again (a step name, never a message) and the attempt recorded for it. */
    readonly step: string,
    readonly attempt: number | null,
    /** Release 0.7.0: the .0 step DEFERRED (returned `{ deferred }`, not recorded) rather than failed. */
    readonly deferred: boolean = false,
  ) {
    super(message);
    this.name = 'MinorReleaseResumeFailedError';
  }
}

export interface RecordedStep {
  name: string;
  status: 'completed' | 'failed';
  attempt: number;
}

export interface UpgradeRunReport {
  codeVersion: string;
  forced: boolean;
  decision: UpgradeStartDecision['kind'] | null;
  adoptedFrom: string | null;
  recorded: RecordedStep[];
  /** Set when an upgrade COMMAND (instance, or a workspace step / adoption) failed after every migration applied (warn and serve). */
  commandFailure: { name: string; errorName: string; workspaceId?: string; organisationId?: string } | null;
  /**
   * §75 extension: the organisation command passes of this start (step names, organisation ids and error classes only). A
   * failed organisation is held back on its own (recorded in core.upgrade_organisation_step, retried alone by the next start);
   * it never stops the start or the workspace pass, and is reported like a failed workspace (warn and serve, exit 70).
   */
  organisations: OrganisationStepReport[];
  /** Part C3: an instance command wrote, kept or lifted a workspace block marker (the resolver cache epoch must be bumped). */
  commandBlockChanged: boolean;
  /**
   * Release 0.7.0: instance commands that returned `{ deferred }` this start (step names only). Not recorded in the logbook:
   * the step stays incomplete and runs again at the next start (upgrade-command.ts UpgradeCommandResult).
   */
  deferred: string[];
  /**
   * H83: the phased start of this run (null: an ordinary start). `minor` = the never-published minor release whose steps ran
   * between this start's migrations; `between` = how far that got ('done', or the step that stopped the start).
   */
  phased: {
    minor: string;
    manifest: string;
    upToTimestamp: number;
    between: 'pending' | 'done' | 'stopped';
    workspaces: { total: number; upgraded: number; failures: number; blocked: string[] } | null;
  } | null;
  /** Part D: the workspace pass (null when it did not run). Workspace ids and step names only, never a message. */
  workspaces: {
    total: number;
    adopted: number;
    upgraded: number;
    failures: Array<Pick<WorkspaceOutcome, 'workspaceId' | 'status' | 'step' | 'errorClass' | 'attempt' | 'blocked'>>;
    /** D2/D3: workspaces blocked after this run (503, Worker paused). */
    blocked: string[];
    /** D2/D3: a block was written or lifted (the resolver cache epoch must be bumped). */
    blockChanged: boolean;
  } | null;
}

export interface UpgradeRunOptions {
  codeVersion: string;
  force: boolean;
  log: (line: string) => void;
  registry?: Readonly<Record<string, readonly UpgradeCommand[]>>;
  /** Part D: the workspace commands per release (default WORKSPACE_UPGRADE_COMMANDS). */
  workspaceRegistry?: Readonly<Record<string, readonly WorkspaceUpgradeCommand[]>>;
  /** Part D test seams for the workspace pass (integration specs only). */
  workspaceRunner?: Pick<WorkspaceRunOptions, 'lockTimeoutMs' | 'workspaceIds' | 'expectedFingerprint'>;
  /** The published versions before this one (default CREWFLOW_PREVIOUS_VERSIONS). */
  previousVersions?: readonly string[];
  /** The reviewed upgrade-from list per minor release (default CREWFLOW_UPGRADE_FROM_VERSIONS). */
  upgradeFrom?: UpgradeFromVersions;
  /** Test seam (NODE_ENV=test + disposable database only; validated by the caller): this command name fails. */
  testFailCommand?: string | null;
  /** Part C3: the host facts lent to instance commands (default: the real process, upgrade-command-host.ts). */
  host?: UpgradeCommandHost;
  /** Part C3 (review L-4): bumps the resolver cache epoch on demand (migrate-on-start; throws when it cannot). */
  flushBlockCache?: () => Promise<void>;
  /**
   * H83: the never-published minor releases (default UNPUBLISHED_MINOR_RELEASES with the shipped upgrade-from lists; none
   * when `upgradeFrom` is supplied, a test's own release history, unless given here).
   */
  unpublishedMinorReleases?: readonly string[];
  /** H83 test seams: the manifest id of each unpublished minor (default UNPUBLISHED_MINOR_RELEASE_MANIFESTS) and the manifests. */
  unpublishedManifests?: Readonly<Record<string, string>>;
  releaseManifests?: readonly ReleaseManifest[];
}

/** One upgrade run's state, shared by the runner hooks. */
export class UpgradeRun {
  readonly report: UpgradeRunReport;
  private decision: UpgradeStartDecision | null = null;
  /** A patch start already resumed its minor .0's instance commands in beforeApply: 'ok' or 'failed' (null: not done there). */
  private minorResumed: 'ok' | 'failed' | null = null;
  /** Release 0.7.0: the last instance command that returned `{ deferred }` this start, and its reason (log / marker text). */
  private lastDeferral: { name: string; reason: string } | null = null;
  /** Fresh-install replay rule (fresh-install-replay.ts): the earlier releases this fresh install replays (null: none). */
  private freshReplay: string[] | null = null;
  /**
   * FR-8: true only when beforeApply proved THIS start a fresh install left by a migrations-only step (deploy-prepare): the
   * exact branch below that turns `fresh` on for a CURRENT chain. Read by migrationsOnlyFreshInstall (the D6 auto-bind).
   */
  private migrationsOnlyFresh = false;
  /** §75 extension: organisation command steps that ran their full pass this start (their held-back retry waits for the next). */
  private readonly organisationStepsRun = new Set<string>();
  /**
   * H83: the phased start decided in beforeApply (the decision's `skipped`): the never-published minor whose steps run
   * between this start's migrations, the boundary its manifest gives, and whether they ran ('done') this start.
   */
  private phased: { minor: string; manifest: string; upToTimestamp: number; last: string; state: 'pending' | 'done' | 'stopped' } | null = null;

  constructor(private readonly options: UpgradeRunOptions) {
    this.report = { codeVersion: options.codeVersion, forced: options.force, decision: null, adoptedFrom: null, recorded: [], commandFailure: null, organisations: [], commandBlockChanged: false, deferred: [], phased: null, workspaces: null };
  }

  private get registry() {
    return this.options.registry ?? UPGRADE_COMMANDS;
  }

  private get workspaceRegistry() {
    return this.options.workspaceRegistry ?? WORKSPACE_UPGRADE_COMMANDS;
  }

  private get previousVersions(): readonly string[] {
    return this.options.previousVersions ?? CREWFLOW_PREVIOUS_VERSIONS;
  }

  private get upgradeFrom(): UpgradeFromVersions {
    return this.options.upgradeFrom ?? CREWFLOW_UPGRADE_FROM_VERSIONS;
  }

  private get unpublished(): readonly string[] {
    return this.options.unpublishedMinorReleases ?? defaultUnpublishedMinorReleases(this.upgradeFrom);
  }

  private get versions(): string[] {
    return [...this.previousVersions, this.options.codeVersion];
  }

  /**
   * Part D (Twenty run-instance-commands.command.ts:145-158 areAllWorkspacesAtCommand): for every version that has workspace
   * commands, whether every READY workspace has completed its last workspace command. Versions without one are not listed
   * (nothing is read: 0.4.0 / 0.5.0 / 0.6.0 behave exactly as Part B).
   */
  private async workspacesComplete(session: UpgradeSession, versions: readonly string[]): Promise<Record<string, boolean>> {
    const lastSteps = versions
      .map((v) => [v, lastWorkspaceStepOfVersion(v, this.workspaceRegistry)] as const)
      .filter((e): e is readonly [string, string] => e[1] !== null);
    if (!lastSteps.length) return {};
    const { workspaces, cursors } = await this.readyCursors(session);
    const sequence = sequenceForVersions(this.versions, this.registry, this.workspaceRegistry);
    const out: Record<string, boolean> = {};
    for (const [v, step] of lastSteps) out[v] = workspaces.every((w) => cursorHasCompleted(sequence, this.options.codeVersion, cursors.get(w.workspaceId), step));
    return out;
  }

  /** READY workspaces (the test filter applied) and their cursors (the newest logbook row of each), read in 'status' scope. */
  private async readyCursors(session: UpgradeSession) {
    const workspaces = await listReadyWorkspaces(session.query, this.options.workspaceRunner?.workspaceIds);
    const cursors = await withUpgradeScope(session, 'status', (q) => getWorkspaceCursors(q, workspaces.map((w) => w.workspaceId)));
    return { workspaces, cursors };
  }

  /** Twenty checks the PREVIOUS version's workspace segment only: the code version's own workspace steps are this run's job. */
  private previousOnly(versions: readonly string[]): string[] {
    return versions.filter((v) => v !== this.options.codeVersion);
  }

  /** Step 1. Throws UpgradeVersionTooOldError (65) or AppVersionError (64) before anything is applied. */
  async beforeApply(
    session: UpgradeSession,
    input: {
      fresh: boolean;
      attribution: LedgerAttribution | null;
      unrestrictedTarget: boolean;
      /**
       * FR-8 (lead ruling on #353): the classification is CURRENT, so a migrations-only release step (deploy-prepare, which
       * runs the chain without these hooks and writes no logbook row) may have applied the whole chain of an empty database.
       */
      chainCurrent?: boolean;
      /** The migrations this start will apply (the locked runner's pendingBefore). Default none. */
      pendingMigrations?: readonly string[];
      /** H83: this code's migration chain (the loaded migrations); needed to prove a phased start's boundary. */
      code?: readonly string[];
    },
  ): Promise<UpgradeStartDecision> {
    const { codeVersion, force, log } = this.options;
    // Security review L-1: the registry keys are checked first, unconditionally (a fresh or no-ledger start reads no registry
    // before the migrations): a patch key refuses here (config, 64), before any migration is applied.
    assertRegistryKeys(this.registry);
    assertRegistryKeys(this.workspaceRegistry);
    // M-1: versionsToCheck also lists the minor release of an accepted previous patch; its workspace half is read below and
    // decideUpgradeStart folds it into the patch's entry (effectiveComplete).
    const ledgerExists = await upgradeLedgerExists(session.query);
    const toCheck = versionsToCheck(codeVersion, this.previousVersions, this.upgradeFrom, this.unpublished);
    const minor = isPatchRelease(codeVersion) ? minorReleaseOf(codeVersion) : null;
    const facts = ledgerExists
      ? await withUpgradeScope(session, 'status', async (q) => {
          const instance = await hasInstanceRows(q);
          const complete: Record<string, boolean> = {};
          for (const v of toCheck) complete[v] = await isLastAttemptCompleted(q, { name: lastInstanceStepOfVersion(v, this.registry), workspaceId: null });
          const rowVersions = await instanceVersions(q);
          const newer = rowVersions.filter((v) => compareVersions(v, codeVersion) > 0);
          const started = await versionStartedUnforced(q, codeVersion);
          // Review O3 of #240: the .0 counts as started when an unforced, non-initial instance row was executed by the .0 OR by
          // an earlier patch of its line (a fresh 0.7.1 whose 0.7.0 retry failed wrote rows as 0.7.1 only).
          const minorStarted =
            minor !== null && (await unforcedInstanceVersions(q)).some((v) => isVersionOf(v) && minorReleaseOf(v) === minor && compareVersions(v, codeVersion) < 0);
          return { instance, complete, newer, started, minorStarted, rowVersions };
        })
      : { instance: false, complete: {} as Record<string, boolean>, newer: [] as string[], started: false, minorStarted: false, rowVersions: [] as string[] };
    let minorReleaseResumable = false;
    if (ledgerExists) {
      const ws = await this.workspacesComplete(session, this.previousOnly(toCheck));
      for (const [v, done] of Object.entries(ws)) facts.complete[v] = facts.complete[v] === true && done;
      // (b) a patch resumes its .0 only when every READY workspace has a logbook row: a patch never adopts (only 0.6.0 does),
      // so a workspace without one could not be resumed and would only be refused; the start is refused (65) instead.
      if (facts.minorStarted) {
        const { workspaces, cursors } = await this.readyCursors(session);
        minorReleaseResumable = workspaces.every((w) => cursors.has(w.workspaceId));
      }
    }
    // FR-8 (lead ruling on #353): deploy-prepare applies the chain WITHOUT the logbook hooks, so the API start after a
    // deploy-prepare run on an empty database sees CURRENT and an empty logbook. That start is a fresh install when the
    // logbook has no row of any kind and condition (2)'s proof holds now, with every proof table present (zero pages in each,
    // no workspace schema): nothing was ever recorded or written, so nothing can be skipped or run twice. A populated database
    // or one with any logbook row keeps the ordinary decision (65 outside local / test).
    let fresh = input.fresh;
    this.migrationsOnlyFresh = false;
    if (!fresh && input.chainCurrent === true && ledgerExists && !facts.instance) {
      const all = await withUpgradeScope(session, 'status', (q) => upgradeRowCounts(q, { ownMigrationsSteps: [], lineVersions: [] }));
      const problems = all.instance + all.workspace === 0 ? freshEvidenceProblems(await this.freshEvidence(session, 'before'), 'after') : ['the logbook has rows'];
      if (!problems.length) {
        fresh = true;
        this.migrationsOnlyFresh = true;
        log(`upgrade ${codeVersion}: every migration was applied by a migrations-only step (state CURRENT, no logbook row, the fresh-install proof holds): a fresh install`);
      }
    }
    const decision = decideUpgradeStart({
      previousVersions: this.previousVersions,
      upgradeFrom: this.upgradeFrom,
      unpublishedMinorReleases: this.unpublished,
      instanceRowVersions: facts.rowVersions,
      minorReleaseResumable,
      codeVersion,
      fresh,
      force,
      ledgerExists,
      hasInstanceRows: facts.instance,
      codeVersionStarted: facts.started,
      complete: facts.complete,
      newerVersions: facts.newer,
      attribution: input.attribution,
      unrestrictedTarget: input.unrestrictedTarget,
    });
    this.decision = decision;
    this.report.decision = decision.kind;
    if (decision.kind === 'adopt') this.report.adoptedFrom = decision.initialVersion;
    log(`upgrade check (${codeVersion}${force ? ', --force' : ''}): ${decision.kind}: ${decision.reason}`);
    // H83: a phased start (the decision skips a never-published minor that is not complete). Its boundary is proven against
    // this code's chain now, before anything is applied (AppVersionError, config 64, on any mismatch).
    this.phased = null;
    const skipped = decision.kind === 'continue' ? (decision.skipped ?? []) : [];
    if (skipped.length) this.decidePhased(skipped, input.code);
    // FRESH-INSTALL REPLAY RULE (lead ruling on #353, 2026-12-08). A start with no instance row in core.upgrade_migration,
    // whose code has instance commands in an earlier release, replays those earlier releases' instance commands (in release
    // order, before the code version's own, each recorded under its own step name exactly as runInstanceSteps records it) ONLY
    // when ALL of these hold:
    //   (1) the start's decision is 'fresh' (EMPTY, BOOTSTRAP-PARTIAL, a CHAIN-PARTIAL with the fresh-install proof, or a
    //       CURRENT chain with no logbook row whose proof holds, as a migrations-only deploy-prepare run leaves it), or
    //       'continue' when (3)'s exception applies;
    //   (2) the fresh-install proof holds BEFORE the migrations and again AFTER them: zero pages in core.organisation,
    //       core.manager_workspace, core.workspace_schema_registry, core."user" and core.platform_admin, and no
    //       workspace_<32 hex> schema;
    //   (3) no core.upgrade_migration row of any kind (instance or workspace) exists before this run, EXCEPT non-forced
    //       failed attempts of the migrations step of a version of the code's minor line (its .0 up to the code version) that a
    //       version of that line recorded (an earlier start of this same fresh install failed after core.upgrade_migration was
    //       created, possibly under the .0 before a patch);
    //   (4) this start leaves no migration pending.
    // Any other start with no instance row (or only (3)'s exception) and such a code is REFUSED with a clear error and never
    // replays. A start with other instance rows is REFUSED too when an earlier release it replays has no row of its migrations
    // step, the minor line's migrations steps have rows but none completed, and (2)'s proof holds before the migrations (an
    // interrupted fresh install this rule cannot prove). Any other start with such a missing earlier release proceeds (an
    // operator's --force history) and logs one WARNING naming every missing step, on every start. One log line names the
    // decision: fresh-replay, refused-populated ((1) or (2) failed) or refused-prior-upgrade-rows ((3) failed, or the
    // interrupted install it cannot prove).
    // (2)'s AFTER half and (4) are checked in afterApply (fresh-install-replay.ts explains (4)).
    const replay = freshReplayVersions(codeVersion, this.previousVersions, (v) => commandsForVersion(v, this.registry).length);
    const noRows: UpgradeRowCounts = { instance: 0, workspace: 0, ownFailedMigrations: 0, ownMigrations: 0, ownCompletedMigrations: 0 };
    // Review R1 of c6b9e86cb: "own" is the code's MINOR LINE (the .0 and every patch up to the code), so a hotfix 0.8.1 started
    // after a failed fresh 0.8.0 start still sees 0.8.0's failed migrations attempts as (3)'s exception.
    const lineVersions = [...new Set([...this.previousVersions, codeVersion])].filter(
      (v) => isVersionOf(v) && minorReleaseOf(v) === minorReleaseOf(codeVersion) && compareVersions(v, codeVersion) <= 0,
    );
    const rows =
      replay.length && decision.kind !== 'rollback' && ledgerExists
        ? await withUpgradeScope(session, 'status', (q) => upgradeRowCounts(q, { ownMigrationsSteps: lineVersions.map(migrationsStepName), lineVersions }))
        : noRows;
    if (replay.length && decision.kind !== 'rollback' && !onlyOwnFailedMigrationRows(rows)) {
      // Review F1 of ff7342076: other instance rows exist. An earlier release with no row of its migrations step while this
      // code's own migrations step was attempted but never completed is an interrupted fresh install this rule cannot prove.
      const withoutRow: string[] = [];
      // H83: a minor this phased start runs itself is not owed by the fresh-install replay (its steps run between the migrations).
      for (const v of replay.filter((x) => !skipped.includes(x))) {
        if ((await withUpgradeScope(session, 'status', (q) => lastInstanceAttemptExecutedBy(q, migrationsStepName(v)))) === null) withoutRow.push(v);
      }
      // Review R3 (lead ruling): refused only where proof (2) holds BEFORE the migrations (a genuinely fresh or interrupted
      // install). A populated database proceeds exactly as after a forced success, with the WARNING below.
      let unproven = unprovenOwedReplay(rows, withoutRow, codeVersion);
      if (unproven && freshEvidenceProblems(await this.freshEvidence(session, 'before')).length) unproven = null;
      if (unproven) {
        log(`upgrade fresh-install decision: refused-prior-upgrade-rows (${unproven}); earlier release(s) with instance commands: ${replay.join(', ')}`);
        throw new FreshInstallReplayRefusedError(
          'refused-prior-upgrade-rows',
          `refused-prior-upgrade-rows: refusing to start ${codeVersion}: ${unproven}. ${codeVersion} would otherwise skip the instance command(s) of ${withoutRow.join(', ')} for good. ` +
            `Restore the upgrade logbook from the backup this database was upgraded with, or install onto an empty database. Nothing was applied.`,
        );
      }
      if (withoutRow.length) {
        // Lead ruling on review F1: not reopened (an operator --force history), but never silent: one loud line naming every
        // missing earlier-release step.
        const missing = withoutRow.map((v) => {
          const commands = commandsForVersion(v, this.registry);
          const steps = [migrationsStepName(v), ...commands.map((c) => commandStepName(v, c))];
          return `${v} instance steps absent (${steps.join(', ')}), a --force history; ${commands.map((c) => c.name).join(', ')} was not run`;
        });
        log(`WARNING: fresh-install replay: ${missing.join('; ')}`);
      }
    }
    if (replay.length && decision.kind !== 'rollback' && onlyOwnFailedMigrationRows(rows)) {
      const evidence = await this.freshEvidence(session, 'before');
      const verdict = decideFreshReplay({ decisionKind: decision.kind, rows, evidence });
      log(`upgrade fresh-install decision: ${verdict.decision}${verdict.reasons.length ? ` (${verdict.reasons.join('; ')})` : ''}; earlier release(s) with instance commands: ${replay.join(', ')}`);
      if (verdict.decision !== 'fresh-replay') {
        throw new FreshInstallReplayRefusedError(
          verdict.decision,
          `${verdict.decision}: refusing to start ${codeVersion} on a database with no instance row in core.upgrade_migration${rows.ownFailedMigrations ? ` (other than ${rows.ownFailedMigrations} failed attempt(s) of its own migrations step)` : ''} that is not a proven fresh install (${verdict.reasons.join('; ')}). ` +
            `${codeVersion} would otherwise skip the instance command(s) of ${replay.join(', ')}. Restore the upgrade logbook from the backup this database was upgraded with, or install onto an empty database. Nothing was applied.`,
        );
      }
      this.freshReplay = replay;
    }
    if (force) log('WARNING: upgrade --force: the previous-version check is skipped; every logbook row of this run is marked forced');
    // Re-review L2 of 7ba029728: a fresh replay runs the .0's instance commands in afterApply (after every migration) anyway,
    // so the patch's "resume the .0 first" gate does not apply to it (it would refuse 65: the .0's migrations step never completed).
    if (minor !== null && ledgerExists && !this.freshReplay && (decision.kind === 'continue' || decision.kind === 'forced')) {
      await this.resumeMinorBeforeMigrations(session, minor, input.pendingMigrations ?? []);
    }
    return decision;
  }

  /**
   * H83: records the phased start. Exactly one skipped minor is supported (a reviewed shape; more refuses, config 64). Its
   * manifest (UNPUBLISHED_MINOR_RELEASE_MANIFESTS) gives the boundary, and this code's chain at or below it must be exactly
   * that manifest's set (release-floor.ts releaseBoundaryProblems), so the steps between run on the schema they were built for.
   */
  private decidePhased(skipped: readonly string[], code: readonly string[] | undefined): void {
    const { codeVersion, log } = this.options;
    if (skipped.length !== 1) throw new AppVersionError(`upgrade ${codeVersion}: skipping ${skipped.join(', ')}: a phased start supports exactly one never-published minor release. Refusing.`);
    const minor = skipped[0]!;
    const manifests = this.options.unpublishedManifests ?? UNPUBLISHED_MINOR_RELEASE_MANIFESTS;
    const manifest = Object.prototype.hasOwnProperty.call(manifests, minor) ? manifests[minor] : undefined;
    if (!manifest) throw new AppVersionError(`upgrade ${codeVersion}: the never-published ${minor} has no release-floor manifest (UNPUBLISHED_MINOR_RELEASE_MANIFESTS). Refusing.`);
    if (!code || !code.length) throw new AppVersionError(`upgrade ${codeVersion}: a phased start over ${minor} needs this code's migration chain to prove its boundary. Refusing.`);
    const releases = this.options.releaseManifests ?? RELEASE_MANIFESTS;
    const problems = releaseBoundaryProblems(manifest, code, releases);
    if (problems.length) throw new AppVersionError(`upgrade ${codeVersion}: ${minor}'s manifest ${manifest} is not a usable boundary for this code (${problems.slice(0, 3).join('; ')}). Refusing.`);
    const { upToTimestamp, last } = releaseBoundaryOf(manifest, code, releases);
    this.phased = { minor, manifest, upToTimestamp, last, state: 'pending' };
    this.report.phased = { minor, manifest, upToTimestamp, between: 'pending', workspaces: null };
    log(
      `upgrade ${codeVersion}: phased start over the never-published ${minor}: migrations up to ${last} (${manifest}), then ${minor}'s instance and workspace steps under their own names, then the remaining migrations, then ${codeVersion}'s own steps`,
    );
  }

  /** H83: the phased start's boundary (the locked runner's phasedApply), or null for an ordinary start. */
  phasedBoundary(): number | null {
    return this.phased?.state === 'pending' ? this.phased.upToTimestamp : null;
  }

  /**
   * H83, step (2) of a phased start, on the locked session after every migration up to the boundary is applied and before
   * any later one: the skipped minor's instance steps (its migrations step recorded completed, executed_by = this code, then
   * each incomplete command: the HWS cutover), then its WORKSPACE steps only (levels 22-27 for 0.7.0; the workspace runner's
   * throughVersion filter, blocks kept for the code's own pass to lift). A command or workspace step that fails or defers
   * stops the start here: MinorReleaseResumeFailedError (66), the later migrations NOT applied, also under --force, because
   * the cutover cannot run after them (its column-gap check, lead decision (e)). The next start resumes at the first step
   * whose latest attempt is not completed.
   */
  async betweenPhases(session: UpgradeSession): Promise<void> {
    const { codeVersion, log } = this.options;
    const p = this.phased;
    if (!p || p.state !== 'pending') throw new Error('upgrade run: betweenPhases without a pending phased start');
    log(`upgrade ${codeVersion}: phased start: every migration up to ${p.last} is applied; running ${p.minor}'s steps before the remaining migrations`);
    const ok = await this.runInstanceSteps(session, p.minor);
    if (!ok) {
      p.state = 'stopped';
      this.report.phased!.between = 'stopped';
      const failed = this.report.commandFailure;
      const deferral = !failed && this.lastDeferral ? this.lastDeferral : null;
      const attempt = failed ? (this.report.recorded.filter((r) => r.name === failed.name && r.status === 'failed').slice(-1)[0]?.attempt ?? null) : null;
      const step = failed?.name ?? deferral?.name ?? p.minor;
      throw new MinorReleaseResumeFailedError(
        `${step} ${deferral ? `was deferred (${deferral.reason})` : `failed (attempt ${attempt ?? '?'}, recorded)`} while ${codeVersion} ran the never-published ${p.minor}'s steps; the migrations after ${p.last} were NOT applied${this.options.force ? ' (also under --force: the cutover cannot run after them)' : ''}. Fix the cause of ${step} (its logbook row names the error class${deferral ? '; a deferral is not recorded' : ''}) and start ${codeVersion} again: it resumes at this step. Do not use --force to get past it.`,
        step,
        attempt,
        deferral !== null,
      );
    }
    const pass = await this.workspacePass(session, p.minor);
    this.report.phased!.workspaces = {
      total: pass.outcomes.length,
      upgraded: pass.outcomes.filter((o) => o.completed.length > 0).length,
      failures: pass.failures.length,
      blocked: pass.outcomes.filter((o) => o.blocked).map((o) => o.workspaceId),
    };
    if (pass.blockChanged && this.options.flushBlockCache) await this.options.flushBlockCache();
    const first = pass.failures[0];
    if (first) {
      p.state = 'stopped';
      this.report.phased!.between = 'stopped';
      throw new MinorReleaseResumeFailedError(
        `${pass.failures.length} workspace(s) did not complete ${p.minor}'s workspace steps (first: ${first.workspaceId} at ${first.step ?? 'its cursor'}, ${first.errorClass ?? 'refused'}); the migrations after ${p.last} were NOT applied${this.options.force ? ' (also under --force: the cutover cannot run after them)' : ''}. The workspace is blocked (503) meanwhile. Fix the cause of ${first.step ?? 'that step'} (its logbook row names the error class) and start ${codeVersion} again: it resumes at this step. Do not use --force to get past it.`,
        first.step ?? `${p.minor}_WorkspaceRun`,
        first.attempt ?? null,
      );
    }
    p.state = 'done';
    this.report.phased!.between = 'done';
    log(`upgrade ${codeVersion}: phased start: ${p.minor}'s steps are complete; applying the remaining migrations`);
  }

  /**
   * The ORDER INVARIANT of a patch start (see the header): the minor .0's incomplete instance commands run now, before any
   * migration of this start, and only when the .0's migrations step is completed. Throws before anything is applied:
   * UpgradeVersionTooOldError (65) when the .0's migrations step is not completed (unless --force: then they run in
   * afterApply, after every migration, with a WARNING); MinorReleaseResumeFailedError (66) when a command fails again while
   * migrations are pending, unless --force (review B: then the migrations apply and the start serves degraded, 70).
   * Release 0.7.0, a .0 command that DEFERS here (see the header): with migrations pending, unforced → the same 66 with
   * `deferred: true` (nothing applied, nothing recorded); --force → one forced 'failed' marker row for the step (error
   * `DeferredUnderForce: ...`, so anyForcedInstanceAttempt finds it on the later retry), the migrations apply, and afterApply
   * stops (no patch migrations step, no workspace pass; exit 0 "schema current"). Nothing pending: nothing recorded, afterApply
   * stops the same way.
   */
  private async resumeMinorBeforeMigrations(session: UpgradeSession, minor: string, pendingMigrations: readonly string[]): Promise<void> {
    const { codeVersion, force, log } = this.options;
    const incomplete: string[] = [];
    for (const c of commandsForVersion(minor, this.registry)) {
      const name = commandStepName(minor, c);
      if (!(await withUpgradeScope(session, 'status', (q) => isLastAttemptCompleted(q, { name, workspaceId: null })))) incomplete.push(name);
    }
    if (!incomplete.length) return;
    const migrationsDone = await withUpgradeScope(session, 'status', (q) => isLastAttemptCompleted(q, { name: migrationsStepName(minor), workspaceId: null }));
    if (!migrationsDone) {
      if (!force) {
        throw new UpgradeVersionTooOldError(
          `${codeVersion} must re-run ${minor}'s incomplete command(s) ${incomplete.join(', ')} before any of its own migrations, but ${migrationsStepName(minor)} is not completed, so migrations of ${minor} may still be pending. Start ${minor} again first, or run the manual command \`upgrade --force\` (not recommended: the commands then run after every migration). Nothing was applied.`,
        );
      }
      log(`WARNING: upgrade --force: ${migrationsStepName(minor)} is not completed, so ${minor}'s command(s) ${incomplete.join(', ')} run AFTER every migration of this start (not before ${codeVersion}'s own)`);
      return;
    }
    log(`upgrade ${codeVersion}: resuming ${minor} before any migration: ${incomplete.length} incomplete instance command(s) re-run under their own names (${incomplete.join(', ')})`);
    // Final review of #240: nothing pending, and an earlier attempt of the step was forced: an earlier --force start already
    // applied this code's migrations, so the retry runs on a schema that start moved past the .0. Recorded forced = true.
    const forcedSteps = new Set<string>();
    if (!pendingMigrations.length) {
      for (const name of incomplete) {
        if (await withUpgradeScope(session, 'status', (q) => anyForcedInstanceAttempt(q, name))) {
          forcedSteps.add(name);
          log(
            `WARNING: ${name} runs on a schema that an earlier --force start moved past ${minor} (this code's migrations are already applied); its attempt is recorded forced`,
          );
        }
      }
    }
    const ok = await this.runInstanceSteps(session, minor, forcedSteps);
    this.minorResumed = ok ? 'ok' : 'failed';
    if (!ok && pendingMigrations.length) {
      const failed = this.report.recorded.filter((r) => r.status === 'failed').slice(-1)[0];
      const step = this.report.commandFailure?.name ?? failed?.name ?? minor;
      // Release 0.7.0: a .0 command that DEFERRED (not recorded, see runInstanceSteps) is not complete either: the same
      // refusal (66, flagged deferred) as a failure; under --force a forced marker row keeps the forced trace (see the header).
      const deferral = !this.report.commandFailure && this.lastDeferral ? this.lastDeferral : null;
      if (deferral) {
        if (force) {
          // Review of the #175 refresh: without a row, anyForcedInstanceAttempt would find nothing at the later retry, and the
          // step would be recorded forced = false on a schema this --force start moved past the .0 (#240's invariant).
          const marker = Object.assign(new Error(`deferred under --force: ${deferral.reason}`), { name: 'DeferredUnderForce' });
          const attempt = await withUpgradeScope(session, 'upgrade', (q) =>
            recordUpgradeMigration(q, { name: deferral.name, status: 'failed', executedByVersion: codeVersion, forced: true, error: marker }),
          );
          this.report.recorded.push({ name: deferral.name, status: 'failed', attempt });
          log(
            `WARNING: upgrade --force: ${deferral.name} was deferred again; recorded as a forced marker (attempt ${attempt}, DeferredUnderForce) and applying ${codeVersion}'s ${pendingMigrations.length} pending migration(s) anyway. ${minor} stays incomplete: no ${codeVersion} migrations step and no workspace pass until a start runs ${deferral.name}.`,
          );
          return;
        }
        throw new MinorReleaseResumeFailedError(
          `${deferral.name} was deferred (not recorded) before any migration of this start; ${codeVersion}'s ${pendingMigrations.length} pending migration(s) were NOT applied, because ${minor} is incomplete until that step completes. Resolve the deferral's cause (${deferral.reason}) and start again, or run the manual command \`upgrade --force\`.`,
          deferral.name,
          null,
          true,
        );
      }
      if (force) {
        log(
          `WARNING: upgrade --force: ${step} failed again (attempt ${failed?.attempt ?? '?'}); applying ${codeVersion}'s ${pendingMigrations.length} pending migration(s) anyway. The start serves degraded (exit 70), every row is marked forced, and the workspaces that step blocked stay blocked (503).`,
        );
        return;
      }
      throw new MinorReleaseResumeFailedError(
        `${step} failed again (attempt ${failed?.attempt ?? '?'}, recorded) before any migration of this start; ${codeVersion}'s ${pendingMigrations.length} pending migration(s) were NOT applied, so this image cannot serve. Fix the cause and start again, run the manual command \`upgrade --force\` (serves degraded; the blocked workspaces stay 503), or redeploy the ${minor} image.`,
        step,
        failed?.attempt ?? null,
      );
    }
  }

  /**
   * D6 after deploy-prepare (the gap #353 flagged): whether this start is the FR-8 fresh install, so the migrate-on-start
   * child may auto-bind the deployment identity marker exactly as on a normal fresh install. No new or looser condition: true
   * ONLY when beforeApply took the FR-8 branch (state CURRENT, core.upgrade_migration present with no row of any kind, the
   * fresh-install proof with every proof table present) AND the start's decision is 'fresh', AND that same proof still holds
   * now, after the migrations (the replay rule's AFTER half, on the locked session). False otherwise, including when
   * beforeApply never ran or threw. An unreadable evidence row throws (FreshInstallReplayPostCheckError, 68: fail closed).
   */
  async migrationsOnlyFreshInstall(session: UpgradeSession): Promise<boolean> {
    if (!this.migrationsOnlyFresh || this.decision?.kind !== 'fresh') return false;
    const problems = freshEvidenceProblems(await this.freshEvidence(session, 'after'), 'after');
    if (problems.length) {
      this.options.log(`upgrade ${this.options.codeVersion}: the migrations-only fresh-install proof no longer holds (${problems.join('; ')})`);
      return false;
    }
    return true;
  }

  /**
   * The physical evidence of the fresh-install replay rule's condition (2), on the locked session (catalog reads only). An
   * unreadable row fails closed: before the migrations a refusal (65, nothing applied; review F5), after them a post-check (68).
   */
  private async freshEvidence(session: UpgradeSession, phase: 'before' | 'after'): Promise<FreshReplayEvidence> {
    const [row] = (await session.query(FRESH_REPLAY_EVIDENCE_SQL)) as FreshReplayEvidence[];
    if (!row) {
      const message = `fresh-install replay: cannot read the fresh-install evidence ${phase} the migrations (fail closed)`;
      if (phase === 'before') throw new FreshInstallReplayRefusedError('refused-populated', `refused-populated: ${message}. Nothing was applied.`);
      throw new FreshInstallReplayPostCheckError(message);
    }
    return row;
  }

  /**
   * Fresh-install replay rule, after a deferral (parity with a fresh 0.7.0 install, whose next start runs the deferred
   * HwsCutover again): an earlier release that this code's fresh install replayed (its migrations step recorded by a LATER
   * minor release than its own) but did not complete is run again first, on every start, until it completes.
   */
  private async pendingFreshReplay(session: UpgradeSession): Promise<string[]> {
    const { codeVersion } = this.options;
    const out: string[] = [];
    for (const v of freshReplayVersions(codeVersion, this.previousVersions, (x) => commandsForVersion(x, this.registry).length)) {
      const by = await withUpgradeScope(session, 'status', (q) => lastInstanceAttemptExecutedBy(q, migrationsStepName(v)));
      if (by === null || !isVersionOf(by) || compareVersions(minorReleaseOf(by), minorReleaseOf(v)) <= 0) continue;
      let complete = true;
      for (const c of commandsForVersion(v, this.registry)) {
        const name = commandStepName(v, c);
        if (!(await withUpgradeScope(session, 'status', (q) => isLastAttemptCompleted(q, { name, workspaceId: null })))) complete = false;
      }
      if (!complete) out.push(v);
    }
    return out;
  }

  /** Step 3, after the migrations applied and the post-checks passed. Never throws for a failed COMMAND (reported instead). */
  async afterApply(session: UpgradeSession): Promise<void> {
    const { codeVersion, log } = this.options;
    const decision = this.decision;
    if (!decision) throw new Error('upgrade run: afterApply before beforeApply');
    if (decision.kind === 'rollback') return;
    if (!(await upgradeLedgerExists(session.query))) throw new Error('upgrade run: core.upgrade_migration does not exist after the migrations');
    await withUpgradeScope(session, 'upgrade', async (q) => {
      if (decision.kind === 'adopt' && (await markAsInstanceInitial(q, { name: decision.initialName, executedByVersion: decision.initialVersion }))) {
        log(`adopted: is_initial row ${decision.initialName}`);
      }
    });
    // A minor release: its own instance steps. A PATCH release: its minor .0's incomplete instance steps (already run in
    // beforeApply, before the migrations, unless this is a fresh install or a --force start whose .0 migrations step was
    // incomplete; see the header), then its own migrations step. A failed command stops the start (warn and serve).
    if (this.minorResumed === 'failed') return;
    // H83: a phased start reaches afterApply only after betweenPhases completed (fail closed otherwise).
    if (this.phased && this.phased.state !== 'done') throw new Error(`upgrade run: ${this.phased.minor}'s steps did not complete before ${codeVersion}'s own steps`);
    let earlier: string[] = [];
    if (this.freshReplay) {
      // The fresh-install replay rule, (2)'s AFTER half: still provably empty after this start's migrations.
      const after = freshEvidenceProblems(await this.freshEvidence(session, 'after'), 'after');
      if (after.length) {
        log(`upgrade fresh-install decision: refused-populated (after the migrations: ${after.join('; ')})`);
        throw new FreshInstallReplayPostCheckError(
          `refused-populated: the fresh-install proof failed after this start's migrations (${after.join('; ')}); the instance command(s) of ${this.freshReplay.join(', ')} were NOT replayed and ${codeVersion} is not recorded. The migrations are applied; the start does not serve.`,
        );
      }
      earlier = this.freshReplay;
      log(`upgrade ${codeVersion}: fresh install: replaying the instance commands of ${earlier.join(', ')} first, each under its own step name`);
    } else {
      // Review F2 of ff7342076: every decision but rollback (which returned above), so a --force start ('forced') after a
      // forced fresh install whose replayed command deferred or failed runs it first too, never completing the code without it.
      earlier = await this.pendingFreshReplay(session);
      if (earlier.length) log(`upgrade ${codeVersion}: re-running the incomplete fresh-install replay of ${earlier.join(', ')} first`);
    }
    for (const version of earlier) {
      if (!(await this.runInstanceSteps(session, version))) return;
    }
    for (const version of instanceVersionsOfStart(codeVersion)) {
      if (version !== codeVersion && this.minorResumed === 'ok') continue;
      if (!(await this.runInstanceSteps(session, version))) return;
    }
    await this.retryHeldBackOrganisations(session);
    await this.runWorkspacePass(session);
    if (!this.report.commandFailure && !this.report.deferred.length) log(`upgrade logbook: ${codeVersion} complete`);
  }

  /**
   * The instance steps of `version` (the code version, or a patch's minor .0), each recorded under `version`'s own step name
   * with executed_by_version = the CODE version: the migrations step completed (this start applied every migration of the
   * code), then each command whose latest attempt is not completed: run it, record completed or failed. Returns false when a
   * command failed (recorded and reported: warn and serve, exit 70; the next start retries it).
   */
  private async runInstanceSteps(session: UpgradeSession, version: string, forcedSteps: ReadonlySet<string> = new Set()): Promise<boolean> {
    const { codeVersion, force, log } = this.options;
    await this.recordIfIncomplete(session, migrationsStepName(version), 'completed');
    for (const command of commandsForVersion(version, this.registry)) {
      const name = commandStepName(version, command);
      const done = await withUpgradeScope(session, 'upgrade', (q) => isLastAttemptCompleted(q, { name, workspaceId: null }));
      if (done) continue;
      if (version !== codeVersion) log(`upgrade ${codeVersion}: re-running ${name} (an incomplete step of ${version}) under its own name`);
      let result: void | UpgradeCommandResult;
      try {
        if (this.options.testFailCommand && this.options.testFailCommand === command.name) throw Object.assign(new Error('test seam: forced command failure'), { name: 'TestCommandFailure' });
        log(`upgrade command ${name}: running`);
        if (isOrganisationCommand(command)) {
          // §75 extension: one transaction per organisation; a failed organisation is held back, never a failed step.
          this.noteOrganisations(
            await runOrganisationStep(session, command, { codeVersion, stepName: name, mode: 'full', dryRun: false, forced: force || forcedSteps.has(name), log }),
          );
          this.organisationStepsRun.add(name);
          result = undefined;
        } else result = await command.run({
          query: session.query,
          log,
          host: this.options.host ?? createUpgradeCommandHost(),
          markBlockChanged: () => {
            this.report.commandBlockChanged = true;
          },
          flushBlockCache: this.options.flushBlockCache,
        });
      } catch (error) {
        const attempt = await withUpgradeScope(session, 'upgrade', (q) =>
          recordUpgradeMigration(q, { name, status: 'failed', executedByVersion: codeVersion, forced: force || forcedSteps.has(name), error }),
        );
        this.report.recorded.push({ name, status: 'failed', attempt });
        this.report.commandFailure = { name, errorName: error instanceof Error ? error.name : 'Error' };
        log(`ERROR: upgrade command ${name} FAILED (attempt ${attempt}); the schema matches this code, so the API serves with upgradeFailed:true (exit 70). The next start retries it.`);
        return false;
      }
      if (result && typeof result.deferred === 'string') {
        // Release 0.7.0 (C3 no-op fix; security review L1): NOT recorded, and the release STOPS here: no later instance
        // command and no workspace pass run, so no later step can be recorded completed and make the version look complete.
        // The next start runs this step again; the next release's strict previous-version check refuses (65) until it has.
        // Returned as "not ok" (like a failed command, but nothing is recorded): afterApply stops before the workspace pass,
        // and a patch start's resume of its .0 refuses before its migrations (resumeMinorBeforeMigrations).
        this.report.deferred.push(name);
        this.lastDeferral = { name, reason: result.deferred.slice(0, 300) };
        log(`WARNING: upgrade command ${name} DEFERRED, not recorded: ${result.deferred.slice(0, 300)}. ${codeVersion} stops here and stays incomplete (no later step runs); the next start runs it again.`);
        return false;
      }
      const attempt = await withUpgradeScope(session, 'upgrade', (q) =>
        recordUpgradeMigration(q, { name, status: 'completed', executedByVersion: codeVersion, forced: force || forcedSteps.has(name) }),
      );
      this.report.recorded.push({ name, status: 'completed', attempt });
    }
    return true;
  }

  /** §75 extension: a pass's report; a held-back organisation is reported like a failed workspace (warn and serve, exit 70). */
  private noteOrganisations(report: OrganisationStepReport): void {
    this.report.organisations.push(report);
    const firstFailure = report.failed[0];
    if (!firstFailure) return;
    if (!this.report.commandFailure) this.report.commandFailure = { name: report.step, errorName: firstFailure.errorClass, organisationId: firstFailure.organisationId };
    this.options.log(
      `ERROR: ${report.failed.length} organisation(s) did not complete ${report.step} and are held back (rolled back, recorded failed); every other organisation and every workspace go on, so the API serves with upgrade:"failed" (exit 70). The next start retries only them.`,
    );
  }

  /**
   * §75 extension: every start retries the organisations an organisation command held back, for every release this code knows
   * (the registry is cumulative), once the step's own logbook row is completed and the step did not already run this start.
   * Runs after the instance steps, before the workspace pass. A structural failure of a retry is reported (warn and serve);
   * it never stops the workspace pass.
   */
  private async retryHeldBackOrganisations(session: UpgradeSession): Promise<void> {
    const { codeVersion, force, log } = this.options;
    const seen = new Set<string>();
    for (const version of this.versions) {
      for (const command of commandsForVersion(version, this.registry)) {
        if (!isOrganisationCommand(command)) continue;
        const name = commandStepName(version, command);
        if (seen.has(name) || this.organisationStepsRun.has(name)) continue;
        seen.add(name);
        if (!(await withUpgradeScope(session, 'status', (q) => isLastAttemptCompleted(q, { name, workspaceId: null })))) continue;
        if (!(await heldBackOrganisations(session, name)).length) continue;
        try {
          this.noteOrganisations(await runOrganisationStep(session, command, { codeVersion, stepName: name, mode: 'held-back', dryRun: false, forced: force, log }));
        } catch (error) {
          const errorName = error instanceof Error ? error.name : 'Error';
          if (!this.report.commandFailure) this.report.commandFailure = { name, errorName };
          log(`ERROR: the retry of ${name}'s held-back organisations failed (${errorName}); they stay held back. The API serves with upgrade:"failed" (exit 70); the next start retries them.`);
        }
      }
    }
  }

  /**
   * One workspace pass. `throughVersion` (H83 phased start): only the workspace steps of versions up to it, the structure
   * level that version reaches as the target, no adoption, and blocks kept (the code's own pass lifts them).
   */
  private async workspacePass(session: UpgradeSession, throughVersion?: string) {
    const { codeVersion, force, log } = this.options;
    const runner = new WorkspaceCommandRunner({
      ...this.options.workspaceRunner,
      codeVersion,
      versions: this.versions,
      force,
      adopt: throughVersion === undefined && codeVersion === ADOPTION_RELEASE_VERSION,
      log,
      registry: this.registry,
      workspaceRegistry: this.workspaceRegistry,
      // H83: a workspace that fails in the between-phases pass is blocked (it is below the level this code serves).
      ...(throughVersion !== undefined ? { throughVersion, keepBlocks: true, blockFailedBelow: codeWorkspaceStructureLevel(this.workspaceRegistry) } : {}),
    });
    return runner.run(session);
  }

  /** Part D: adoption (adoption release) + the code version's workspace commands, per workspace. Never throws for one workspace. */
  private async runWorkspacePass(session: UpgradeSession): Promise<void> {
    const { codeVersion, log } = this.options;
    const result = await this.workspacePass(session);
    this.report.workspaces = {
      total: result.outcomes.length,
      adopted: result.outcomes.filter((o) => o.status === 'adopted').length,
      upgraded: result.outcomes.filter((o) => o.completed.length > 0).length,
      failures: result.failures.map(({ workspaceId, status, step, errorClass, attempt, blocked }) => ({ workspaceId, status, step, errorClass, attempt, blocked: blocked === true })),
      blocked: result.outcomes.filter((o) => o.blocked).map((o) => o.workspaceId),
      blockChanged: result.blockChanged,
    };
    const first = result.failures[0];
    if (first) {
      this.report.commandFailure = { name: first.step ?? 'workspace', errorName: first.errorClass ?? 'WorkspaceFailure', workspaceId: first.workspaceId };
      log(
        `ERROR: ${result.failures.length} workspace(s) did not complete the workspace steps of ${codeVersion}; each is on its previous, verified structure. ` +
          'Every other workspace matches this code, so the API serves with upgrade:"failed" (exit 70). The next start retries them.',
      );
    }
  }

  /** A migration or post-check failure (lock still held). Records `<v>_TypeOrmMigrations` failed when the table exists. Never throws. */
  async onApplyFailure(session: UpgradeSession, error: unknown): Promise<void> {
    const { codeVersion, force, log } = this.options;
    if (!this.decision || this.decision.kind === 'rollback') return;
    // H83: a phased start stopped by a step of the skipped minor (recorded under that step's own name): no migration failed.
    if (error instanceof MinorReleaseResumeFailedError) return;
    try {
      await session.query('ROLLBACK').catch(() => undefined); // a failed migration may leave the session in an aborted transaction
      if (!(await upgradeLedgerExists(session.query))) {
        log('the migration failure could not be recorded: core.upgrade_migration does not exist yet (it is created by a later migration)');
        return;
      }
      const name = migrationsStepName(codeVersion);
      const attempt = await withUpgradeScope(session, 'upgrade', (q) => recordUpgradeMigration(q, { name, status: 'failed', executedByVersion: codeVersion, forced: force, error }));
      this.report.recorded.push({ name, status: 'failed', attempt });
      log(`upgrade logbook: ${name} failed (attempt ${attempt}); the next start retries it`);
    } catch (recordError) {
      log(`WARNING: the migration failure could not be recorded (${recordError instanceof Error ? recordError.name : 'error'})`);
    }
  }

  private async recordIfIncomplete(session: UpgradeSession, name: string, status: 'completed'): Promise<void> {
    const { codeVersion, force } = this.options;
    const attempt = await withUpgradeScope(session, 'upgrade', async (q) => {
      if (await isLastAttemptCompleted(q, { name, workspaceId: null })) return null;
      return recordUpgradeMigration(q, { name, status, executedByVersion: codeVersion, forced: force });
    });
    if (attempt !== null) this.report.recorded.push({ name, status, attempt });
  }
}

/** For the health read and the `upgrade` command output. */
export { getLastAttemptedInstanceStep };
