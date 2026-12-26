/**
 * OWNER-DB-ULTIMATE Part B3: the upgrade status for `/readyz` and the admin Health banner, Twenty's upgrade status / gauge
 * (twentyhq/twenty @ eedb0a73 `engine/core-modules/upgrade/services/upgrade-status.service.ts:102-116`,
 * `upgrade-gauge.service.ts:37-56`: up to date / behind / failed). Re-implemented, not copied.
 *
 * Read with PLAIN queries in one short transaction that sets `rab.upgrade_scope = 'status'` (read-only policy; no tenant is
 * bound on this connection). Returns fixed fields only: never `error_message` (it is stored as-is and may hold what a failing
 * step printed), never a workspace. A read failure reports `unknown` (informational: /readyz stays 200 by the owner's decision).
 *
 * Idle-quiet (perf/idle-health-readyz): read ONCE at boot (ReadinessService.onApplicationBootstrap; an upgrade only ever runs
 * in another process before this one starts — api-prestart.sh / the `upgrade` command), then held in memory and re-read at
 * most once every CACHE_MS (5 min), and only when something asks: never on a timer and never per request. /readyz reads the
 * held value without waiting (`cachedStatus`); the admin Health card awaits `status()`. `refresh()` re-reads now (boot, and
 * any future in-process upgrade).
 */
import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import {
  countFailedWorkspaceCursors,
  failedWorkspaceCursors,
  workspacesWithoutRows,
  getLastAttemptedInstanceStep,
  instanceVersions,
  isLastAttemptCompleted,
  upgradeLedgerExists,
  upgradeSessionOf,
  UpgradeSession,
  withUpgradeScope,
} from './upgrade-migration.service';
import { UPGRADE_COMMANDS } from './upgrade-commands/registry';
import { InstanceRegistry, instanceStepsOfStart, instanceVersionsOfStart, lastInstanceStepOfVersion } from './upgrade-sequence';
import { compareVersions, readAppVersion } from './upgrade-version';
import { listReadyWorkspaces } from './workspace-command-runner';
import { parseUpgradeBlock } from './workspace-upgrade-block';

export type UpgradeState = 'ok' | 'failed' | 'behind' | 'ahead' | 'none' | 'unknown';

export interface UpgradeStatus {
  appVersion: string | null;
  state: UpgradeState;
  /** The last attempted instance step (name, its version, attempt, forced, when). Null when none. */
  step: string | null;
  executedByVersion: string | null;
  attempt: number | null;
  forced: boolean | null;
  at: string | null;
  /**
   * Owner D2/D3: the workspaces that failed a step or were refused (admin health only; /readyz uses `state` alone). Workspace
   * id, step name, an error CLASS label and whether it is blocked (503, Worker paused); never a message. At most 50.
   */
  workspaces?: WorkspaceUpgradeIssue[];
}

export interface WorkspaceUpgradeIssue {
  workspaceId: string;
  step: string | null;
  errorClass: string;
  blocked: boolean;
}

/** Pure: a class label from the start of a stored message (`WorkspaceStepRefused: CLASS: …` or `<ErrorName>: …`), nothing else. */
export function errorClassLabel(stored: string): string {
  const refused = /^WorkspaceStepRefused: ([A-Z][A-Z0-9_]{1,40}):/.exec(stored);
  if (refused) return refused[1]!;
  const named = /^([A-Za-z][A-Za-z0-9]{0,60}):/.exec(stored);
  return named ? named[1]! : 'Error';
}

/**
 * Pure: the state from the facts (exported for its spec). Part D: `workspaceStepFailed` = some workspace's cursor is a failed
 * step (any version), or a READY workspace has no logbook row at all (not adopted: the child exited 70); either turns an
 * otherwise complete instance to 'failed' (Twenty's per-workspace upgrade status).
 */
export function upgradeStateOf(f: { ledgerExists: boolean; appComplete: boolean; newer: boolean; appStepFailed: boolean; anyRow: boolean; workspaceStepFailed?: boolean }): UpgradeState {
  if (!f.ledgerExists || !f.anyRow) return 'none';
  if (f.newer) return 'ahead';
  if (f.appComplete && !f.workspaceStepFailed) return 'ok';
  if (f.appStepFailed || f.workspaceStepFailed) return 'failed';
  return 'behind';
}

/**
 * §81 (owner-approved 2026-12-10, exactly as reviewed): which organisation-command steps hold organisations back, as step
 * names and counts only (latest attempt per organisation and step is `failed`; the runner's ORG_HELD_BACK_SQL across every
 * step). No organisation id, error class or message leaves the database. Read in the `status` scope with no organisation
 * bound: the state table's select policy then shows every organisation, to rab_secure_owner members only (crewflow_owner);
 * crewflow_app is refused by grant and by the RESTRICTIVE deny (42501), crewflow by grant.
 */
