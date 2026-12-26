import { assignmentTimeSql, effectiveAssignmentTime } from '@rab/server/modules/scheduling/utils/assignment-time';
import { isPastClockOutGrace } from '@rab/server/modules/attendance/services/missing-clock-out-policy';
import { ShiftAssignment } from '@rab/server/modules/scheduling/entities/shift-assignment.entity';
import { assertTransition, ATTENDANCE_TRANSITIONS, AttendanceStatus, NotificationType, ShiftStatus } from '@rab/shared';
import { DataSource, EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '@rab/server/engine/core-modules/audit/audit.service';
import { businessTables } from '@rab/server/engine/core-modules/tenant/business-tables';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { NotificationService } from '@rab/server/modules/notification/services/notification.service';
import { Attendance } from '@rab/server/modules/attendance/entities/attendance.entity';
import { Shift } from '@rab/server/modules/scheduling/entities/shift.entity';
import { StaffProfile } from '@rab/server/modules/staff/entities/staff-profile.entity';
import { User } from '@rab/server/modules/identity/entities/index';
import { runScopedForOrg } from '../../core/database/scoped-job';
import { claimWorkerEvent, completeWorkerEvent } from '../../core/database/worker-event';
import { resolveResponsibleManager } from '../../core/domain/resolve-responsible-manager';
import { discoverInWorkspaces } from '../../core/database/workspace-discovery';

/**
 * Missing-clock-out detection — flags and notifies, never auto-clocks
 * anyone out (explicit instruction: attendance TRUTH — `clockOutAt`,
 * `workedMinutes`, `earnedPence` — stays under `AttendanceService`'s own
 * rules; this job never writes any of those three). It does move
 * `Attendance.status` to `AttendanceStatus.MISSING_CLOCK_OUT` via the shared
 * `ATTENDANCE_TRANSITIONS` table (the same `assertTransition` guard
 * `AttendanceService` itself uses) — that's a status *label* change only,
 * not a clock-out, and it's what lets the Venue Manager Report show a real
 * "missing clock-out" status instead of inferring one from a null
 * `clockOutAt`. Same two-phase owner-scan + `crewflow`-scoped-mutation shape
 * as `shift-monitor.job.ts` — see that file's doc comment for the full
 * rationale, identical here.
 *
 * Idempotency is a `core.worker_event` claim (`event_key =
 * "missing-clock-out:{attendanceId}"`), the real cross-replica guard — NOT
 * a `Notification` row's existence, which is only ever inserted `if
 * (inAppEnabled)` and would otherwise let two replicas both pass the
 * status check and both flip/notify/audit redundantly. The
 * `Attendance.status` write is still a secondary, independent guard against
 * a THIRD scan from ever re-selecting this row at all (`WHERE a.status IN
 * ('clocked_in', 'on_break')` below no longer matches it), kept for defense in depth.
 */
/** The open attendance states the monitor flags past the grace (M4: on_break too, design §8.2 / A10 fail closed). */
export const OPEN_ATTENDANCE_STATUSES: readonly string[] = [AttendanceStatus.CLOCKED_IN, AttendanceStatus.ON_BREAK];
// Single policy shared with the staff member's own clock-out window and the manager's forgotten clock-out recovery
// (missing-clock-out-policy.ts): flag only strictly AFTER the staff member's own end + QR_POST_SHIFT_GRACE_MINUTES, the
// value every caller passes in (`clockOutGraceMinutes`) from the validated environment.

export interface AttendanceMonitorResult {
  flagged: number;
}

interface ScanCandidate {
  attendance_id: string;
  organisation_id: string;
  workspace_id: string | null;
}

/**
 * D-Q4a (refactor only, no behaviour change): discovery for ONE workspace (the scopes with clocked-in, not clocked-out
 * attendance), then the unchanged second phase (`processAttendanceMonitorScopes`: per scope the overdue candidates, per
 * candidate `flagMissingClockOutCandidate` in its own scoped transaction). The combined shift scan calls the same two
 * functions; `runAttendanceMonitorCycle` stays the separate-mode entry with the same SQL in the same order.
 */
export interface AttendanceMonitorDeps {
  notificationService: NotificationService;
  auditService: AuditService;
  /** `QR_POST_SHIFT_GRACE_MINUTES`: the staff member's clock-out window after their own end (owner decision 2026-11-14). */
  clockOutGraceMinutes: number;
}

export type AttendanceMonitorScope = Omit<ScanCandidate, 'attendance_id'>;
export type AttendanceMonitorCandidate = ScanCandidate;

export async function discoverAttendanceMonitorScopes(manager: EntityManager): Promise<AttendanceMonitorScope[]> {
  const t = businessTables(manager);
  return await manager.query<Omit<ScanCandidate, 'attendance_id'>[]>(`
        SELECT DISTINCT a.organisation_id, a.workspace_id
        FROM ${t.attendance} a
        JOIN ${t.shift} s ON s.id = a.shift_id
        WHERE a.status IN ('clocked_in', 'on_break')
          AND a.clock_out_at IS NULL
          AND s.status != 'cancelled'

      `);
}

export async function runAttendanceMonitorCycle(
  ownerDataSource: DataSource,
  tenantContext: TenantContextService,
  notificationService: NotificationService,
  auditService: AuditService,
  clockOutGraceMinutes: number,
): Promise<AttendanceMonitorResult> {
  const scopes = await discoverInWorkspaces(ownerDataSource, tenantContext, discoverAttendanceMonitorScopes);
  return processAttendanceMonitorScopes(tenantContext, { notificationService, auditService, clockOutGraceMinutes }, scopes);
}

/** Everything after discovery, unchanged: per scope the overdue candidates (LIMIT 500), then one transaction per candidate. */
export async function processAttendanceMonitorScopes(
  tenantContext: TenantContextService,
  deps: AttendanceMonitorDeps,
  scopes: readonly AttendanceMonitorScope[],
): Promise<AttendanceMonitorResult> {
  // Discover eligible assignment IDs with all assignment RLS policies active.
  // Filtering before the per-workspace limit prevents later-ending attendance
  // from hiding shorter assignments that are already overdue.
  // SQL-injection lint (owner login): the grace is a bound integer parameter, never text spliced into the interval literal.
  const grace = deps.clockOutGraceMinutes;
  if (!Number.isInteger(grace) || grace < 0) throw new Error('clockOutGraceMinutes must be a non-negative integer.');
  const candidates: ScanCandidate[] = [];
  for (const scope of scopes) {
    const due = await runScopedForOrg(tenantContext, scope.organisation_id, scope.workspace_id, (manager) => discoverMissingClockOutInWorkspace(manager, grace));
    candidates.push(...due);
  }

  let flagged = 0;
  for (const candidate of candidates) {
    const didFlag = await runScopedForOrg(tenantContext, candidate.organisation_id, candidate.workspace_id, (manager) =>
      flagMissingClockOutCandidate(manager, deps, candidate),
    );
    if (didFlag) flagged += 1;
  }

  return { flagged };
}

/** Per scope, the overdue missing-clock-out candidates (LIMIT 500), on the caller's RLS-bound manager (exported for the B2 parity spec). */
export function discoverMissingClockOutInWorkspace(manager: EntityManager, grace: number): Promise<ScanCandidate[]> {
  const t = businessTables(manager);
  // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
  return manager.query<ScanCandidate[]>(`
        SELECT a.id AS attendance_id, a.organisation_id, a.workspace_id
        FROM ${t.attendance} a
        JOIN ${t.shift} s ON s.id=a.shift_id
        JOIN ${t.shift_assignment} sa ON sa.id=a.shift_assignment_id
        WHERE a.status IN ('clocked_in', 'on_break') AND a.clock_out_at IS NULL
          AND s.status!='cancelled'
          AND ${assignmentTimeSql().end} < now() - make_interval(mins => $1::int)
        ORDER BY ${assignmentTimeSql().end}, a.id LIMIT 500
      `, [grace]);
}

/** One overdue attendance row, inside the caller's scoped transaction (re-check, claim, status label, notify, audit). */
export async function flagMissingClockOutCandidate(manager: EntityManager, deps: AttendanceMonitorDeps, candidate: AttendanceMonitorCandidate): Promise<boolean> {
  const attendance = await manager.findOne(Attendance, { where: { id: candidate.attendance_id } });
  // M4 (design §8.2, A10): an attendance left ON A BREAK past the grace is flagged exactly like one left clocked in; the
  // open break (once breaks exist) stays as it is for the manager's missing-clock-out recovery.
  if (!attendance || !OPEN_ATTENDANCE_STATUSES.includes(attendance.status) || attendance.clockOutAt) return false;
  const shift = await manager.findOne(Shift, { where: { id: attendance.shiftId } });
  const assignment = await manager.findOne(ShiftAssignment, { where: { id: attendance.shiftAssignmentId } });
  if (!shift || !assignment || !isPastClockOutGrace(effectiveAssignmentTime(assignment, shift).endsAt, deps.clockOutGraceMinutes, new Date())) return false;
  // PHASE 5 (§9) — the discovery scan already excludes `s.status =
      // 'cancelled'`, but this per-candidate re-check never repeated that
  // exclusion, so a cancellation landing between the scan and this
  // candidate's own transaction could still flag/notify a missing
  // clock-out for a shift that's since been cancelled. This does NOT
  // suppress missing-clock-out handling for genuine attendance — the
  // row only ever reaches here once it is open (clocked in or on a break)
  // (someone really did clock in) — it only closes the race so the
  // per-candidate check matches the discovery query's own already-
  // decided exclusion, exactly like every other job in this package.
  // `clockInAt`/`clockOutAt`/`workedMinutes`/`earnedPence` are never
  // touched by this job either way (see the class doc comment) — a
  // cancelled shift's real attendance facts are preserved regardless.
  if (shift.status === ShiftStatus.CANCELLED) return false;

  const staffProfile = await manager.findOne(StaffProfile, { where: { id: attendance.staffProfileId } });
  const user = staffProfile ? await manager.findOne(User, { where: { id: staffProfile.userId } }) : null;
  // WORK-02 — `staffProfile.createdBy` records who onboarded the STAFF
  // MEMBER (an HR relationship), never who is responsible for THIS
  // shift assignment; falling back to the staff member's own user id
  // sent an "operational manager" notification to the staff member
  // themselves. Replaced with the same canonical resolver
  // `late-clock-in.job.ts` already uses — see its own doc comment for
  // the full rationale. `null` (no valid manager found) is handled
  // below: the event still completes and the status transition still
  // happens, there is simply no one to notify — never an invented
  // fallback recipient.
  const resolvedManager = await resolveResponsibleManager(manager, candidate.organisation_id, assignment, shift);

  const eventId = await claimWorkerEvent(manager, {
    organisationId: candidate.organisation_id,
    workspaceId: candidate.workspace_id,
    eventKey: `missing-clock-out:${attendance.id}`,
    eventType: 'missing_clock_out',
    entityType: 'attendance',
    entityId: attendance.id,
  });
  if (!eventId) return false; // another replica/tick already claimed this occurrence

  // Status label only — clockOutAt/workedMinutes/earnedPence are never
  // touched here (see the class doc comment).
  assertTransition(ATTENDANCE_TRANSITIONS, attendance.status, AttendanceStatus.MISSING_CLOCK_OUT);
  await manager.update(Attendance, attendance.id, { status: AttendanceStatus.MISSING_CLOCK_OUT });

  // WORK-02 — the manager notification is conditional on a real,
  // validated recipient; there is no fallback recipient. The status
  // transition and audit record above/below always happen regardless —
  // "no one to notify" is a safe, complete outcome, never a reason to
  // invent one or leave the event unclaimed.
  if (resolvedManager) {
    await deps.notificationService.notify(manager, {
      organisationId: candidate.organisation_id,
      userId: resolvedManager.userId,
      type: NotificationType.ATTENDANCE_MISSING_CLOCK_OUT,
      title: 'Missing clock-out',
      message: `${user ? `${user.firstName} ${user.lastName}` : 'A staff member'} has not clocked out from a shift that ended at ${effectiveAssignmentTime(assignment, shift).endsAt.toISOString()}.`,
      relatedEntityType: 'attendance',
      relatedEntityId: attendance.id,
    });
  }
  await deps.auditService.record(manager, { organisationId: candidate.organisation_id, userId: '' }, AuditAction.SHIFT_ASSIGNMENT_MISSING_CLOCK_OUT_FLAGGED, {
    targetUserId: user?.id,
    metadata: {
      attendanceId: attendance.id,
      notifiedManagerUserId: resolvedManager?.userId ?? null,
      managerResolutionSource: resolvedManager?.source ?? 'none',
    },
    actorUserId: null,
  });
  await completeWorkerEvent(manager, eventId);
  return true;
}

/**
 * Idle-quiet B2 — missing clock-out: clocked in or on a break (M4, same predicate as the discovery), not clocked out, shift not
 * cancelled; due at end + grace.
 * Read by core/scheduler/next-due-queries.ts after each run. READ ONLY, on the caller's RLS-bound workspace manager: the
 * time in ms until this scan's discovery above could next return a row, on the database clock (≤ 0: already overdue; NULL:
 * nothing due). It only chooses WHEN the unchanged cycle runs next; it never decides an outcome.
 */
export function nextAttendanceMonitorDueInWorkspace(manager: EntityManager, clockOutGraceMinutes: number): Promise<Array<{ due_in_ms: string | number | null }>> {
  const t = businessTables(manager);
  return manager.query(
    // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
    `SELECT EXTRACT(EPOCH FROM (min(${assignmentTimeSql().end}) + make_interval(mins => $1::int) - clock_timestamp())) * 1000 AS due_in_ms
         FROM ${t.attendance} a
         JOIN ${t.shift} s ON s.id = a.shift_id
         JOIN ${t.shift_assignment} sa ON sa.id = a.shift_assignment_id
        WHERE a.status IN ('clocked_in', 'on_break') AND a.clock_out_at IS NULL
          AND s.status != 'cancelled'`,
    [clockOutGraceMinutes],
  );
}
