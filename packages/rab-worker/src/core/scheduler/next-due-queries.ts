import { DataSource, EntityManager } from 'typeorm';

import type { PlannedScanJobName } from '@rab/server/engine/worker-shared/business-scan-planning.contract';
import { discoverInWorkspaces } from '../database/workspace-discovery';
import type { WorkerJobDependencies } from './worker-dependencies';
import { nextManagerConfirmationDueInWorkspace, nextOfferExpiryDueInWorkspace } from '../../queues/rab-offers/offer-expiry.job';
import { nextShiftReportDueInWorkspace } from '../../queues/rab-reports/shift-report-scheduler.job';
import { nextAttendanceMonitorDueInWorkspace } from '../../queues/rab-shifts/attendance-monitor.job';
import { nextLateClockInDueInWorkspace } from '../../queues/rab-shifts/late-clock-in.job';
import { nextShiftMonitorDueInWorkspace } from '../../queues/rab-shifts/shift-monitor.job';

/**
 * Idle-quiet B2: for each planned business scan, the time until its discovery query could next return a row — READ ONLY,
 * run after the scan's own cycle, through the SAME workspace walk the scans use (`discoverInWorkspaces`: the routing list
 * from core.worker_list_workspaces, then one READ ONLY tenant transaction per workspace with organisation, workspace and
 * the worker actor bound by SET LOCAL, FORCE RLS). Nothing here writes, and nothing here decides a business outcome: the
 * value only chooses WHEN the unchanged scan runs next (business-scan-planning.contract.ts `nextPlannedRunAt`).
 *
 * Each query returns ONE row per workspace, `due_in_ms` = (earliest due time − clock_timestamp()) in ms, measured on the
 * database clock so a Worker/database clock skew cannot move a plan. NULL = nothing due in that workspace. A value ≤ 0
 * means rows are already overdue (a failure or a LIMIT left them): the planner then retries at the scan's pre-B2 interval.
 *
 * Each predicate is the scan's own discovery predicate with `now()` replaced by "the row's due time": a row enters the
 * discovery result exactly when the planned time passes. Where a scan's discovery is purely event-driven (cancellation
 * follow-up, replacement staff, final timesheet) there is no due time: those are woken by the writes that feed them and
 * re-run after any run that did work (`null` here).
 */

export interface NextDueSettings {
  lateClockInGraceMinutes: number;
  clockInEarlyMinutes: number;
  clockOutGraceMinutes: number;
  reportAvailableBeforeMinutes: number;
}

type DueRow = { due_in_ms: string | number | null };

/**
 * The workspace query of each planned scan, defined NEXT TO the scan's own discovery in its job file (null: an
 * event-driven scan, no due time). Exported for the SQL pins in the spec.
 */
export const NEXT_DUE_QUERIES: Readonly<Record<PlannedScanJobName, ((manager: EntityManager, s: NextDueSettings) => Promise<DueRow[]>) | null>> = Object.freeze({
  'offer-expiry': (manager: EntityManager) => nextOfferExpiryDueInWorkspace(manager),
  'manager-confirmation-timeout': (manager: EntityManager) => nextManagerConfirmationDueInWorkspace(manager),
  'replacement-staff': null,
  'late-clock-in': (manager: EntityManager, s: NextDueSettings) => nextLateClockInDueInWorkspace(manager, s.lateClockInGraceMinutes),
  'shift-monitor': (manager: EntityManager, s: NextDueSettings) => nextShiftMonitorDueInWorkspace(manager, s.clockInEarlyMinutes),
  'attendance-monitor': (manager: EntityManager, s: NextDueSettings) => nextAttendanceMonitorDueInWorkspace(manager, s.clockOutGraceMinutes),
  'shift-cancellation-followup': null,
  'shift-report-scheduler': (manager: EntityManager, s: NextDueSettings) => nextShiftReportDueInWorkspace(manager, s.reportAvailableBeforeMinutes),
  'final-timesheet': null,
});

/**
 * ms until `jobName`'s next due time across every routable workspace (the minimum), null when nothing is due anywhere or
 * the scan is event-driven. Throws on a query failure or a non-finite due time (the caller then plans a retry at the
 * pre-B2 interval: fail closed).
 */
export async function nextDueInMs(
  runtime: DataSource,
  tenant: WorkerJobDependencies['tenantContext'],
  jobName: PlannedScanJobName,
  settings: NextDueSettings,
  /** Test seam: only this organisation's workspaces (discoverInWorkspaces' trusted-page filter). Production passes none. */
  organisationId?: string,
): Promise<number | null> {
  const query = NEXT_DUE_QUERIES[jobName];
  if (query === undefined) throw new Error(`${jobName} is not a planned scan`);
  if (query === null) return null;
  for (const [key, value] of Object.entries(settings)) {
    if (!Number.isInteger(value) || value < 0) throw new Error(`next-due settings: ${key} must be a non-negative integer`);
  }
  const rows = await discoverInWorkspaces(runtime, tenant, (manager) => query(manager, settings), organisationId);
  let min: number | null = null;
  for (const row of rows) {
    if (row.due_in_ms === null || row.due_in_ms === undefined) continue;
    const value = Number(row.due_in_ms);
    // Review F3: a value that is not a finite number is a broken query, never "nothing due" — throw, so the caller plans
    // a retry at the pre-B2 interval (fail closed).
    if (!Number.isFinite(value)) throw new Error(`${jobName}: next-due query returned a non-finite due time`);
    if (min === null || value < min) min = value;
  }
  return min;
}