export const HELD_BACK_SUMMARY_SQL = `SELECT x.name AS step, pg_catalog.count(*)::int AS organisations
  FROM (SELECT DISTINCT ON (s.name, s.organisation_id) s.name, s.status
          FROM core.upgrade_organisation_step s
         ORDER BY s.name, s.organisation_id, s.attempt DESC) x
 WHERE x.status = 'failed'
 GROUP BY x.name
 ORDER BY x.name
 LIMIT 20`;

/** One organisation-command step that holds organisations back (§81): its name and how many organisations. */
export interface HeldBackStep {
  step: string;
  organisations: number;
}

/** §81: the held-back summary, in one short `status`-scope transaction on a dedicated session. Throws on any read failure. */
export async function readHeldBackOrganisations(session: UpgradeSession): Promise<HeldBackStep[]> {
  return withUpgradeScope(session, 'status', async (q) =>
    ((await q(HELD_BACK_SUMMARY_SQL)) as Array<{ step: string; organisations: number | string }>).map((r) => ({ step: String(r.step), organisations: Number(r.organisations) })),
  );
}

/** `registry`: the instance commands per release (default UPGRADE_COMMANDS; integration specs pass their test registry). */
export async function readUpgradeStatus(session: UpgradeSession, appVersion: string, registry: InstanceRegistry = UPGRADE_COMMANDS): Promise<UpgradeStatus> {
  const empty: UpgradeStatus = { appVersion, state: 'none', step: null, executedByVersion: null, attempt: null, forced: null, at: null };
  if (!(await upgradeLedgerExists(session.query))) return empty;
  // L3: workspaces with no logbook row at all (cheap in steady state: after adoption every workspace has one); only those are
  // then checked for READY, each with its organisation bound in its own short transaction, outside the status scope.
  const scan = await withUpgradeScope(session, 'status', async (q) => {
    const orgs = new Map<string, string>();
    let after: string | null = null;
    for (;;) {
      const page = (await q('SELECT workspace_id::text AS id, organisation_id::text AS org FROM core.worker_list_workspaces($1, 100)', [after])) as Array<{ id: string; org: string }>;
      for (const p of page) orgs.set(p.id, p.org);
      if (page.length < 100) break;
      after = page[page.length - 1]!.id;
    }
    return { orgs, withoutRows: await workspacesWithoutRows(q, [...orgs.keys()]), failed: await failedWorkspaceCursors(q) };
  });
  const readyWithoutRows = scan.withoutRows.length ? await listReadyWorkspaces(session.query, scan.withoutRows) : [];
  const readyWithoutCursor = readyWithoutRows.length;
  const workspaces = await readWorkspaceIssues(session, scan.orgs, scan.failed, readyWithoutRows.map((w) => w.workspaceId));
  return withUpgradeScope(session, 'status', async (q) => {
    const last = await getLastAttemptedInstanceStep(q);
    const versions = await instanceVersions(q);
    // A patch release also resumes its minor .0's instance steps (upgrade-runner.ts): it is complete only when the .0's last
    // instance step is completed too, and a failed .0 step (a cutover retried by the patch) reads as failed, not ok.
    let appComplete = true;
    for (const v of instanceVersionsOfStart(appVersion)) {
      if (!(await isLastAttemptCompleted(q, { name: lastInstanceStepOfVersion(v, registry), workspaceId: null }))) appComplete = false;
    }
    const workspaceStepFailed = (await countFailedWorkspaceCursors(q)) > 0 || readyWithoutCursor > 0;
    let appStepFailed = false;
    for (const name of instanceStepsOfStart(appVersion, registry)) {
      const rows = (await q(`SELECT m.status FROM core.upgrade_migration m WHERE m.name = $1 AND m.workspace_id IS NULL ORDER BY m.attempt DESC LIMIT 1`, [name])) as Array<{ status: string }>;
      if (rows[0]?.status === 'failed') appStepFailed = true;
    }
    const state = upgradeStateOf({
      ledgerExists: true,
      anyRow: versions.length > 0,
      newer: versions.some((v) => compareVersions(v, appVersion) > 0),
      appComplete,
      appStepFailed,
      workspaceStepFailed,
    });
    return {
      appVersion,
      state,
      step: last?.name ?? null,
      executedByVersion: last?.executedByVersion ?? null,
      attempt: last?.attempt ?? null,
      forced: last?.forced ?? null,
      at: last ? last.createdAt.toISOString() : null,
      ...(workspaces.length ? { workspaces } : {}),
    };
  });
}

/**
 * Owner D2/D3: one entry per failed / refused workspace. The block marker (registry, read with the workspace's organisation
 * bound, each in its own short transaction) gives `blocked` and its class; otherwise the class label of the stored message.
 */
