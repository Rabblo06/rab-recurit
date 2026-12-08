/**
 * Release 0.8.0 (lead ruling on #353, 2026-12-08, "fresh-install cutover", option (A)): a fresh install of a release whose
 * EARLIER releases carry instance commands (0.8.0: 0.7.0's HwsCutover) replays those commands, so a fresh 0.8.0 install ends
 * where a fresh 0.7.0 install upgraded to 0.8.0 ends (the cutover sentinel, the 0.7.0 instance steps, the same HWS-off
 * deferral). Before this, a fresh install ran only the code version's own instance commands (instanceVersionsOfStart), so a
 * fresh 0.8.0 install never ran HwsCutover and could never run it later.
 *
 * THE RULE (verbatim; the decision point is UpgradeRun.beforeApply / afterApply in upgrade-runner.ts):
 *
 *   FRESH-INSTALL REPLAY RULE (lead ruling on #353, 2026-12-08). A start with no instance row in core.upgrade_migration,
 *   whose code has instance commands in an earlier release, replays those earlier releases' instance commands (in release
 *   order, before the code version's own, each recorded under its own step name exactly as runInstanceSteps records it) ONLY
 *   when ALL of these hold:
 *     (1) the start's decision is 'fresh' (EMPTY, BOOTSTRAP-PARTIAL, a CHAIN-PARTIAL with the fresh-install proof, or a
 *         CURRENT chain with no logbook row whose proof holds, as a migrations-only deploy-prepare run leaves it), or
 *         'continue' when (3)'s exception applies;
 *     (2) the fresh-install proof holds BEFORE the migrations and again AFTER them: zero pages in core.organisation,
 *         core.manager_workspace, core.workspace_schema_registry, core."user" and core.platform_admin, and no
 *         workspace_<32 hex> schema;
 *     (3) no core.upgrade_migration row of any kind (instance or workspace) exists before this run, EXCEPT non-forced
 *         failed attempts of the migrations step of a version of the code's minor line (its .0 up to the code version) that a
 *         version of that line recorded (an earlier start of this same fresh install failed after core.upgrade_migration was
 *         created, possibly under the .0 before a patch);
 *     (4) this start leaves no migration pending.
 *   Any other start with no instance row (or only (3)'s exception) and such a code is REFUSED with a clear error and never
 *   replays. A start with other instance rows is REFUSED too when an earlier release it replays has no row of its migrations
 *   step, the minor line's migrations steps have rows but none completed, and (2)'s proof holds before the migrations (an
 *   interrupted fresh install this rule cannot prove). Any other start with such a missing earlier release proceeds (an
 *   operator's --force history) and logs one WARNING naming every missing step, on every start. One log line names the
 *   decision: fresh-replay, refused-populated ((1) or (2) failed) or refused-prior-upgrade-rows ((3) failed, or the
 *   interrupted install it cannot prove).
 *
 * Review of ff7342076 (F1): the exception in (3) and 'continue' in (1) cover a fresh install whose first start failed after
 * core.upgrade_migration existed (a failed migration among the last ones, or a failed post-check): onApplyFailure then wrote
 * '<code>_TypeOrmMigrations' failed (non-forced, executed by the code version), and the next start (decision 'fresh' after a
 * failed migration, 'continue' after a failed post-check) must still replay instead of skipping the earlier release for good.
 * (F3) In the AFTER half every one of the five tables must exist: an absent relation is a failed proof, never "empty".
 *
 * (4) holds by construction: afterApply runs only after the locked runner applied every pending migration and the
 * post-checks (deployPostCheckProblems, which refuses pending migrations) passed. No migration of the chain writes any of the
 * five tables of (2) on a fresh install: the INSERTs into core.organisation / core."user" / core.platform_admin in the chain are
 * inside SECURITY DEFINER function bodies (create_organisation, bootstrap_first_platform_admin), which no migration calls, and
 * the registry backfills (WorkspaceSchemaRegistry, WorkspaceBackfill) copy existing workspaces only (none on a fresh install).
 * So none is excluded from the AFTER check.
 *
 * Pages, not rows: the five tables are FORCE RLS, so an RLS-bound count reads zero for this login whatever they hold;
 * pg_relation_size is physical (a row ever inserted, even deleted or rolled back, leaves a page until a VACUUM truncation),
 * exactly as the existing fresh-install proof (database/owner-login/install-state.ts TENANT_EVIDENCE_SQL) decides.
 */
