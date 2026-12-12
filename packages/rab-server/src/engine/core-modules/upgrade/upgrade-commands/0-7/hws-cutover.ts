/**
 * OWNER-DB-ULTIMATE Part C3, reduced by §84 C5 (owner decision 2026-12-12, Q4: delete the dead 0.7.0 cutover code): the HWS
 * cutover, an INSTANCE upgrade command in Part B's logbook (one row when it ends: completed, or failed with attempt + 1).
 *
 * WHY IT STILL EXISTS. Release 0.7.0 copied each workspace's rows out of the shared core tables into its own schema. Since
 * DropCoreWorkspaceCopies1786724500000 those core copies no longer exist: the migration refuses to drop them while any holds
 * a row ("run the 0.7.0 cutover first"), so on any database this code runs on there is nothing left to copy. The step stays
 * registered under its 0.7.0 name and timestamp because a fresh 0.8.0 install REPLAYS 0.7.0's instance commands
 * (fresh-install-replay.ts), and a 0.7.0 database whose step ended failed retries it on the next start. What remains is the
 * part that does not read the copies:
 *   C5. Any of the 23 old core copies still present → refuse (CORE_COPIES_PRESENT) before anything is written: verifying a
 *       workspace with nothing copied is only right once that migration has proved them empty and dropped them.
 *   0a. (review C-1, release gate) core.provision_workspace does not build the payroll_run transition guard into new
 *       workspaces (structure level 27) → refuse (PAYROLL_RUN_GUARD_MISSING) before anything is written. (The core half of the
 *       gate checked core.payroll_run, which C5 dropped.)
 *   0. The one-way "cutover active" sentinel (core.hws_cutover_activation) is written, also on a fresh install with no
 *      workspace: from then on routing requires a verified state (fail closed) and new workspaces are marked verified by the
 *      database at insertion.
 *   1. Every READY workspace not yet verified and not blocked by another step: nothing in core to copy (the copies are gone)
 *      → state 'verified', the human-readable audit record, and any block of this step lifted. This is the 0.7.0 command's own
 *      "nothing to copy" path, unchanged.
 *   2. Not-READY workspaces and ones blocked by another step fail only themselves (the resolver already refuses them); the
 *      step then fails (warn and serve, exit 70) and the next start retries only the unverified ones.
 *
 * Twenty (twentyhq/twenty @ eedb0a73) keeps each workspace's data only in its own schema; it never had shared copies.
 */
import type { Query } from '../../upgrade-migration.service';
import type { UpgradeCommand, UpgradeCommandContext } from '../upgrade-command';
import { HWS_CUTOVER_WORKSPACE_LOCK_SQL, workspaceSchemaName } from '../../../tenant/workspace-schema-name';
import { CORE_WORKSPACE_COPY_TABLES } from '../../../../../database/typeorm/core/drop-core-workspace-copies-sql';

export const HWS_CUTOVER_NAME = 'HwsCutover';
export const HWS_CUTOVER_TIMESTAMP = 1786721540100;
/** audit_log action of the human-readable record per verified workspace (never read back: the state table decides). */
export const HWS_CUTOVER_VERIFIED_ACTION = 'workspace.hws_cutover_verified';
/** Same format as workspace-upgrade-block.ts upgradeBlockMarker('HwsCutover', class) (hws-cutover.spec.ts proves it). */
export const HWS_CUTOVER_BLOCK_PREFIX = 'upgrade-blocked: HwsCutover (';
const ANY_BLOCK_PREFIX = 'upgrade-blocked: ';
const SCHEMA_RE = /^workspace_[0-9a-f]{32}$/;

/**
 * Review C-1 (release gate): core.provision_workspace's body creates the payroll_run transition guard in every new workspace
 * (level 27 and later). Catalog only, any role.
 */
export const HWS_CUTOVER_PAYROLL_GUARD_SQL = `SELECT coalesce((SELECT pg_catalog.strpos(p.prosrc, 'CREATE TRIGGER payroll_run_transition_guard BEFORE UPDATE ON') > 0
                   FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('core.provision_workspace(uuid)')), false) AS provision_guard`;

/**
 * Fail closed: the old core copies that still exist. This reduced step may only mark a workspace verified with nothing copied
 * because DropCoreWorkspaceCopies1786724500000 (same release, migrations run first) proved the copies empty and dropped them.
 * Any of them still present (a run with that migration not applied) → refuse (CORE_COPIES_PRESENT) before anything is
 * written. Catalog only.
 */