async function readWorkspaceIssues(
  session: UpgradeSession,
  orgs: ReadonlyMap<string, string>,
  failed: ReadonlyArray<{ workspaceId: string; name: string; label: string }>,
  withoutRows: readonly string[],
): Promise<WorkspaceUpgradeIssue[]> {
  const entries = new Map<string, WorkspaceUpgradeIssue>();
  for (const f of failed) entries.set(f.workspaceId, { workspaceId: f.workspaceId, step: f.name, errorClass: errorClassLabel(f.label), blocked: false });
  for (const id of withoutRows) if (!entries.has(id)) entries.set(id, { workspaceId: id, step: null, errorClass: 'NO_CURSOR', blocked: false });
  const q = session.query;
  for (const e of [...entries.values()].slice(0, 50)) {
    const org = orgs.get(e.workspaceId);
    if (!org) continue;
    await q('BEGIN');
    try {
      await q(`SELECT pg_catalog.set_config('rab.organisation_id', $1, true)`, [org]);
      const [r] = (await q('SELECT migration_error FROM core.workspace_schema_registry WHERE workspace_id = $1', [e.workspaceId])) as Array<{ migration_error: string | null }>;
      await q('COMMIT');
      const block = parseUpgradeBlock(r?.migration_error);
      if (block) Object.assign(e, { blocked: true, errorClass: block.errorClass, step: block.step || e.step });
    } catch {
      await q('ROLLBACK').catch(() => undefined);
    }
  }
  return [...entries.values()].slice(0, 50);
}

@Injectable()
export class UpgradeStatusService {
  /** At most one status read per process every 5 minutes (idle-quiet; was 30 s when /healthz polled it). */
  static readonly CACHE_MS = 5 * 60_000;
  private readonly logger = new Logger(UpgradeStatusService.name);
  private cached: { at: number; value: UpgradeStatus } | null = null;
  /** Security review L5: ONE read in flight; concurrent callers on an expired cache share it (one connection, not N). */
  private inFlight: Promise<UpgradeStatus> | null = null;

  /** §81: the held-back summary, held like the status (at most one read per CACHE_MS, only when an admin asks). */
  private heldBack: { at: number; value: HeldBackStep[] | null } | null = null;
  private heldBackInFlight: Promise<HeldBackStep[] | null> | null = null;

  constructor(private readonly dataSource: DataSource) {}

  /**
   * §81 (owner decision 2): the organisations held back by an organisation command, per step, for the platform-admin Health
   * card ONLY. Its one caller is AdminHealthService.probeAll, reached only through report(), which asserts an active platform
   * admin first (behind the controller's PlatformAdminGuard). Never called by /readyz or on a timer: it reads only when an
   * admin opens Health and the held value is older than CACHE_MS. `null` = not readable (no table yet, the separated layout's
   * crewflow_app login, a timeout); the caller then omits the line. Never rejects.
   */
  heldBackOrganisations(): Promise<HeldBackStep[] | null> {
    if (this.heldBack && performance.now() - this.heldBack.at < UpgradeStatusService.CACHE_MS) return Promise.resolve(this.heldBack.value);
    if (!this.heldBackInFlight) {
      this.heldBackInFlight = this.readHeldBack().finally(() => {
        this.heldBackInFlight = null;
      });
    }
    return this.heldBackInFlight;
  }

  private async readHeldBack(): Promise<HeldBackStep[] | null> {
    let value: HeldBackStep[] | null;
    try {
      const runner = this.dataSource.createQueryRunner();
      await runner.connect();
      try {
        value = await readHeldBackOrganisations(upgradeSessionOf(runner));
      } finally {
        await runner.release();
      }
    } catch (error) {
      this.logger.warn(`held-back organisations unavailable (${error instanceof Error ? error.name : 'error'})`);
      value = null;
    }
    this.heldBack = { at: performance.now(), value };
    return value;
  }

  /** The status, read from the database only when the held value is missing or older than CACHE_MS. */
  async status(): Promise<UpgradeStatus> {
    if (this.cached && !this.stale()) return this.cached.value;
    return this.refresh();
  }

  /** Re-read now (boot; after an upgrade). Shares a read already in flight. Never rejects (a failed read is `unknown`). */
  refresh(): Promise<UpgradeStatus> {
    if (!this.inFlight) {
      this.inFlight = this.read().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  /**
   * The held status WITHOUT waiting: null until the first read has finished. When the held value is older than CACHE_MS a
   * re-read starts in the background (at most one per CACHE_MS); the caller still gets the held value at once. /readyz uses
   * this, so a health request never waits on, or adds, a database read of its own.
   */
  cachedStatus(): UpgradeStatus | null {
    if (this.stale()) void this.refresh(); // shares the boot read while it is still in flight
    return this.cached?.value ?? null;
  }

  private stale(): boolean {
    return !this.cached || performance.now() - this.cached.at >= UpgradeStatusService.CACHE_MS; // monotonic clock
  }

  private async read(): Promise<UpgradeStatus> {
    let value: UpgradeStatus;
    let appVersion: string | null = null;
    try {
      appVersion = readAppVersion();
      const runner = this.dataSource.createQueryRunner();
      await runner.connect();
      try {
        value = await readUpgradeStatus(upgradeSessionOf(runner), appVersion);
      } finally {
        await runner.release();
      }
    } catch (error) {
      this.logger.warn(`upgrade status unavailable (${error instanceof Error ? error.name : 'error'})`);
      value = { appVersion, state: 'unknown', step: null, executedByVersion: null, attempt: null, forced: null, at: null };
    }
    this.cached = { at: performance.now(), value };
    return value;
  }
}