import { compareVersions, isPatchRelease, minorReleaseOf } from './upgrade-version';

export type FreshReplayDecision = 'fresh-replay' | 'refused-populated' | 'refused-prior-upgrade-rows';

/**
 * Physical evidence, read on the locked session; every relation resolved with to_regclass at execution time. Bytes are 0 for
 * an absent relation; the *Present columns say which exist (BEFORE may see absent tables; AFTER requires all five, F3).
 */
export const FRESH_REPLAY_EVIDENCE_SQL = `
SELECT coalesce(pg_catalog.pg_relation_size(pg_catalog.to_regclass('core.organisation')), 0)::bigint AS "organisationBytes",
       coalesce(pg_catalog.pg_relation_size(pg_catalog.to_regclass('core.manager_workspace')), 0)::bigint AS "workspaceBytes",
       coalesce(pg_catalog.pg_relation_size(pg_catalog.to_regclass('core.workspace_schema_registry')), 0)::bigint AS "registryBytes",
       coalesce(pg_catalog.pg_relation_size(pg_catalog.to_regclass('core."user"')), 0)::bigint AS "userBytes",
       coalesce(pg_catalog.pg_relation_size(pg_catalog.to_regclass('core.platform_admin')), 0)::bigint AS "platformAdminBytes",
       pg_catalog.to_regclass('core.organisation') IS NOT NULL AS "organisationPresent",
       pg_catalog.to_regclass('core.manager_workspace') IS NOT NULL AS "workspacePresent",
       pg_catalog.to_regclass('core.workspace_schema_registry') IS NOT NULL AS "registryPresent",
       pg_catalog.to_regclass('core."user"') IS NOT NULL AS "userPresent",
       pg_catalog.to_regclass('core.platform_admin') IS NOT NULL AS "platformAdminPresent",
       (SELECT count(*)::int FROM pg_catalog.pg_namespace WHERE nspname ~ '^workspace_[0-9a-f]{32}$') AS "workspaceSchemas"`;

export interface FreshReplayEvidence {
  organisationBytes: string | number;
  workspaceBytes: string | number;
  registryBytes: string | number;
  userBytes: string | number;
  platformAdminBytes: string | number;
  organisationPresent: boolean;
  workspacePresent: boolean;
  registryPresent: boolean;
  userPresent: boolean;
  platformAdminPresent: boolean;
  workspaceSchemas: string | number;
}

/** Rows of core.upgrade_migration before this run (read in the 'status' scope; zero when the table does not exist). */
export interface UpgradeRowCounts {
  instance: number;
  workspace: number;
  /** Instance rows that are (3)'s exception: non-forced failed attempts of a minor-line migrations step, recorded by that line. */
  ownFailedMigrations: number;
  /** Every attempt of the minor line's migrations steps (any status, forced or not). */
  ownMigrations: number;
  /** Completed attempts of the minor line's migrations steps. */
  ownCompletedMigrations: number;
}

/**
 * Pure: the reasons the physical proof of (2) fails (empty = it holds). `phase` 'after' (afterApply, every migration applied)
 * also requires each of the five tables to exist (F3): an absent relation there is a failed proof, never an empty table.
 */
export function freshEvidenceProblems(e: FreshReplayEvidence, phase: 'before' | 'after' = 'before'): string[] {
  const problems: string[] = [];
  const pages: Array<[keyof FreshReplayEvidence, keyof FreshReplayEvidence, string]> = [
    ['organisationBytes', 'organisationPresent', 'core.organisation'],
    ['workspaceBytes', 'workspacePresent', 'core.manager_workspace'],
    ['registryBytes', 'registryPresent', 'core.workspace_schema_registry'],
    ['userBytes', 'userPresent', 'core."user"'],
    ['platformAdminBytes', 'platformAdminPresent', 'core.platform_admin'],
  ];
  for (const [key, present, table] of pages) {
    if (phase === 'after' && e[present] !== true) problems.push(`${table} does not exist after the migrations`);
    else if (Number(e[key]) !== 0) problems.push(`${table} has been written (pages exist)`);
  }
  if (Number(e.workspaceSchemas) !== 0) problems.push(`${Number(e.workspaceSchemas)} workspace schema(s) exist`);
  return problems;
}