export const HWS_CUTOVER_CORE_COPIES_SQL = `SELECT t::text AS tbl FROM pg_catalog.unnest($1::text[]) t
 WHERE pg_catalog.to_regclass('core.' || pg_catalog.quote_ident(t)) IS NOT NULL ORDER BY 1`;

/** Pure: what HWS_CUTOVER_PAYROLL_GUARD_SQL's row says is missing (empty = the gate passes). An unreadable row fails closed. */
export function payrollGuardGateProblems(row: { provision_guard?: boolean | null } | undefined): string[] {
  return row?.provision_guard === true ? [] : ['core.provision_workspace does not create the payroll_run guard in new workspaces (structure level 27)'];
}

export function hwsCutoverBlockMarker(errorClass: string): string {
  const cls = errorClass.replace(/[^A-Za-z0-9_]/g, '').slice(0, 60) || 'UNKNOWN';
  return `${HWS_CUTOVER_BLOCK_PREFIX}${cls})`;
}

/** The whole step refused or failed. errorClass is a code label (the runner stores the message as-is in the logbook). */
export class HwsCutoverRefused extends Error {
  constructor(
    readonly errorClass: string,
    message: string,
  ) {
    super(message);
    this.name = 'HwsCutoverRefused';
  }
}

export interface HwsCutoverWorkspace {
  workspaceId: string;
  organisationId: string;
  schemaName: string;
  registryStatus: string | null;
  registrySchema: string | null;
  migrationError: string | null;
  /** core.hws_cutover_state.state (null = never recorded). */
  cutoverState: 'started' | 'verified' | null;
}

export interface WorkspaceCutoverOutcome {
  workspaceId: string;
  status: 'already-verified' | 'nothing-to-copy' | 'failed';
  errorClass?: string;
  problems?: string[];
}

export interface HwsCutoverReport {
  workspaces: WorkspaceCutoverOutcome[];
}

export interface HwsCutoverOptions {
  /** Test seam (integration specs only, never from env): only these workspaces. */
  workspaceIds?: readonly string[];
}

const ours = (marker: string | null) => typeof marker === 'string' && marker.startsWith(HWS_CUTOVER_BLOCK_PREFIX);
const blockedByOther = (marker: string | null) => typeof marker === 'string' && marker.startsWith(ANY_BLOCK_PREFIX) && !ours(marker);

