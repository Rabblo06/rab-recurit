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
 *     (1) the start's decision is 'fresh' (EMPTY, BOOTSTRAP-PARTIAL, or a CHAIN-PARTIAL with the fresh-install proof);
 *     (2) the fresh-install proof holds BEFORE the migrations and again AFTER them: zero pages in core.organisation,
 *         core.manager_workspace, core.workspace_schema_registry, core."user" and core.platform_admin, and no
 *         workspace_<32 hex> schema;
 *     (3) no core.upgrade_migration row of any kind (instance or workspace) exists before this run;
 *     (4) this start leaves no migration pending.
 *   Any other start with no instance row and such a code is REFUSED with a clear error and never replays. One log line names
 *   the decision: fresh-replay, refused-populated ((1) or (2) failed) or refused-prior-upgrade-rows ((3) failed).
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

/** Physical evidence, read on the locked session; every relation resolved with to_regclass at execution time (absent = 0). */
export const FRESH_REPLAY_EVIDENCE_SQL = `
SELECT coalesce(pg_catalog.pg_relation_size(pg_catalog.to_regclass('core.organisation')), 0)::bigint AS "organisationBytes",
       coalesce(pg_catalog.pg_relation_size(pg_catalog.to_regclass('core.manager_workspace')), 0)::bigint AS "workspaceBytes",
       coalesce(pg_catalog.pg_relation_size(pg_catalog.to_regclass('core.workspace_schema_registry')), 0)::bigint AS "registryBytes",
       coalesce(pg_catalog.pg_relation_size(pg_catalog.to_regclass('core."user"')), 0)::bigint AS "userBytes",
       coalesce(pg_catalog.pg_relation_size(pg_catalog.to_regclass('core.platform_admin')), 0)::bigint AS "platformAdminBytes",
       (SELECT count(*)::int FROM pg_catalog.pg_namespace WHERE nspname ~ '^workspace_[0-9a-f]{32}$') AS "workspaceSchemas"`;

export interface FreshReplayEvidence {
  organisationBytes: string | number;
  workspaceBytes: string | number;
  registryBytes: string | number;
  userBytes: string | number;
  platformAdminBytes: string | number;
  workspaceSchemas: string | number;
}

/** Rows of core.upgrade_migration before this run (read in the 'status' scope; zero when the table does not exist). */
export interface UpgradeRowCounts {
  instance: number;
  workspace: number;
}

/** Pure: the reasons the physical proof of (2) fails (empty = it holds). */
export function freshEvidenceProblems(e: FreshReplayEvidence): string[] {
  const problems: string[] = [];
  const pages: Array<[keyof FreshReplayEvidence, string]> = [
    ['organisationBytes', 'core.organisation'],
    ['workspaceBytes', 'core.manager_workspace'],
    ['registryBytes', 'core.workspace_schema_registry'],
    ['userBytes', 'core."user"'],
    ['platformAdminBytes', 'core.platform_admin'],
  ];
  for (const [key, table] of pages) if (Number(e[key]) !== 0) problems.push(`${table} has been written (pages exist)`);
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

/**
 * Pure: the rule above for a start with NO instance row whose code replays at least one earlier release. (3) is checked
 * first, so a database with earlier upgrade history is named as such even when it is also populated.
 */
export function decideFreshReplay(f: FreshReplayFacts): { decision: FreshReplayDecision; reasons: string[] } {
  if (f.rows.instance > 0) throw new Error('decideFreshReplay: only a start with no instance row is decided here');
  if (f.rows.workspace > 0) {
    return { decision: 'refused-prior-upgrade-rows', reasons: [`${f.rows.workspace} workspace row(s) in core.upgrade_migration but no instance row`] };
  }
  const reasons: string[] = [];
  if (f.decisionKind !== 'fresh') reasons.push(`the start is not a proven fresh install (decision ${f.decisionKind})`);
  reasons.push(...freshEvidenceProblems(f.evidence));
  return reasons.length ? { decision: 'refused-populated', reasons } : { decision: 'fresh-replay', reasons: [] };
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