/**
 * Pure: the earlier releases whose instance commands a fresh install of `codeVersion` replays, in release order: every
 * published minor release before the code's own minor release that has instance commands.
 */
export function freshReplayVersions(codeVersion: string, previousVersions: readonly string[], commandCount: (version: string) => number): string[] {
  const own = isPatchRelease(codeVersion) ? minorReleaseOf(codeVersion) : codeVersion;
  return [...previousVersions]
    .filter((v) => !isPatchRelease(v) && compareVersions(v, own) < 0 && commandCount(v) > 0)
    .sort(compareVersions);
}

export interface FreshReplayFacts {
  /** The start's decision kind (decideUpgradeStart). */
  decisionKind: string;
  /** Rows of core.upgrade_migration before this run. */
  rows: UpgradeRowCounts;
  /** The physical evidence read BEFORE the migrations (and, in afterApply, again AFTER them). */
  evidence: FreshReplayEvidence;
}

/** Pure: (3) with its exception: every instance row (if any) is a non-forced failed attempt of a minor-line migrations step. */
export function onlyOwnFailedMigrationRows(rows: UpgradeRowCounts): boolean {
  return rows.instance === rows.ownFailedMigrations;
}

/**
 * Pure: the rule above for a start whose instance rows are none, or only (3)'s exception, and whose code replays at least
 * one earlier release. (3) is checked first, so a database with earlier upgrade history is named as such even when it is also
 * populated.
 */
export function decideFreshReplay(f: FreshReplayFacts): { decision: FreshReplayDecision; reasons: string[] } {
  if (!onlyOwnFailedMigrationRows(f.rows)) throw new Error('decideFreshReplay: only a start with no instance row other than (3)\'s exception is decided here');
  const resumed = f.rows.ownFailedMigrations > 0;
  if (f.rows.workspace > 0) {
    return {
      decision: 'refused-prior-upgrade-rows',
      reasons: [`${f.rows.workspace} workspace row(s) in core.upgrade_migration but no instance row${resumed ? ' other than failed attempts of this version\'s migrations step' : ''}`],
    };
  }
  const reasons: string[] = [];
  if (!(f.decisionKind === 'fresh' || (resumed && f.decisionKind === 'continue'))) reasons.push(`the start is not a proven fresh install (decision ${f.decisionKind})`);
  reasons.push(...freshEvidenceProblems(f.evidence));
  return reasons.length ? { decision: 'refused-populated', reasons } : { decision: 'fresh-replay', reasons: [] };
}

/**
 * Pure (F1, R1): a start with other instance rows that owes an earlier release's replay it cannot prove: `replayVersionsWithoutRow`
 * (the releases it replays with no row of their migrations step) is not empty while the minor line's migrations steps have
 * rows but none completed. Such a database is an interrupted fresh install (or a hand-edited logbook); the runner refuses it
 * only when (2)'s proof also holds before the migrations (R3). Once a minor-line migrations step has completed, a missing
 * earlier release is an operator's `--force` decision, which this rule does not reopen (the runner WARNs). Returns the
 * reason, or null.
 */
export function unprovenOwedReplay(rows: UpgradeRowCounts, replayVersionsWithoutRow: readonly string[], codeVersion: string): string | null {
  if (!replayVersionsWithoutRow.length || rows.ownMigrations === 0 || rows.ownCompletedMigrations > 0) return null;
  return `no row of ${replayVersionsWithoutRow.map((v) => `${v}'s migrations step`).join(', ')} while the ${codeVersion} line's migrations steps have ${rows.ownMigrations} attempt(s), none completed`;
}

/**
 * A start with no instance row that the rule refuses, BEFORE any migration (exit 65, nothing applied; migrate-on-start.ts
 * outcomeOf). `decision` is refused-populated or refused-prior-upgrade-rows.
 */
export class FreshInstallReplayRefusedError extends Error {
  constructor(
    readonly decision: Exclude<FreshReplayDecision, 'fresh-replay'>,
    message: string,
  ) {
    super(message);
    this.name = 'FreshInstallReplayRefusedError';
  }
}

/**
 * The AFTER half of (2) failed: the migrations of this start are applied, but the database is no longer provably empty, so
 * nothing is replayed and the start does not serve (migrate-on-start.ts outcomeOf: postCheck). Never expected: no migration
 * writes the five tables on a fresh install (see the header).
 */
export class FreshInstallReplayPostCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FreshInstallReplayPostCheckError';
  }
}