/** Role crewflow (as the Part D runner's enterWorkspace, M-T2), search_path pg_catalog, tenant bound. Inside a transaction. */
async function enter(q: Query, organisationId: string, workspaceId: string): Promise<void> {
  const [r] = (await q(
    `SELECT (current_user IN ('crewflow'::name, 'rab_secure_owner'::name)
             OR coalesce((SELECT x.rolsuper FROM pg_catalog.pg_roles x WHERE x.rolname = current_user), false)) AS allowed,
            EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crewflow') AND pg_catalog.pg_has_role(current_user, 'crewflow', 'SET') AS can_set`,
  )) as Array<{ allowed: boolean; can_set: boolean }>;
  if (!r?.allowed) {
    if (!r?.can_set) throw new HwsCutoverRefused('NO_MIGRATION_ROLE', 'hws cutover: this session is neither crewflow nor able to SET ROLE crewflow');
    await q(`SELECT pg_catalog.set_config('role', 'crewflow', true)`);
  }
  await q(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
  await q(`SELECT pg_catalog.set_config('rab.organisation_id', $1, true), pg_catalog.set_config('rab.workspace_id', $2, true)`, [organisationId, workspaceId]);
  // Review A-2: the same per-workspace lock key as every other writer of the workspace (tenant/workspace-schema-name.ts).
  await q(HWS_CUTOVER_WORKSPACE_LOCK_SQL, [workspaceSchemaName(workspaceId)]);
}

async function inTenant<T>(q: Query, organisationId: string, workspaceId: string, fn: () => Promise<T>): Promise<T> {
  await q('BEGIN');
  try {
    await enter(q, organisationId, workspaceId);
    const result = await fn();
    await q('COMMIT');
    return result;
  } catch (error) {
    await q('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** Every workspace (any status) in id order, with its registry row and its cutover state, read under its organisation. */
export async function scanCutoverWorkspaces(q: Query, only?: readonly string[]): Promise<HwsCutoverWorkspace[]> {
  const out: HwsCutoverWorkspace[] = [];
  let after: string | null = null;
  for (;;) {
    const page = (await q('SELECT workspace_id::text AS workspace_id, organisation_id::text AS organisation_id FROM core.worker_list_workspaces($1, 100)', [after])) as Array<{
      workspace_id: string;
      organisation_id: string;
    }>;
    for (const w of page) {
      if (only && !only.includes(w.workspace_id)) continue;
      const rows = (await inTenant(q, w.organisation_id, w.workspace_id, () =>
        q(
          `SELECT r.status, r.schema_name, r.migration_error,
                  (SELECT s.state FROM core.hws_cutover_state s WHERE s.workspace_id = $1::uuid) AS cutover_state
             FROM (SELECT 1) one LEFT JOIN core.workspace_schema_registry r ON r.workspace_id = $1::uuid`,
          [w.workspace_id],
        ),
      )) as Array<{ status: string | null; schema_name: string | null; migration_error: string | null; cutover_state: 'started' | 'verified' | null }>;
      const r = rows[0];
      out.push({
        workspaceId: w.workspace_id,
        organisationId: w.organisation_id,
        schemaName: workspaceSchemaName(w.workspace_id),
        registryStatus: r?.status ?? null,
        registrySchema: r?.schema_name ?? null,
        migrationError: r?.migration_error ?? null,
        cutoverState: r?.cutover_state ?? null,
      });
    }
    if (page.length < 100) break;
    after = page[page.length - 1]!.workspace_id;
  }
  return out;
}

async function liftBlock(q: Query, ws: HwsCutoverWorkspace): Promise<void> {
  await inTenant(q, ws.organisationId, ws.workspaceId, () =>
    q(`UPDATE core.workspace_schema_registry SET migration_error = NULL WHERE workspace_id = $1::uuid AND pg_catalog.starts_with(migration_error, $2)`, [
      ws.workspaceId,
      HWS_CUTOVER_BLOCK_PREFIX,
    ]),
  );
  ws.migrationError = null;
}

/** core.hws_cutover_state → 'verified'. Role crewflow (the runtime login is refused). */
async function setVerified(q: Query, ws: HwsCutoverWorkspace): Promise<void> {
  await inTenant(q, ws.organisationId, ws.workspaceId, () =>
    q(
      `INSERT INTO core.hws_cutover_state (workspace_id, organisation_id, state, verified_at) VALUES ($1::uuid, $2::uuid, 'verified', pg_catalog.now())
       ON CONFLICT (workspace_id) DO UPDATE SET state = 'verified', verified_at = pg_catalog.now()`,
      [ws.workspaceId, ws.organisationId],
    ),
  );
  ws.cutoverState = 'verified';
}

/** The human-readable record (audit_log is insert-only; never read back — core.hws_cutover_state decides). */
async function recordAudit(q: Query, ws: HwsCutoverWorkspace, metadata: Record<string, unknown>): Promise<void> {
  await inTenant(q, ws.organisationId, ws.workspaceId, () =>
    q(
      `INSERT INTO core.audit_log (id, organisation_id, actor_user_id, action, metadata, entity_type, entity_id, created_at)
       VALUES (pg_catalog.gen_random_uuid(), $1::uuid, NULL, $2, $3::jsonb, 'manager_workspace', $4::uuid, pg_catalog.now())`,
      [ws.organisationId, HWS_CUTOVER_VERIFIED_ACTION, JSON.stringify(metadata), ws.workspaceId],
    ),
  );
}

/** The reduced C3 cutover (see the file comment). Throws HwsCutoverRefused when the step must be recorded failed. */
export async function runHwsCutover(ctx: UpgradeCommandContext, options: HwsCutoverOptions = {}): Promise<HwsCutoverReport> {
  const { query: q, log } = ctx;
  const report: HwsCutoverReport = { workspaces: [] };

  const all = await scanCutoverWorkspaces(q, options.workspaceIds);
  const pending = all.filter((w) => w.cutoverState !== 'verified');
  for (const w of all.filter((x) => x.cutoverState === 'verified')) report.workspaces.push({ workspaceId: w.workspaceId, status: 'already-verified' });
  log(`hws cutover: ${all.length} workspace(s), ${pending.length} pending`);

  // C5: nothing may be marked verified while an old core copy exists. Nothing written yet.
  const present = (await q(HWS_CUTOVER_CORE_COPIES_SQL, [[...CORE_WORKSPACE_COPY_TABLES]])) as Array<{ tbl: string }>;
  if (present.length) {
    throw new HwsCutoverRefused(
      'CORE_COPIES_PRESENT',
      `hws cutover refused: ${present.length} old core copy table(s) still exist (${present.map((r) => `core.${r.tbl}`).join(', ')}); DropCoreWorkspaceCopies1786724500000 must run first. Nothing was written.`,
    );
  }
  // 0a. Review C-1 (release gate). Nothing written yet.
  const [guard] = (await q(HWS_CUTOVER_PAYROLL_GUARD_SQL)) as Array<{ provision_guard: boolean }>;
  const guardProblems = payrollGuardGateProblems(guard);
  if (guardProblems.length) {
    throw new HwsCutoverRefused('PAYROLL_RUN_GUARD_MISSING', `hws cutover refused: ${guardProblems.join('; ')}. Nothing was written.`);
  }
  // 0. The cutover is active from now on (one-way). Role crewflow: the sentinel's only INSERT policy.
  await q('BEGIN');
  try {
    await q(`SELECT pg_catalog.set_config('role', 'crewflow', true), pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
    await q('INSERT INTO core.hws_cutover_activation DEFAULT VALUES ON CONFLICT DO NOTHING');
    await q('COMMIT');
  } catch (error) {
    await q('ROLLBACK').catch(() => undefined);
    throw error;
  }
  if (!pending.length) return report;

  const ready = (w: HwsCutoverWorkspace) => w.registryStatus === 'READY' && w.registrySchema === w.schemaName && SCHEMA_RE.test(w.schemaName);
  const failures: WorkspaceCutoverOutcome[] = [];
  const failOutcome = (w: HwsCutoverWorkspace, errorClass: string, problems: string[]) => {
    const outcome: WorkspaceCutoverOutcome = { workspaceId: w.workspaceId, status: 'failed', errorClass, problems };
    report.workspaces.push(outcome);
    failures.push(outcome);
    log(`hws cutover: ERROR: workspace ${w.workspaceId} ${errorClass}: ${problems.slice(0, 10).join('; ')}`);
  };
  for (const w of pending.filter((x) => !ready(x))) failOutcome(w, 'WORKSPACE_NOT_READY', ['no READY schema under its derived name; provision it first']);
  for (const w of pending.filter((x) => ready(x) && blockedByOther(x.migrationError))) failOutcome(w, 'WORKSPACE_UPGRADE_BLOCKED', ['blocked by another upgrade step']);

  // 1. The core copies are gone (DropCoreWorkspaceCopies1786724500000 proved them empty): nothing to copy, served at once.
  for (const w of pending.filter((x) => ready(x) && !blockedByOther(x.migrationError))) {
    await setVerified(q, w);
    await recordAudit(q, w, { step: HWS_CUTOVER_NAME, outcome: 'nothing-to-copy' });
    if (ours(w.migrationError)) {
      await liftBlock(q, w);
      ctx.markBlockChanged?.();
    }
    report.workspaces.push({ workspaceId: w.workspaceId, status: 'nothing-to-copy' });
    log(`hws cutover: workspace ${w.workspaceId}: nothing in core to copy; verified (served from its own schema)`);
  }

  if (failures.length) {
    throw new HwsCutoverRefused(
      'HWS_CUTOVER_WORKSPACE_FAILED',
      `hws cutover: ${failures.length} workspace(s) failed (${failures.slice(0, 20).map((f) => `${f.workspaceId} ${f.errorClass}`).join(', ')}); the next start retries them.`,
    );
  }
  log('hws cutover: complete');
  return report;
}

export function createHwsCutoverCommand(options: HwsCutoverOptions = {}): UpgradeCommand {
  return {
    name: HWS_CUTOVER_NAME,
    timestamp: HWS_CUTOVER_TIMESTAMP,
    run: async (ctx) => {
      await runHwsCutover(ctx, options);
      return undefined;
    },
  };
}
