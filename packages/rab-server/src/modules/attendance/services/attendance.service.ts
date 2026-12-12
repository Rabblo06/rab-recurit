import { randomUUID } from 'node:crypto';
import { effectiveAssignmentBreakMinutes } from '../../scheduling/utils/assignment-time';
import { beginAssistantRead } from '../../../engine/utils/assistant-read.util';
import { effectiveAssignmentTime, assignmentTimeSql, ScheduledWindow } from '../../scheduling/utils/assignment-time';
import { completeShiftIfSettled } from '../../scheduling/utils/complete-shift-if-settled';
import { effectiveRoleSql, staffRoleJoinSql } from '../../scheduling/utils/staff-role';
import {
  assertSafePence,
  assertTransition,
  ATTENDANCE_TRANSITIONS,
  AttendanceStatus,
  AttendanceStatusType,
  applyOfflinePunchTime,
  assessCaptureTime,
  computeWorkedMinutes,
  evaluateLocationEvidence,
  haversineDistanceMeters,
  isGeofenceConfigured,
  LocationEvidencePolicy,
  payForMinutes,
  PermissionFlag,
  SHIFT_ASSIGNMENT_TRANSITIONS,
  SHIFT_TRANSITIONS,
  ShiftAssignmentStatus,
  ShiftStatus,
  type OfflinePunchTime,
} from '@rab/shared';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';

import { Shift } from '../../scheduling/entities/shift.entity';
import { ShiftAssignment } from '../../scheduling/entities/shift-assignment.entity';
import { StaffProfile } from '../../staff/entities/staff-profile.entity';
import { Venue } from '../../venue/entities/venue.entity';
import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { EnvironmentService } from '../../../engine/core-modules/environment/environment.service';
import { PermissionsService } from '../../../engine/core-modules/permissions/permissions.service';
import { FieldPolicyService } from '../../identity/member-access/field-policy.service';
import { ResourceScope, ResourceScopeService } from '../../../engine/core-modules/resource-scope/resource-scope.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { RealtimeEventService, RealtimeEventType } from '../../../engine/core-modules/realtime/realtime-event.service';
import { attendanceAudience } from '../../../engine/core-modules/realtime/realtime-recipients';
import { isLegacyUnpagedRequest, KeysetPaginationDto, keysetSkipTake, LEGACY_UNPAGED_LIMIT, paginationSkipTake } from '../../../engine/dto/pagination.dto';
import { decodeOptionalKeysetCursor, keysetBeforeSql, keysetPage, keysetTimestampSql } from '../../../engine/dto/keyset-cursor';
import { toIlikePattern } from '../../../engine/utils/ilike-pattern.util';
import { AttendanceLocationDto } from '../dto/attendance-location.dto';
import { CheckInDto, OnBehalfPunchDto } from '../dto/check-in.dto';
import { ClockInDto } from '../dto/clock-in.dto';
import { ClockOutDto } from '../dto/clock-out.dto';
import { CorrectAttendanceDto } from '../dto/correct-attendance.dto';
import { GeofenceExitDto } from '../dto/geofence-exit.dto';
import { ATTENDANCE_RECORD_REASONS, RecordAttendanceDto } from '../dto/record-attendance.dto';
import { ListAttendanceDto } from '../dto/list-attendance.dto';
import { Attendance } from '../entities/attendance.entity';
import { AttendanceCorrection } from '../entities/attendance-correction.entity';
import { ShiftReport } from '../entities/shift-report.entity';
import {
  AlreadyClockedInException,
  AttendanceFlaggedMissingException,
  CheckInRequiredException,
  CheckInTooEarlyException,
  CheckInWindowClosedException,
  ClockInConfirmationRequiredException,
  ClockInTooEarlyAbsoluteException,
  ClockInTooEarlyException,
  ClockWindowClosedException,
  GeofenceMisconfiguredException,
  InvalidClockOutTimeException,
  LocationAccuracyTooLowException,
  locationEvidenceException,
  NotClockedInException,
  OfflinePunchRejectedException,
  PresenceEvidenceRequiredException,
  PresenceNotVerifiedException,
  OwnAttendanceReviewException,
  ReasonTooShortException,
  StaffNotCheckedInException,
} from '../exceptions/attendance.exceptions';
import { mapAttendanceGuardError } from './attendance-guard-errors';
import { AttendanceQrService } from './attendance-qr.service';
import { isPastClockOutGrace } from './missing-clock-out-policy';
import { ATTENDANCE_VERSION_SQL, ShiftReportDetail, ShiftReportService } from './shift-report.service';
import { attendanceListCountSql, attendanceListHydrateSql, attendanceListKeysSql, attendanceListRoleVisibleSql } from './attendance-list-sql';
import { businessTables } from '../../../engine/core-modules/tenant/business-tables';

/** Same allowlist-via-lookup-map pattern as `StaffService`'s `STAFF_SORT_COLUMNS` — see that file's comment. Raw SQL column expressions, never a client-supplied string. */
/**
 * The ONE manager-facing attendance read scope (extracted from `AttendanceService.list()` unchanged; AI Phase 1 reuses
 * it): a Venue Manager reads attendance at their assigned venues (`s` = the shift), a normal Manager attendance of the
 * Staff they created (`sp` = the staff profile).
 */
export function attendanceReadScopeCondition(scope: ResourceScope, ctx: Pick<AuthContext, 'userId'>, nextParam: (value: unknown) => string): string {
  return scope.kind === 'venue' ? `s.venue_id = ANY(${nextParam(scope.venueIds)}::uuid[])` : `sp.created_by = ${nextParam(ctx.userId)}`;
}

/** AI Phase 1 attendance aggregate — counts only. */
export interface AssistantAttendanceSummary {
  records: number;
  byStatus: Record<AttendanceStatusType, number>;
  lateClockIns: number;
  lateGraceMinutes: number;
  noShows: { confirmed: number; provisional: number };
  /** AI Phase 3: booked assignments (confirmed / completed / no-show) STARTING in [from, to). */
  assignmentsStarting: number;
  /** AI Phase 3: of those, the ones with a recorded clock-in. */
  attendedAssignments: number;
}

const ATTENDANCE_SORT_COLUMNS: Record<string, string> = {
  clockInAt: 'a.clock_in_at',
  staff: 'u.first_name',
  venue: 'v.name',
  workedMinutes: 'a.worked_minutes',
  earnedPence: 'a.earned_pence',
};

/** Postgres SQLSTATE for a unique-constraint violation (the partial "one active attendance per staff" index). */
const POSTGRES_UNIQUE_VIOLATION = '23505';

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === POSTGRES_UNIQUE_VIOLATION;
}

/**
 * `GET /attendance` (manager list). `total` is the exact count on page 1 only and `null` on every later page (owner
 * decision 60); `hasMore` says whether another page follows on every page.
 */
export interface AttendanceListPage {
  data: AttendanceSummary[];
  total: number | null;
  hasMore: boolean;
}

export interface AttendanceSummary {
  id: string;
  status: string;
  clockInAt: Date;
  clockOutAt: Date | null;
  workedMinutes: number | null;
  earnedPence: number | null;
  breakMinutes: number | null;
  locationVerified: boolean;
  clockOutMethod: string | null;
  shiftId: string;
  startsAt: Date;
  endsAt: Date;
  venueName: string;
  roleName: string;
  staffProfileId: string;
  staffName: string;
  /** Opaque stored_file id of the venue's profile photo (load with GET /files/:id), or null. */
  venuePhotoFileId: string | null;
  /**
   * This attendance's payroll record status (`PayrollRecordStatus`), or null when no record exists yet (report not
   * finalised) or the caller may not read it (payroll_record RLS: own record for Staff, non-venue workspace managers).
   * Staff History shows a shift only when this is approved / processing / paid (owner rule 2026-10-20).
   */
  payrollStatus: string | null;
  /** Approved gross pay in integer pence, set ONLY while `payrollStatus` is approved / processing / paid; else null. */
  payrollApprovedPence: number | null;
  /** `ClockInMethod` ('staff' | 'manager_on_behalf' | 'manager_correction'), or null for rows recorded before it existed. */
  clockInMethod: string | null;
  /** This booking must be checked in before clock-in (false only for bookings made before Check In shipped). */
  checkInRequired: boolean;
  /** Server time of the booking's Check In, or null. */
  checkedInAt: Date | null;
  /** 'staff' | 'qr' | null. */
  checkInSource: string | null;
}

/** Minimum words in a Venue Manager on-behalf punch reason (owner design: "Add a 10 words reason"). */
export const ON_BEHALF_REASON_MIN_WORDS = 10;

/** Staff-facing Check In state of one booking (POST /attendance/check-in, GET /attendance/me/shift/:shiftId/check-in). */
export interface CheckInState {
  shiftId: string;
  /** false only for bookings made before Check In shipped (Clock In does not need it then; Check In is still allowed). */
  checkInRequired: boolean;
  checkedInAt: string | null;
  checkInSource: string | null;
  /** The venue enforced its geofence and the check-in fix passed it. */
  locationVerified: boolean;
  distanceM: number | null;
  accuracyM: number | null;
  /** The venue requires location evidence (lat, lng, accuracyM, capturedAt) for Check In, Clock In and Clock Out. */
  geofenceEnforced: boolean;
  /** Check In / Clock In window (CLOCK_IN_EARLY_MINUTES before the booking's start .. QR_POST_SHIFT_GRACE_MINUTES after its end). */
  window: { opensAt: string; closesAt: string };
  /** An attendance row (clock-in) already exists for this booking. */
  clockedIn: boolean;
  /** true when this call found an existing Check In and changed nothing (idempotent repeat). */
  alreadyCheckedIn: boolean;
  serverNow: string;
}

/** `GET /attendance/me/history` when `limit`/`cursor` is sent (Phase C1, contract §3). */
export interface AttendanceHistoryPage {
  data: AttendanceSummary[];
  /** Opaque keyset cursor for the next page, or null when there are no more rows. */
  nextCursor: string | null;
}

const ATTENDANCE_SUMMARY_SELECT = (manager: EntityManager) => {
  const t = businessTables(manager);
  // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
  return `
  SELECT
    a.id, a.status, a.clock_in_at, a.clock_out_at, a.worked_minutes, a.earned_pence,
    a.break_minutes, a.location_verified, a.clock_out_method, a.clock_in_method,
    sa.check_in_required, sa.checked_in_at, sa.check_in_source,
    s.id AS shift_id, ${assignmentTimeSql().start} AS starts_at, ${assignmentTimeSql().end} AS ends_at,
    v.name AS venue_name, v.photo_file_id AS venue_photo_file_id, jr.name AS role_name,
    sp.id AS staff_profile_id, u.first_name, u.last_name,
    pr.status AS payroll_status,
    CASE WHEN pr.status IN ('approved','processing','paid') THEN pr.amount_pence END AS payroll_approved_pence
  FROM ${t.attendance} a
  JOIN ${t.shift_assignment} sa ON sa.id = a.shift_assignment_id
  JOIN ${t.shift} s ON s.id = a.shift_id
  JOIN ${t.venue} v ON v.id = s.venue_id
  ${staffRoleJoinSql('sa')}
  JOIN ${t.job_role} jr ON jr.id = ${effectiveRoleSql('s')}
  JOIN ${t.staff_profile} sp ON sp.id = a.staff_profile_id
  JOIN core."user" u ON u.id = sp.user_id
  LEFT JOIN ${t.payroll_record} pr ON pr.attendance_id = a.id
`;
};

function toAttendanceSummary(r: Record<string, unknown>): AttendanceSummary {
  return {
    id: r.id as string,
    status: r.status as string,
    clockInAt: r.clock_in_at as Date,
    clockOutAt: (r.clock_out_at as Date) ?? null,
    workedMinutes: r.worked_minutes === null || r.worked_minutes === undefined ? null : Number(r.worked_minutes),
    earnedPence: r.earned_pence === null || r.earned_pence === undefined ? null : assertSafePence(Number(r.earned_pence), 'attendance.earned_pence'),
    breakMinutes: r.break_minutes === null || r.break_minutes === undefined ? null : Number(r.break_minutes),
    locationVerified: Boolean(r.location_verified),
    clockOutMethod: (r.clock_out_method as string) ?? null,
    shiftId: r.shift_id as string,
    startsAt: r.starts_at as Date,
    endsAt: r.ends_at as Date,
    venueName: r.venue_name as string,
    roleName: r.role_name as string,
    staffProfileId: r.staff_profile_id as string,
    staffName: `${r.first_name} ${r.last_name}`,
    venuePhotoFileId: (r.venue_photo_file_id as string) ?? null,
    payrollStatus: (r.payroll_status as string) ?? null,
    payrollApprovedPence: r.payroll_approved_pence === null || r.payroll_approved_pence === undefined ? null : assertSafePence(Number(r.payroll_approved_pence), 'payroll_record.amount_pence'),
    clockInMethod: (r.clock_in_method as string) ?? null,
    checkInRequired: Boolean(r.check_in_required),
    checkedInAt: (r.checked_in_at as Date) ?? null,
    checkInSource: (r.check_in_source as string) ?? null,
  };
}

/** Words that carry a letter or digit ("- - -" is not a reason). */
function countWords(text: string): number {
  return text.trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/**
 * How the time of a staff member's own punch is decided (Decision 106; M4 DESIGN §4.4 / §7.4). The ONE clock-in and clock-out
 * code path takes it explicitly:
 *   - `live`: the online routes — server time at the write, exactly as before (no time source or claimed time is written);
 *   - `offline`: only from applyOfflinePunch, after the kill switch, the finalise lock, the review gate, the venue's offline
 *     flag and the pay-safe bound (@rab/shared applyOfflinePunchTime) have all passed. The database guard
 *     (AttendanceStaffPunchGuardOffline1786723540000) re-checks the same bounds for the runtime role.
 */
type PunchTime =
  | { kind: 'live' }
  | { kind: 'offline'; at: Date; timeSource: 'offline_anchored' | 'offline_untrusted'; claimedAt: Date | null; clampedToSchedule: boolean };

/**
 * Owner rule M-2 (2026-12-12) on top of D5: an offline punch is never applied more than OFFLINE_SYNC_MAX_DELAY_HOURS (72 h, a
 * deployment may only make it stricter) after it was captured. @rab/shared boundOfflinePunchTime already turns such a punch into
 * `too_late`; this re-checks the anchored capture time against the server's arrival time so a caller that skipped or mis-applied
 * the bound cannot get past it. Pure; fails closed (true) on a limit outside 1-72. An untrusted punch has no verified capture time
 * (it is applied at its arrival, D4), so it is not judged here.
 */
export function offlineSyncTooLate(time: OfflinePunchTime, receivedAt: Date, maxDelayHours: number): boolean {
  if (time.kind === 'too_late') return true;
  if (time.kind !== 'anchored') return false;
  if (!Number.isInteger(maxDelayHours) || maxDelayHours < 1 || maxDelayHours > 72) return true;
  return receivedAt.getTime() - time.claimedAt.getTime() > maxDelayHours * 3_600_000;
}

/**
 * One offline punch, as the future `POST /attendance/me/sync` orchestrator (design PR 6) hands it over after verifying the
 * entry's device-key signature and its server-signed ticket. `time` MUST come from @rab/shared boundOfflinePunchTime over a
 * VERIFIED ticket (never from the phone's wall clock); the arrival time R is the server's own clock at the write.
 */
export interface OfflinePunchInput {
  type: 'clock_in' | 'clock_out';
  shiftId: string;
  time: OfflinePunchTime;
  /**
   * The phone's own wall-clock reading at the press, UNVERIFIED. Never used to decide a time: recorded only as the claimed
   * time of an untrusted clock-in (applied at arrival, D4), which the database guard requires to be present.
   */
  deviceClaimedAt?: Date | null;
  qrToken: string;
  lat?: number;
  lng?: number;
  accuracyM?: number;
  capturedAt?: string;
}

/**
 * Real Clock In/Out — every timestamp is server-authoritative (`now()` at
 * the moment the request is processed), never accepted from the client.
 * `staffProfileId` is always resolved from `ctx.userId` (the verified JWT),
 * never a client-supplied id — a Staff account can only ever act on its own
 * `StaffProfile`, so Staff A structurally cannot clock into or read Staff
 * B's attendance, even by guessing an id (rab-workforce-architecture.md §5.2).
 * The one exception is an offline punch (applyOfflinePunch, Decision 106; no route yet and locked off until M5): its time is
 * the server's own bound over a server-signed ticket, clamped to the schedule, never the phone's wall clock.
 */
@Injectable()
export class AttendanceService {
  private readonly logger = new Logger(AttendanceService.name);

  /** Wave 5: field-level read policy (money needs payroll.view) for every MANAGER-facing attendance read. */
  @Inject(FieldPolicyService)
  private readonly fieldPolicy!: FieldPolicyService;

  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly auditService: AuditService,
    private readonly resourceScope: ResourceScopeService,
    private readonly env: EnvironmentService,
    private readonly attendanceQr: AttendanceQrService,
    private readonly permissions: PermissionsService,
    private readonly shiftReports: ShiftReportService,
  ) {}

  /**
   * Every attendance WRITE path's transaction (ATT-GUARD, #368 review): a refusal by the database's attendance guard
   * (core.attendance_staff_punch_guard) becomes a 409 (mapAttendanceGuardError), never a 500. Every other error is unchanged.
   */
  private attendanceWriteTx<T>(ctx: AuthContext, fn: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.tenantContext.runInWorkspaceContext(ctx, fn).catch((error: unknown) => {
      throw mapAttendanceGuardError(error);
    });
  }

  /**
   * ATT-GUARD (#368 review, owner trade-off): a manager never reviews their own hours (payroll_record_update's notOwnHours).
   * Refuses (409 OWN_ATTENDANCE_REVIEW) when the given staff profile is the caller's own; the database refuses the same write.
   */
  private async assertNotOwnAttendance(manager: EntityManager, ctx: AuthContext, staffProfileId: string): Promise<void> {
    const t = businessTables(manager);
    const own = await manager.query(`SELECT 1 FROM ${t.staff_profile} WHERE id = $1 AND user_id = $2`, [staffProfileId, ctx.userId]);
    if (own.length > 0) throw new OwnAttendanceReviewException();
  }

  /** C1b realtime outbox — property-injected so the constructor signature (and every existing construction) is unchanged. */
  @Inject(RealtimeEventService)
  private readonly realtimeEvents!: RealtimeEventService;

  /**
   * C1b realtime (always inside the caller's transaction): attendance.changed → the staff member, the shift's owner and
   * the venue's managers. Ids only — never times, location, minutes or pay. A fresh key per occurrence: one attendance
   * row legitimately changes many times (clock-in, clock-out, corrections).
   */
  private async emitAttendanceChanged(manager: EntityManager, ctx: AuthContext, attendanceId: string): Promise<void> {
    await this.realtimeEvents.recordForRecipients(manager, {
      organisationId: ctx.organisationId!, eventKey: `attendance.changed:${attendanceId}:${randomUUID()}`, eventType: RealtimeEventType.ATTENDANCE_CHANGED, entityType: 'attendance', entityId: attendanceId,
    }, (m) => attendanceAudience(m, attendanceId));
  }

  /**
   * Server-authoritative attendance window: `[startsAt - CLOCK_IN_EARLY_MINUTES, endsAt + QR_POST_SHIFT_GRACE_MINUTES]`
   * (the Shift QR uses the same grace past the shift's current end — `AttendanceQrService.validUntil`, checked at scan
   * time). Check In uses the SAME window (FLAGGED owner decision 2026-10-21:
   * opening reuses CLOCK_IN_EARLY_MINUTES, closing reuses the QR post-shift grace — never unlimited). Pure UTC delta
   * arithmetic against `timestamptz` columns: overnight shifts and DST need nothing special. Structured exceptions only.
   */
  private attendanceWindow(shift: ScheduledWindow): { opensAt: Date; closesAt: Date } {
    return {
      opensAt: new Date(shift.startsAt.getTime() - this.env.get('CLOCK_IN_EARLY_MINUTES') * 60_000),
      closesAt: new Date(shift.endsAt.getTime() + this.env.get('QR_POST_SHIFT_GRACE_MINUTES') * 60_000),
    };
  }

  /**
   * Owner decisions 2026-11-15 for a manager-ENTERED clock-in (`correct` and `record-attendance`), both measured from the
   * staff member's own scheduled start (`effectiveAssignmentTime`):
   * - earlier than the hard floor (start - CLOCK_IN_CONFIRM_FLOOR_HOURS, never later than the normal allowance) ->
   *   always 422 CLOCK_IN_TOO_EARLY_ABSOLUTE, confirmation or not;
   * - earlier than the normal allowance (start - CLOCK_IN_EARLY_MINUTES, the opening of the same window every clock-in
   *   path uses) -> returns that allowance: the caller then needs the explicit confirmation
   *   (`requireUnusualClockInConfirmation`), checked only after every other rule;
   * - otherwise null.
   * Both comparisons are written as "not inside", so an unreadable bound refuses / asks instead of passing.
   */
  private checkEnteredClockIn(window: ScheduledWindow, clockInAt: Date): Date | null {
    const earliestAllowed = this.attendanceWindow(window).opensAt;
    const floorHours = this.env.get('CLOCK_IN_CONFIRM_FLOOR_HOURS');
    const floor = new Date(Math.min(window.startsAt.getTime() - floorHours * 3_600_000, earliestAllowed.getTime()));
    if (!(clockInAt.getTime() >= floor.getTime())) throw new ClockInTooEarlyAbsoluteException(floor.toISOString(), floorHours);
    return clockInAt.getTime() >= earliestAllowed.getTime() ? null : earliestAllowed;
  }

  /**
   * An unusually early entered clock-in (`checkEnteredClockIn` returned its allowance) is saved only with an explicit
   * `confirmUnusualClockIn: true`; otherwise 409 CLOCK_IN_CONFIRMATION_REQUIRED and nothing is written. Returns the audit
   * metadata recording the confirmation (actor and time are the audit row's own; `confirmedClockInAt` lets the shift
   * report show "Unusual time confirmed" while that clock-in stands), or nothing for a usual time.
   */
  private requireUnusualClockInConfirmation(earliestAllowed: Date | null, clockInAt: Date, confirmed: boolean | undefined): Record<string, unknown> {
    if (!earliestAllowed) return {};
    if (confirmed !== true) throw new ClockInConfirmationRequiredException(earliestAllowed.toISOString(), clockInAt.toISOString());
    return { unusualClockInConfirmed: true, earliestAllowed: earliestAllowed.toISOString(), confirmedClockInAt: clockInAt.toISOString() };
  }

  private assertClockWindow(shift: ScheduledWindow, kind: 'clock' | 'check_in' = 'clock'): void {
    const now = Date.now();
    const { opensAt, closesAt } = this.attendanceWindow(shift);
    // Fail closed (QR review): written as "not inside", so an unreadable window (NaN) refuses instead of comparing false.
    if (!(now >= opensAt.getTime())) {
      throw kind === 'check_in'
        ? new CheckInTooEarlyException(shift.startsAt.toISOString(), opensAt.toISOString())
        : new ClockInTooEarlyException(shift.startsAt.toISOString(), opensAt.toISOString());
    }
    if (!(now <= closesAt.getTime())) {
      throw kind === 'check_in' ? new CheckInWindowClosedException() : new ClockWindowClosedException();
    }
  }

  private locationPolicy(strict: boolean): LocationEvidencePolicy {
    return {
      maxAccuracyM: this.env.get('GEOFENCE_MAX_ACCURACY_M'),
      maxAgeMs: this.env.get('LOCATION_EVIDENCE_MAX_AGE_SECONDS') * 1000,
      maxFutureSkewMs: this.env.get('LOCATION_EVIDENCE_MAX_FUTURE_SKEW_SECONDS') * 1000,
      strict,
    };
  }

  /**
   * The one geofence gate for Check In, Clock In and Clock Out (`evaluateLocationEvidence` in @rab/shared decides).
   * Venue coordinates/radius are server data; the device fix is only compared to them. `strict` is the booking's
   * `check_in_required` (rollout rule): bookings made before Check In keep the pre-existing geofence behaviour
   * (lat/lng only; a misconfigured venue fails soft and is NOT verified). `notBefore` is the capture time of the
   * previous step's fix for the same booking — the new fix must be strictly newer (replay guard). Returns only what may
   * be stored: verified flag, rounded distance/accuracy and the capture time — never raw coordinates.
   */
  private verifyLocation(venue: Venue, dto: AttendanceLocationDto, strict: boolean, notBefore?: Date | null) {
    const result = evaluateLocationEvidence(
      { enforceGeofence: venue.enforceGeofence, lat: venue.lat, lng: venue.lng, geofenceRadiusM: venue.geofenceRadiusM },
      { lat: dto.lat, lng: dto.lng, accuracyM: dto.accuracyM, capturedAt: dto.capturedAt ? new Date(dto.capturedAt) : null },
      new Date(),
      this.locationPolicy(strict),
      strict ? notBefore : null,
    );
    if (!result.ok) throw locationEvidenceException(result.code, venue.name);
    if (result.enforced && !result.verified) {
      this.logger.warn(`Venue ${venue.id} has enforceGeofence=true but no usable lat/lng/radius — legacy booking allowed unverified.`);
    }
    return {
      verified: result.verified,
      distanceM: result.distanceM == null ? null : Math.round(result.distanceM),
      accuracyM: result.accuracyM == null ? null : Math.ceil(result.accuracyM),
      capturedAt: result.capturedAt,
    };
  }

  private async markShiftInProgress(manager: EntityManager, shift: Shift): Promise<void> {
    if (shift.status === ShiftStatus.IN_PROGRESS) return;
    assertTransition(SHIFT_TRANSITIONS, shift.status, ShiftStatus.IN_PROGRESS);
    // Compare-and-set on the status we observed, NOT an unconditional write. When a whole roster
    // clocks in at shift start, every concurrent transaction read the pre-start status; an
    // unconditional UPDATE would make each one queue on the shift row lock and then hold it for
    // its own commit — a serial chain (measured: 9 of 10 backends waiting). With the CAS, the
    // waiters wake after the first commit, no longer match, and skip the write.
    const flipped = await manager.update(Shift, { id: shift.id, status: shift.status }, { status: ShiftStatus.IN_PROGRESS });
    if (!flipped.affected) {
      const current = await manager.findOneByOrFail(Shift, { id: shift.id });
      if (current.status !== ShiftStatus.IN_PROGRESS) {
        throw new ConflictException('This shift is no longer open for clock-in.');
      }
    }
  }

  private assertOnBehalfReason(reason: string): string {
    const trimmed = (reason ?? '').trim();
    if (countWords(trimmed) < ON_BEHALF_REASON_MIN_WORDS) throw new ReasonTooShortException(ON_BEHALF_REASON_MIN_WORDS);
    return trimmed;
  }

  private async ownStaffProfile(manager: EntityManager, ctx: AuthContext): Promise<StaffProfile> {
    const staffProfile = await manager.findOne(StaffProfile, { where: { userId: ctx.userId } });
    if (!staffProfile) throw new NotFoundException('Staff profile not found.');
    return staffProfile;
  }

  private async loadSummary(manager: EntityManager, attendanceId: string): Promise<AttendanceSummary> {
    // sql-injection-reviewed: interpolates a module-level SQL constant / constant fragment; every request value is a bound $n parameter.
    const rows = await manager.query(`${ATTENDANCE_SUMMARY_SELECT(manager)} WHERE a.id = $1`, [attendanceId]);
    return toAttendanceSummary(rows[0] as Record<string, unknown>);
  }

  private async checkInState(
    manager: EntityManager,
    assignment: ShiftAssignment,
    shift: Shift,
    venue: Venue,
    alreadyCheckedIn: boolean,
  ): Promise<CheckInState> {
    const window = this.attendanceWindow(effectiveAssignmentTime(assignment, shift));
    const clockedIn = (await manager.count(Attendance, { where: { shiftAssignmentId: assignment.id } })) > 0;
    return {
      shiftId: shift.id,
      checkInRequired: assignment.checkInRequired,
      checkedInAt: assignment.checkedInAt ? new Date(assignment.checkedInAt).toISOString() : null,
      checkInSource: assignment.checkInSource ?? null,
      locationVerified: !!assignment.checkInLocationVerified,
      distanceM: assignment.checkInDistanceM ?? null,
      accuracyM: assignment.checkInAccuracyM ?? null,
      geofenceEnforced: venue.enforceGeofence,
      window: { opensAt: window.opensAt.toISOString(), closesAt: window.closesAt.toISOString() },
      clockedIn,
      alreadyCheckedIn,
      serverNow: new Date().toISOString(),
    };
  }

  /**
   * Staff CHECK IN — "I am physically at the venue" (owner brief 2026-10-21). Arrival evidence only: it is NOT worked
   * time, creates no attendance row and never feeds payroll. Clock In for this booking then requires it (unless the
   * booking predates Check In — `check_in_required = false`).
   *
   * Layers: route PermissionGuard(ATTENDANCE_CLOCK) + staff_app → the booking is resolved from the verified session's
   * own staff profile + `shiftId` (another staff member's shift is a 404, never a 403) → workspace-bound transaction →
   * shift_assignment RLS. Validated under the booking's row lock: booking confirmed (provisional no-show →
   * ATTENDANCE_FLAGGED_MISSING), shift open, the attendance window, the optional Shift QR (source 'qr'), and — when the
   * venue enforces its geofence — fresh location evidence inside the radius (strict policy, always). Idempotent: a repeat
   * returns the original check-in unchanged (no new timestamp, no new evidence, no second audit row).
   */
  async checkIn(ctx: AuthContext, dto: CheckInDto): Promise<CheckInState> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_CLOCK);
      const staffProfile = await this.ownStaffProfile(manager, ctx);
      const assignment = await manager.findOne(ShiftAssignment, {
        where: { shiftId: dto.shiftId, staffProfileId: staffProfile.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!assignment) throw new NotFoundException('Shift not found.');
      const shift = await manager.findOneByOrFail(Shift, { id: assignment.shiftId });
      const venue = await manager.findOneByOrFail(Venue, { id: shift.venueId });
      if (assignment.checkedInAt) return this.checkInState(manager, assignment, shift, venue, true);

      if (assignment.status === ShiftAssignmentStatus.NO_SHOW) throw new AttendanceFlaggedMissingException();
      if (assignment.status !== ShiftAssignmentStatus.CONFIRMED) {
        throw new ConflictException({ statusCode: 409, code: 'SHIFT_NOT_CONFIRMED', message: 'This shift is not confirmed for you.' });
      }
      if (shift.status === ShiftStatus.CANCELLED || shift.status === ShiftStatus.COMPLETED) {
        throw new ConflictException({ statusCode: 409, code: 'SHIFT_NOT_OPEN', message: 'This shift is not open for attendance.' });
      }
      if ((await manager.count(Attendance, { where: { shiftAssignmentId: assignment.id } })) > 0) {
        throw new AlreadyClockedInException('You have already clocked in for this shift.');
      }
      this.assertClockWindow(effectiveAssignmentTime(assignment, shift), 'check_in');

      let source: 'staff' | 'qr' = 'staff';
      if (dto.qrToken) {
        await this.attendanceQr.validateQr(manager, shift.id, dto.qrToken, assignment);
        source = 'qr';
      }
      const evidence = this.verifyLocation(venue, dto, true);

      // Compare-and-set under the row lock: still confirmed, still not checked in. Server time, never client time.
      const t = businessTables(manager);
      const [, updated] = (await manager.query(
        `UPDATE ${t.shift_assignment}
            SET checked_in_at = now(), check_in_source = $2, check_in_location_verified = $3,
                check_in_distance_m = $4, check_in_accuracy_m = $5, check_in_captured_at = $6
          WHERE id = $1 AND status = 'confirmed' AND checked_in_at IS NULL`,
        [assignment.id, source, evidence.verified, evidence.distanceM, evidence.accuracyM, evidence.capturedAt],
      )) as [unknown, number];
      if (!updated) throw new ConflictException('This booking changed while checking in. Refresh and try again.');

      await this.auditService.record(manager, ctx, AuditAction.STAFF_CHECKED_IN, {
        entityType: 'shift_assignment',
        entityId: assignment.id,
        metadata: {
          shiftId: shift.id,
          source,
          locationVerified: evidence.verified,
          distanceM: evidence.distanceM,
          accuracyM: evidence.accuracyM,
          geofenceEnforced: venue.enforceGeofence,
        },
      });
      const fresh = await manager.findOneByOrFail(ShiftAssignment, { id: assignment.id });
      return this.checkInState(manager, fresh, shift, venue, false);
    });
  }

  /** Staff-facing read of one booking's Check In state (404 for a shift that is not the caller's). */
  async getCheckIn(ctx: AuthContext, shiftId: string): Promise<CheckInState> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_CLOCK);
      const staffProfile = await this.ownStaffProfile(manager, ctx);
      const assignment = await manager.findOne(ShiftAssignment, { where: { shiftId, staffProfileId: staffProfile.id } });
      if (!assignment) throw new NotFoundException('Shift not found.');
      const shift = await manager.findOneByOrFail(Shift, { id: assignment.shiftId });
      const venue = await manager.findOneByOrFail(Venue, { id: shift.venueId });
      return this.checkInState(manager, assignment, shift, venue, !!assignment.checkedInAt);
    });
  }

  /**
   * Validates, in order: caller is Staff with a profile; the shift is actually assigned+confirmed for THIS staff
   * profile (never a client-supplied staffId — see class doc comment); the shift itself isn't cancelled/already
   * completed; the attendance window; the booking's Check In (CHECK_IN_REQUIRED — before the QR, so a valid QR can
   * never stand in for it); the Shift QR; the venue geofence (strict for bookings that need Check In: fresh fix, newer
   * than the check-in fix). No other attendance may exist for the booking or the staff member (`attendance_shift_
   * assignment_id_key` and the partial unique `attendance_one_active_per_staff` are the backstops for two simultaneous
   * clock-ins, e.g. the staff member and a Venue Manager on their behalf — exactly one wins).
   */
  async clockIn(ctx: AuthContext, dto: ClockInDto): Promise<AttendanceSummary> {
    return this.attendanceWriteTx(ctx, (manager) => this.applyClockIn(manager, ctx, dto, null));
  }

  /**
   * THE clock-in code path (Decision 106: online and offline punches go through the same rules; a rule can never be on one
   * path and missing from the other). `offline` is null for the live route. For an offline punch (applyOfflinePunch only):
   * the shift's finalise lock is taken first and, once the booking is proven the caller's own (404 otherwise, never an oracle),
   * a finalised report refuses (REPORT_FINALISED); the seat must not be reviewed
   * yet (the review gate: every offline row passes a person before finalise and payroll); the venue must have offline
   * attendance enabled (OFFLINE_NOT_ENABLED; the database CHECK venue_offline_attendance_disabled keeps it off until M5); and
   * the applied time is the pay-safe one (@rab/shared applyOfflinePunchTime: never before the effective start, never after the
   * effective end, an untrusted time only at arrival) instead of the live attendance window at server now. Every other check —
   * own confirmed booking (404 otherwise), shift open, no attendance yet, Check In, the Shift QR, the geofence — is the same
   * code for both. The QR and the location fix are judged as of NOW (stricter than "as of the punch": an offline fix is
   * usually refused as stale until design PR 6 adds instant-aware evidence checks).
   */
  private async applyClockIn(manager: EntityManager, ctx: AuthContext, dto: ClockInDto, offline: OfflinePunchInput | null): Promise<AttendanceSummary> {
    await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_CLOCK);
    const staffProfile = await this.ownStaffProfile(manager, ctx);
    // Offline: the finalise lock BEFORE the shift and booking rows (the on-behalf punches' order), and only for a shift the
    // caller has a booking on (an RLS-scoped read first: never a wait on, or a timing signal about, someone else's shift).
    // The report is checked only once the booking is proven the caller's own: REPORT_FINALISED is never an oracle (404 first).
    if (offline) {
      if ((await manager.count(ShiftAssignment, { where: { shiftId: dto.shiftId, staffProfileId: staffProfile.id } })) === 0) {
        throw new NotFoundException('Shift not found.');
      }
      await this.lockFinaliseForOffline(manager, dto.shiftId);
    }

    // Same parent-first lock order as offer confirmation/cancellation. Re-read assignment after the lock.
    await manager.findOne(Shift, { where: { id: dto.shiftId }, lock: { mode: 'pessimistic_write' } });
    const assignment = await manager.findOne(ShiftAssignment, {
      where: { shiftId: dto.shiftId, staffProfileId: staffProfile.id },
      lock: { mode: 'pessimistic_write' },
    });
    // 404, not 403 — a shift assigned to a different staff member must be
    // indistinguishable from a shift that doesn't exist at all.
    if (!assignment) throw new NotFoundException('Shift not found.');
    if (assignment.status === ShiftAssignmentStatus.NO_SHOW && !(await this.hasAttendance(manager, assignment.id))) {
      throw new AttendanceFlaggedMissingException();
    }
    if (assignment.status !== ShiftAssignmentStatus.CONFIRMED) {
      throw new ConflictException('This shift is not confirmed for you.');
    }

    const shift = await manager.findOneByOrFail(Shift, { id: assignment.shiftId });
    if (shift.status === ShiftStatus.CANCELLED || shift.status === ShiftStatus.COMPLETED) {
      throw new ConflictException('This shift is not open for attendance.');
    }
    if (await this.hasAttendance(manager, assignment.id)) {
      throw new AlreadyClockedInException('You have already clocked in for this shift.');
    }
    const scheduled = effectiveAssignmentTime(assignment, shift);
    let punch: PunchTime = { kind: 'live' };
    if (offline) {
      await this.assertReportOpenForOffline(manager, shift.id);
      await this.assertOfflineSeatAndVenue(manager, assignment.id, shift.venueId);
      punch = this.offlinePunchTime(offline, scheduled, null);
      // The guard requires a claimed time on every offline clock-in. An untrusted one is applied at arrival (D4); what it
      // records as "claimed" is the phone's own unverified wall-clock reading, kept for the reviewer and never used for time.
      if (punch.kind === 'offline' && punch.claimedAt === null) {
        if (!(offline.deviceClaimedAt instanceof Date) || Number.isNaN(offline.deviceClaimedAt.getTime())) {
          throw new OfflinePunchRejectedException('TIME_UNTRUSTED');
        }
        punch = { ...punch, claimedAt: offline.deviceClaimedAt };
      }
    } else {
      this.assertClockWindow(scheduled);
    }
    if (assignment.checkInRequired && !assignment.checkedInAt) throw new CheckInRequiredException();

    // Strictly additional to the ShiftAssignment/status/check-in checks above — a
    // cryptographically valid QR never substitutes for them (Part 54).
    await this.attendanceQr.validateQr(manager, shift.id, dto.qrToken, assignment);

    const venue = await manager.findOneByOrFail(Venue, { id: shift.venueId });
    const evidence = this.verifyLocation(venue, dto, assignment.checkInRequired, assignment.checkInCapturedAt ?? null);

    const attendance = manager.create(Attendance, {
      organisationId: ctx.organisationId!,
      // Inherited from the parent Shift — keeps Attendance.workspaceId =
      // Shift.workspaceId (= ShiftAssignment.workspaceId) true by
      // construction.
      workspaceId: shift.workspaceId,
      shiftAssignmentId: assignment.id,
      shiftId: shift.id,
      staffProfileId: staffProfile.id,
      clockInAt: punch.kind === 'offline' ? punch.at : new Date(),
      status: AttendanceStatus.CLOCKED_IN,
      clockInLat: dto.lat,
      clockInLng: dto.lng,
      clockInAccuracyM: dto.accuracyM,
      locationVerified: evidence.verified,
      clockInMethod: 'staff',
      clockInCapturedAt: evidence.capturedAt,
      // A live clock-in sets none of the M4 provenance columns (as before); an offline one records how its time was decided.
      ...(punch.kind === 'offline'
        ? { offlineRecorded: true, clockInTimeSource: punch.timeSource, clockInClaimedAt: punch.claimedAt }
        : {}),
    });
    try {
      await manager.save(attendance);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('You already have an active clock-in — clock out first.');
      }
      throw error;
    }

    await this.markShiftInProgress(manager, shift);

    await this.auditService.record(manager, ctx, AuditAction.STAFF_CLOCKED_IN, {
      entityType: 'attendance',
      entityId: attendance.id,
      metadata: { shiftId: shift.id, method: 'staff', checkedIn: !!assignment.checkedInAt, ...this.offlineAuditMetadata(punch) },
    });
    await this.emitAttendanceChanged(manager, ctx, attendance.id); // C1b realtime

    return this.loadSummary(manager, attendance.id);
  }

  /**
   * Decision 106 (owner 2026-12-09, M4 DESIGN §7.3-7.4): the ONE way an offline punch reaches attendance. No route calls it yet
   * (`POST /attendance/me/sync`, design PR 6, verifies the device key, the signature and the ticket, then calls this per
   * entry), and offline stays OFF: the global kill switch OFFLINE_ATTENDANCE_ENABLED defaults to false and refuses to boot in
   * production (env.validation.ts), and every venue's offline flag is locked false by the database CHECK until M5 payroll
   * adjustments and a pen test of /me/sync exist (owner HARD RULE). Checked first, before any database work: fail closed.
   * Then the same clock-in / clock-out path as the live routes, with the explicit applied time, under the finalise lock.
   */
  async applyOfflinePunch(ctx: AuthContext, input: OfflinePunchInput): Promise<AttendanceSummary> {
    if (this.env.get('OFFLINE_ATTENDANCE_ENABLED') !== true) throw new OfflinePunchRejectedException('OFFLINE_NOT_ENABLED');
    // Owner rule M-2 (2026-12-12): never more than the sync delay after capture; refused before any database work.
    if (offlineSyncTooLate(input.time, new Date(), this.env.get('OFFLINE_SYNC_MAX_DELAY_HOURS'))) {
      throw new OfflinePunchRejectedException('SYNC_TOO_LATE');
    }
    const location = { lat: input.lat, lng: input.lng, accuracyM: input.accuracyM, capturedAt: input.capturedAt } as AttendanceLocationDto;
    return this.attendanceWriteTx(ctx, (manager) =>
      input.type === 'clock_in'
        ? this.applyClockIn(manager, ctx, { ...location, shiftId: input.shiftId, qrToken: input.qrToken } as ClockInDto, input)
        : this.applyClockOut(manager, ctx, { ...location, qrToken: input.qrToken } as ClockOutDto, input),
    );
  }

  /** Offline only: the shift's finalise lock (the key finalise, review and the on-behalf punches take), held to commit. */
  private async lockFinaliseForOffline(manager: EntityManager, shiftId: string): Promise<void> {
    await manager.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`finalise:${shiftId}`]);
  }

  /** Offline only, under the finalise lock and after ownership is proven: REPORT_FINALISED once the report is finalised. */
  private async assertReportOpenForOffline(manager: EntityManager, shiftId: string): Promise<void> {
    if ((await manager.count(ShiftReport, { where: { shiftId, status: 'finalised' } })) > 0) {
      throw new OfflinePunchRejectedException('REPORT_FINALISED');
    }
  }

  /**
   * Offline only, read in this transaction under the caller's RLS: the seat is not yet reviewed (the existing review gate,
   * Decision 106) and the venue has offline attendance enabled (D1 / D12). Both are re-checked by the database guard.
   */
  private async assertOfflineSeatAndVenue(manager: EntityManager, assignmentId: string, venueId: string): Promise<void> {
    const t = businessTables(manager);
    const [seat] = await manager.query(`SELECT attendance_reviewed_at IS NOT NULL AS reviewed FROM ${t.shift_assignment} WHERE id = $1`, [assignmentId]);
    if (!seat || seat.reviewed !== false) throw new OfflinePunchRejectedException('ATTENDANCE_ALREADY_REVIEWED');
    const [venue] = await manager.query(`SELECT offline_attendance_enabled FROM ${t.venue} WHERE id = $1`, [venueId]);
    if (venue?.offline_attendance_enabled !== true) throw new OfflinePunchRejectedException('OFFLINE_NOT_ENABLED');
  }

  /** The pay-safe applied time of an offline punch (@rab/shared, the one place the rule lives); a refusal is its design code. */
  private offlinePunchTime(input: OfflinePunchInput, scheduled: ScheduledWindow, clockInAt: Date | null): PunchTime {
    const { opensAt, closesAt } = this.attendanceWindow(scheduled);
    const receivedAt = new Date();
    // Fail closed on a caller that skipped boundOfflinePunchTime: an anchored claim is never after its own arrival (the bound
    // turns that into `untrusted` / after_arrival). The database guard refuses a future time too; this refuses it first.
    if (input.time.kind === 'anchored' && !(input.time.claimedAt.getTime() <= receivedAt.getTime())) {
      throw new OfflinePunchRejectedException('TIME_UNTRUSTED');
    }
    const decision = applyOfflinePunchTime(
      input.type,
      input.time,
      { scheduledStart: scheduled.startsAt, scheduledEnd: scheduled.endsAt, opensAt, closesAt, clockInAt },
      receivedAt,
    );
    if (decision.outcome === 'reject') throw new OfflinePunchRejectedException(decision.code);
    return { kind: 'offline', at: decision.at, timeSource: decision.timeSource, claimedAt: decision.claimedAt, clampedToSchedule: decision.clampedToSchedule };
  }

  /** Audit metadata of an offline punch (design §10): the source, how the time was decided, claimed vs applied. No coordinates. */
  private offlineAuditMetadata(punch: PunchTime): Record<string, unknown> {
    if (punch.kind !== 'offline') return {};
    return {
      source: 'offline_sync',
      timeSource: punch.timeSource,
      claimedAt: punch.claimedAt?.toISOString() ?? null,
      appliedAt: punch.at.toISOString(),
      clampedToSchedule: punch.clampedToSchedule,
    };
  }

  private async hasAttendance(manager: EntityManager, assignmentId: string): Promise<boolean> {
    return (await manager.count(Attendance, { where: { shiftAssignmentId: assignmentId } })) > 0;
  }

  /**
   * Finds the caller's own active attendance (never a client-supplied
   * attendance id), validates the same Shift QR used at clock-in and the
   * same venue geofence (strict for bookings that need Check In: a fresh fix,
   * newer than the clock-in fix), and closes it via the shared `performClockOut`.
   */
  async clockOut(ctx: AuthContext, dto: ClockOutDto): Promise<AttendanceSummary> {
    return this.attendanceWriteTx(ctx, (manager) => this.applyClockOut(manager, ctx, dto, null));
  }

  /**
   * THE staff clock-out code path (Decision 106), live (`offline` null: the caller's one open attendance, any shift) or
   * offline (applyOfflinePunch only: the open attendance of the entry's shift, under the finalise lock, on an unreviewed seat
   * at a venue with offline attendance enabled, at the pay-safe applied time: a trusted claim only, never after the effective
   * end). An attendance already flagged missing_clock_out is not reopened here (stricter than design §9; design PR 6).
   */
  private async applyClockOut(manager: EntityManager, ctx: AuthContext, dto: ClockOutDto, offline: OfflinePunchInput | null): Promise<AttendanceSummary> {
    await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_CLOCK);
    const staffProfile = await this.ownStaffProfile(manager, ctx);
    const openOnShift = { staffProfileId: staffProfile.id, status: In([AttendanceStatus.CLOCKED_IN, AttendanceStatus.ON_BREAK]) };
    if (offline) {
      // Only for the caller's own open attendance on the entry's shift (RLS-scoped, before the lock), then re-read under it.
      if ((await manager.count(Attendance, { where: { ...openOnShift, shiftId: offline.shiftId } })) === 0) {
        throw new OfflinePunchRejectedException('NOT_CLOCKED_IN');
      }
      await this.lockFinaliseForOffline(manager, offline.shiftId);
    }

    const attendance = await manager.findOne(Attendance, {
      where: {
        staffProfileId: staffProfile.id,
        status: In([AttendanceStatus.CLOCKED_IN, AttendanceStatus.ON_BREAK]),
        ...(offline ? { shiftId: offline.shiftId } : {}),
      },
    });
    if (!attendance) {
      if (offline) throw new OfflinePunchRejectedException('NOT_CLOCKED_IN');
      throw new NotFoundException('No active clock-in found.');
    }

    const shift = await manager.findOneByOrFail(Shift, { id: attendance.shiftId });
    const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: attendance.shiftAssignmentId });
    const scheduled = effectiveAssignmentTime(assignment, shift);
    let punch: PunchTime = { kind: 'live' };
    if (offline) {
      await this.assertReportOpenForOffline(manager, shift.id);
      await this.assertOfflineSeatAndVenue(manager, assignment.id, shift.venueId);
      punch = this.offlinePunchTime(offline, scheduled, attendance.clockInAt);
    } else {
      // Same window as Clock In and the on-behalf clock-out (owner decision 2026-11-14): the staff member's OWN end +
      // QR_POST_SHIFT_GRACE_MINUTES. Past it the clock-out is the manager's recovery (`correct`), never the staff member's.
      this.assertClockWindow(scheduled);
    }
    await this.attendanceQr.validateQr(manager, shift.id, dto.qrToken, assignment);

    const venue = await manager.findOneByOrFail(Venue, { id: shift.venueId });
    const evidence = this.verifyLocation(venue, dto, assignment.checkInRequired, attendance.clockInCapturedAt ?? null);

    return this.performClockOut(manager, ctx, attendance, dto, evidence.verified, 'manual', undefined, punch);
  }

  /**
   * Part 37: geofence exit is security/transaction-critical and commits
   * synchronously in THIS request — never queued through a worker. Never
   * trusts the client's bare claim "I left the venue" — re-verifies the
   * distance server-side (the same geofence math, inverted) before
   * ever touching attendance state; if the recomputed position is still
   * inside, this is a safe 409 no-op, not a clock-out. Bookings that need
   * Check In also need a fresh fix newer than the clock-in fix (replay guard).
   */
  async autoClockOutOnGeofenceExit(ctx: AuthContext, dto: GeofenceExitDto): Promise<AttendanceSummary> {
    return this.attendanceWriteTx(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_CLOCK);
      const staffProfile = await this.ownStaffProfile(manager, ctx);

      const attendance = await manager.findOne(Attendance, {
        where: { staffProfileId: staffProfile.id, status: In([AttendanceStatus.CLOCKED_IN, AttendanceStatus.ON_BREAK]) },
      });
      if (!attendance) throw new NotFoundException('No active clock-in found.');

      const shift = await manager.findOneByOrFail(Shift, { id: attendance.shiftId });
      const venue = await manager.findOneByOrFail(Venue, { id: shift.venueId });
      const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: attendance.shiftAssignmentId });

      if (!isGeofenceConfigured(venue)) {
        throw new ConflictException('This venue has no geofence configured — automatic clock-out is unavailable.');
      }
      if (dto.accuracyM != null && dto.accuracyM > this.env.get('GEOFENCE_MAX_ACCURACY_M')) {
        throw new LocationAccuracyTooLowException();
      }
      const staleness = assessCaptureTime(
        dto.capturedAt ? new Date(dto.capturedAt) : null,
        new Date(),
        this.locationPolicy(assignment.checkInRequired),
        assignment.checkInRequired ? (attendance.clockInCapturedAt ?? null) : null,
      );
      if (staleness) throw locationEvidenceException(staleness, venue.name);
      const distance = haversineDistanceMeters({ lat: dto.lat, lng: dto.lng }, { lat: venue.lat!, lng: venue.lng! });
      if (distance <= venue.geofenceRadiusM) {
        throw new ConflictException('You are still within the venue geofence.');
      }
      // QR review M3 (owner rule 2026-11-14): a staff member's own clock-out — manual, QR or this automatic one — closes
      // at their own end + QR_POST_SHIFT_GRACE_MINUTES, the same upper bound clockOutOnBehalf applies. Past it the
      // clock-out is the manager's recovery, never an uncapped, paid self clock-out.
      if (!(Date.now() <= this.attendanceWindow(effectiveAssignmentTime(assignment, shift)).closesAt.getTime())) {
        throw new ClockWindowClosedException();
      }

      // ATT-GUARD (#368 round 2): "verified" means the venue ENFORCES its geofence and the fix passed it (as verifyLocation);
      // a venue with coordinates but enforcement off never marks the row verified, and the database refuses it otherwise.
      return this.performClockOut(manager, ctx, attendance, dto, venue.enforceGeofence, 'auto_geofence');
    });
  }

  /**
   * The one clock-out code path — shared by the manual QR-scan flow, the
   * automatic geofence-exit flow and the Venue Manager on-behalf clock-out,
   * so there is exactly one place worked minutes/earned pence are computed
   * and exactly one atomic-claim UPDATE, never drifted copies. The atomic
   * `WHERE status = $N` claim (using the status this call site already
   * confirmed, moments earlier) is the real race-safety backstop for a
   * concurrent double clock-out (staff + manager: exactly one wins).
   */
  private async performClockOut(
    manager: EntityManager,
    ctx: AuthContext,
    attendance: Attendance,
    dto: AttendanceLocationDto,
    locationVerified: boolean,
    method: 'manual' | 'auto_geofence' | 'manager_on_behalf',
    onBehalf?: { by: string; reason: string },
    punch: PunchTime = { kind: 'live' },
  ): Promise<AttendanceSummary> {
    const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: attendance.shiftAssignmentId });
    const shift = await manager.findOneByOrFail(Shift, { id: attendance.shiftId });

    // Never a hard 500 on a state this call site just confirmed is valid —
    // `assertTransition` is the same guard `SHIFT_TRANSITIONS`/
    // `SHIFT_ASSIGNMENT_TRANSITIONS` already use elsewhere in this file.
    assertTransition(ATTENDANCE_TRANSITIONS, attendance.status, AttendanceStatus.CLOCKED_OUT);

    // Live: server time at the write. Offline (applyClockOut only): the pay-safe applied time decided before (Decision 106).
    const now = punch.kind === 'offline' ? punch.at : new Date();
    const { workedMinutes } = computeWorkedMinutes({
      clockInAt: attendance.clockInAt,
      clockOutAt: now,
      // A Venue-Manager-confirmed actual break (Phase K's correction
      // endpoint) overrides the shift's scheduled default once set; at
      // clock-out time itself `attendance.breakMinutes` is always still
      // null (nothing sets it before then), so this always falls back to
      // `shift.breakMinutes` here — the `??` is forward-compatible with a
      // later re-run of this same calculation during correction/finalise.
      scheduledBreakMinutes: attendance.breakMinutes ?? effectiveAssignmentBreakMinutes(assignment, shift),
    });
    const earnedPence = payForMinutes(assignment.payRateSnapshotPence, workedMinutes);

    const t = businessTables(manager);
    const [, updatedCount] = (await manager.query(
      `UPDATE ${t.attendance}
          SET clock_out_at = $1, status = $2, worked_minutes = $3, earned_pence = $4,
              clock_out_lat = $5, clock_out_lng = $6, clock_out_accuracy_m = $7,
              location_verified = location_verified OR $8, clock_out_method = $9,
              clock_out_by = $12, clock_out_reason = $13,
              -- M4 provenance (Decision 106): set only by an offline clock-out; a live one leaves all three as they are.
              clock_out_time_source = COALESCE($14, clock_out_time_source), clock_out_claimed_at = COALESCE($15, clock_out_claimed_at),
              offline_recorded = offline_recorded OR $16, updated_at = now()
        WHERE id = $10 AND status = $11`,
      [
        now,
        AttendanceStatus.CLOCKED_OUT,
        workedMinutes,
        earnedPence,
        dto.lat ?? null,
        dto.lng ?? null,
        dto.accuracyM ?? null,
        locationVerified,
        method,
        attendance.id,
        attendance.status,
        onBehalf?.by ?? null,
        onBehalf?.reason ?? null,
        punch.kind === 'offline' ? punch.timeSource : null,
        punch.kind === 'offline' ? punch.claimedAt : null,
        punch.kind === 'offline',
      ],
    )) as [unknown, number];
    if (updatedCount === 0) {
      throw new ConflictException('This attendance was already clocked out.');
    }

    assertTransition(SHIFT_ASSIGNMENT_TRANSITIONS, assignment.status, ShiftAssignmentStatus.COMPLETED);
    await manager.update(ShiftAssignment, assignment.id, { status: ShiftAssignmentStatus.COMPLETED });

    const action =
      method === 'manual'
        ? AuditAction.STAFF_CLOCKED_OUT
        : method === 'auto_geofence'
          ? AuditAction.STAFF_AUTO_CLOCKED_OUT_GEOFENCE
          : AuditAction.ATTENDANCE_CLOCKED_OUT_ON_BEHALF;
    await this.auditService.record(manager, ctx, action, {
      entityType: 'attendance',
      entityId: attendance.id,
      metadata: {
        shiftId: shift.id,
        workedMinutes,
        earnedPence,
        method,
        ...(onBehalf ? { staffProfileId: attendance.staffProfileId, reason: onBehalf.reason, serverTime: now.toISOString() } : {}),
        ...this.offlineAuditMetadata(punch),
      },
    });
    await this.emitAttendanceChanged(manager, ctx, attendance.id); // C1b realtime

    // Shift-level roll-up (the shared `completeShiftIfSettled`): the shift completes only once no seat on it is still
    // open, so a shift with requiredCount > 1 doesn't complete just because the first staff member clocked out. Last in
    // this transaction on purpose: it takes the shift row lock, which serialises it against a concurrent clock-out or
    // offer withdrawal on the same shift (each would otherwise see the other's seat still open), and holding that lock
    // for only the final statements keeps a whole roster clocking out at once from queueing behind each other's work.
    await completeShiftIfSettled(manager, ctx.organisationId!, shift.id);

    return this.loadSummary(manager, attendance.id);
  }

  /**
   * The shared opening of a Venue Manager on-behalf punch: permission re-check (layer 2; the route guard is layer 1) →
   * report scope (`canReadShift`: assigned venue for a Venue Manager, own shift for a Manager; 404 outside, as for a
   * shift in another workspace) → the seat (404 when the staff member is not booked on it) → the shift's finalise lock
   * (refused once the report is finalised).
   */
  private async openOnBehalf(manager: EntityManager, ctx: AuthContext, shiftId: string, staffProfileId: string) {
    if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_EDIT))) throw new ForbiddenException('Permission required.');
    const shift = await manager.findOne(Shift, { where: { id: shiftId } });
    if (!shift || shift.organisationId !== ctx.organisationId || !(await this.shiftReports.canReadShift(manager, ctx, shift))) {
      throw new NotFoundException('Shift not found.');
    }
    const seat = await manager.findOne(ShiftAssignment, {
      where: { shiftId, staffProfileId, status: In([ShiftAssignmentStatus.CONFIRMED, ShiftAssignmentStatus.COMPLETED, ShiftAssignmentStatus.NO_SHOW]) },
    });
    if (!seat) throw new NotFoundException('Staff member not found on this shift.');
    await this.assertNotOwnAttendance(manager, ctx, staffProfileId);
    await this.lockOpenReport(manager, shiftId);
    return { shift, seat };
  }

  /**
   * Venue Manager live CLOCK IN on behalf of a staff member (owner brief 2026-10-21, design "Clock in Lusy?").
   *
   * Presence rule (FLAGGED): the manager's phone location proves nothing about the staff member, so the presence proof
   * is the staff member's OWN Check In for this booking — required always (STAFF_NOT_CHECKED_IN otherwise, including for
   * bookings that predate Check In). At a geofence-enforcing venue that Check In must itself have been geofence-verified
   * (PRESENCE_NOT_VERIFIED otherwise; GEOFENCE_MISCONFIGURED when the venue has no usable coordinates). The Check In is by
   * construction inside this booking's attendance window, and the clock-in must be too.
   *
   * Records the manager (`clock_in_by`), the reason (≥ 10 words, `clock_in_reason`), provenance `clock_in_method =
   * 'manager_on_behalf'` and SERVER time (no time is accepted from the client). Same locks as the staff clock-in (report
   * advisory lock, then shift, then booking), so a simultaneous staff clock-in and manager clock-in produce exactly one
   * attendance row; the other gets 409 ALREADY_CLOCKED_IN. Returns the authoritative shift report.
   */
  async clockInOnBehalf(ctx: AuthContext, shiftId: string, staffProfileId: string, dto: OnBehalfPunchDto): Promise<ShiftReportDetail> {
    const reason = this.assertOnBehalfReason(dto.reason);
    return this.attendanceWriteTx(ctx, async (manager) => {
      const { seat } = await this.openOnBehalf(manager, ctx, shiftId, staffProfileId);
      const shift = await manager.findOneOrFail(Shift, { where: { id: shiftId }, lock: { mode: 'pessimistic_write' } });
      const assignment = await manager.findOneOrFail(ShiftAssignment, { where: { id: seat.id }, lock: { mode: 'pessimistic_write' } });

      if (await this.hasAttendance(manager, assignment.id)) throw new AlreadyClockedInException('This staff member has already clocked in for this shift.');
      if (assignment.status === ShiftAssignmentStatus.NO_SHOW) {
        throw new ConflictException({
          statusCode: 409,
          code: 'ATTENDANCE_FLAGGED_MISSING',
          message: "This staff member's attendance was flagged as missing. Record their attendance in the shift report instead.",
        });
      }
      if (assignment.status !== ShiftAssignmentStatus.CONFIRMED) {
        throw new ConflictException({ statusCode: 409, code: 'SHIFT_NOT_CONFIRMED', message: 'This staff member is not confirmed for this shift.' });
      }
      if (shift.status === ShiftStatus.CANCELLED || shift.status === ShiftStatus.COMPLETED) {
        throw new ConflictException({ statusCode: 409, code: 'SHIFT_NOT_OPEN', message: 'This shift is not open for attendance.' });
      }
      this.assertClockWindow(effectiveAssignmentTime(assignment, shift));

      if (!assignment.checkedInAt) {
        const t = businessTables(manager);
        const [who] = await manager.query(`SELECT u.first_name FROM ${t.staff_profile} sp JOIN core."user" u ON u.id = sp.user_id WHERE sp.id = $1`, [staffProfileId]);
        throw new StaffNotCheckedInException(who?.first_name ?? 'The staff member');
      }
      const venue = await manager.findOneByOrFail(Venue, { id: shift.venueId });
      if (venue.enforceGeofence) {
        if (!isGeofenceConfigured(venue)) throw new GeofenceMisconfiguredException();
        if (!assignment.checkInLocationVerified) throw new PresenceNotVerifiedException();
      }

      const attendance = manager.create(Attendance, {
        organisationId: ctx.organisationId!,
        workspaceId: shift.workspaceId,
        shiftAssignmentId: assignment.id,
        shiftId: shift.id,
        staffProfileId: assignment.staffProfileId,
        clockInAt: new Date(),
        status: AttendanceStatus.CLOCKED_IN,
        // The punch itself carries no device location: it was made on the manager's phone.
        locationVerified: false,
        clockInMethod: 'manager_on_behalf',
        clockInBy: ctx.userId,
        clockInReason: reason,
        // The staff member's own check-in fix stays the replay baseline for their clock-out fix.
        clockInCapturedAt: assignment.checkInCapturedAt ?? null,
      });
      try {
        await manager.save(attendance);
      } catch (error) {
        if (isUniqueViolation(error)) throw new AlreadyClockedInException('This staff member has already clocked in for this shift.');
        throw error;
      }
      await this.markShiftInProgress(manager, shift);

      await this.auditService.record(manager, ctx, AuditAction.ATTENDANCE_CLOCKED_IN_ON_BEHALF, {
        entityType: 'attendance',
        entityId: attendance.id,
        metadata: {
          shiftId,
          staffProfileId,
          assignmentId: assignment.id,
          method: 'manager_on_behalf',
          reason,
          serverTime: attendance.clockInAt.toISOString(),
          checkedInAt: new Date(assignment.checkedInAt).toISOString(),
          checkInSource: assignment.checkInSource ?? null,
          checkInLocationVerified: !!assignment.checkInLocationVerified,
          geofenceEnforced: venue.enforceGeofence,
        },
      });
      await this.emitAttendanceChanged(manager, ctx, attendance.id); // C1b realtime
      return this.shiftReports.getReportWithManager(manager, ctx, shiftId);
    });
  }

  /**
   * Venue Manager live CLOCK OUT on behalf of a staff member, only after a valid clock-in, with a ≥ 10-word reason,
   * the manager and SERVER time recorded (`clock_out_method = 'manager_on_behalf'`, `clock_out_by`, `clock_out_reason`).
   *
   * Geofence rule (FLAGGED): at a venue that enforces its geofence a manager cannot attest where the staff member is, so
   * the on-behalf clock-out is refused (PRESENCE_EVIDENCE_REQUIRED): the staff member clocks out on their own phone, or —
   * once the shift has ended — the manager records the clock-out time through the existing "Record attendance"
   * correction (which is reviewed before finalisation). Without an enforced geofence it is allowed inside the attendance
   * window. The staff member's own clock-out racing this one: the shared `performClockOut` claim lets exactly one win.
   */
  async clockOutOnBehalf(ctx: AuthContext, shiftId: string, staffProfileId: string, dto: OnBehalfPunchDto): Promise<ShiftReportDetail> {
    const reason = this.assertOnBehalfReason(dto.reason);
    return this.attendanceWriteTx(ctx, async (manager) => {
      const { shift, seat } = await this.openOnBehalf(manager, ctx, shiftId, staffProfileId);
      const attendance = await manager.findOne(Attendance, { where: { shiftAssignmentId: seat.id }, lock: { mode: 'pessimistic_write' } });
      if (!attendance) throw new NotClockedInException("This staff member hasn't clocked in.");
      if (attendance.status !== AttendanceStatus.CLOCKED_IN && attendance.status !== AttendanceStatus.ON_BREAK) {
        throw new NotClockedInException('This staff member is no longer clocked in.');
      }
      const venue = await manager.findOneByOrFail(Venue, { id: shift.venueId });
      if (venue.enforceGeofence) throw new PresenceEvidenceRequiredException();
      const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: seat.id });
      if (!(Date.now() <= this.attendanceWindow(effectiveAssignmentTime(assignment, shift)).closesAt.getTime())) {
        throw new ClockWindowClosedException();
      }
      await this.performClockOut(manager, ctx, attendance, {}, false, 'manager_on_behalf', { by: ctx.userId, reason });
      return this.shiftReports.getReportWithManager(manager, ctx, shiftId);
    });
  }

  /** Staff-facing (mobile): the caller's own active attendance, or null — plus a server clock the mobile timer always re-anchors to. */
  async getActive(ctx: AuthContext): Promise<{
    attendance: AttendanceSummary | null;
    serverNow: string;
    clockInEarlyMinutes: number;
    /** What a location fix must satisfy at a geofence-enforcing venue (Check In / Clock In / Clock Out). */
    locationEvidence: { maxAccuracyM: number; maxAgeSeconds: number; maxFutureSkewSeconds: number };
  }> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      // SF-2 layer 2: the staff app's attendance.clock, re-checked like every other /attendance/me read.
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_CLOCK);
      const serverNow = new Date().toISOString();
      const clockInEarlyMinutes = this.env.get('CLOCK_IN_EARLY_MINUTES');
      const locationEvidence = {
        maxAccuracyM: this.env.get('GEOFENCE_MAX_ACCURACY_M'),
        maxAgeSeconds: this.env.get('LOCATION_EVIDENCE_MAX_AGE_SECONDS'),
        maxFutureSkewSeconds: this.env.get('LOCATION_EVIDENCE_MAX_FUTURE_SKEW_SECONDS'),
      };
      const staffProfile = await manager.findOne(StaffProfile, { where: { userId: ctx.userId } });
      if (!staffProfile) return { attendance: null, serverNow, clockInEarlyMinutes, locationEvidence };
      // "Currently on shift" — on_break is never written by this feature's
      // own code (no staff-facing break button — see the class doc comment)
      // but is included for correctness alongside clocked_in, matching the
      // same future-proofing as the `attendance_one_active_per_staff` index.
      const attendance = await manager.findOne(Attendance, {
        where: { staffProfileId: staffProfile.id, status: In([AttendanceStatus.CLOCKED_IN, AttendanceStatus.ON_BREAK]) },
      });
      return { attendance: attendance ? await this.loadSummary(manager, attendance.id) : null, serverNow, clockInEarlyMinutes, locationEvidence };
    });
  }

  /**
   * Staff-facing (mobile): the caller's own past-clocking attendance history, newest first — anything no longer actively
   * clocked in, regardless of manager review/approval state. Two shapes (Phase C1, contract §2/§3), like
   * `OfferService.listMine`:
   *
   * - LEGACY — no `limit`/`cursor`: the pre-C1 bare array of up to `LEGACY_UNPAGED_LIMIT` (500) rows (`page` offsets by
   *   500). Installed staff app builds build History from exactly this call; it must not follow the global default.
   * - PAGED — `limit` and/or `cursor`: `{ data, nextCursor }`, `limit` <= 200 (default 50), keyset `clock_in_at DESC, id
   *   DESC`. The cursor only bounds the order; the caller's own staff profile is still the only row filter.
   */
  getHistory(ctx: AuthContext, dto?: { page?: number; limit?: undefined; cursor?: undefined }): Promise<AttendanceSummary[]>;
  getHistory(ctx: AuthContext, dto: KeysetPaginationDto): Promise<AttendanceSummary[] | AttendanceHistoryPage>;
  getHistory(ctx: AuthContext, dto: KeysetPaginationDto = {}): Promise<AttendanceSummary[] | AttendanceHistoryPage> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_CLOCK);
      const legacy = isLegacyUnpagedRequest(dto);
      const after = legacy ? null : decodeOptionalKeysetCursor(dto.cursor);
      const paging = legacy ? null : keysetSkipTake(dto);
      const staffProfile = await manager.findOne(StaffProfile, { where: { userId: ctx.userId } });
      if (!staffProfile) return legacy ? [] : { data: [], nextCursor: null };
      const params: unknown[] = [
        staffProfile.id,
        [
          AttendanceStatus.CLOCKED_OUT,
          AttendanceStatus.UNDER_REVIEW,
          AttendanceStatus.APPROVED,
          AttendanceStatus.DISPUTED,
          AttendanceStatus.MISSING_CLOCK_OUT,
        ],
      ];
      const nextParam = (value: unknown) => { params.push(value); return `$${params.length}`; };
      const conditions = ['a.staff_profile_id = $1', 'a.status = ANY($2::text[])'];
      // LEGACY: up to 500 rows, `page` offsets by 500 — exactly the pre-C1 response.
      const { skip, take } = legacy ? paginationSkipTake({ page: dto.page, limit: LEGACY_UNPAGED_LIMIT }) : paging!;
      if (after) conditions.push(keysetBeforeSql('a.clock_in_at', 'a.id', nextParam(after.t), nextParam(after.i)));
      // Same two steps as OfferService.listMine (Phase C1): the page's ids from attendance alone in keyset order, then the
      // summary of exactly those ids — so the plan always starts from this staff member's rows, never from the
      // organisation's venues/shifts (the RLS predicates hide every selectivity from the planner). Same rows, same order.
      const t = businessTables(manager);
      const keys: Array<{ id: string; keyset_ts: string }> = await manager.query(
        // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
        `SELECT a.id, ${keysetTimestampSql('a.clock_in_at')} AS keyset_ts FROM ${t.attendance} a
          WHERE ${conditions.join(' AND ')}
          ORDER BY a.clock_in_at DESC, a.id DESC LIMIT ${nextParam(legacy ? take : take + 1)} OFFSET ${nextParam(skip)}`,
        params,
      );
      const page = legacy ? { data: keys, nextCursor: null } : keysetPage(keys, take, (k) => ({ t: k.keyset_ts, i: k.id }));
      // Key by key (fenced LATERAL, one primary-key lookup each) with JIT off for this transaction, as in
      // OfferService.listMine (measured: ~12 ms of execution behind ~240 ms of JIT compilation for 500 rows).
      if (page.data.length) await manager.query(`SELECT set_config('jit', 'off', true)`);
      const rows: Array<Record<string, unknown>> = page.data.length
        ? await manager.query(
            // sql-injection-reviewed: interpolates a module-level SQL constant / constant fragment; every request value is a bound $n parameter.
            `SELECT x.* FROM unnest($1::uuid[]) AS k(id)
               CROSS JOIN LATERAL (${ATTENDANCE_SUMMARY_SELECT(manager)} WHERE a.id = k.id AND a.staff_profile_id = $2 OFFSET 0) x
              ORDER BY x.clock_in_at DESC, x.id DESC`,
            [page.data.map((k) => k.id), staffProfile.id],
          )
        : [];
      const data = rows.map(toAttendanceSummary);
      return legacy ? data : { data, nextCursor: page.nextCursor };
    });
  }

  /** Staff-facing: the caller's own attendance for one shift (any status), or null — "have I already clocked in for this one?" */
  async getForShift(ctx: AuthContext, shiftId: string): Promise<AttendanceSummary | null> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_CLOCK);
      const staffProfile = await manager.findOne(StaffProfile, { where: { userId: ctx.userId } });
      if (!staffProfile) return null;
      // sql-injection-reviewed: interpolates a module-level SQL constant / constant fragment; every request value is a bound $n parameter.
      const rows = await manager.query(`${ATTENDANCE_SUMMARY_SELECT(manager)} WHERE a.staff_profile_id = $1 AND a.shift_id = $2`, [
        staffProfile.id,
        shiftId,
      ]);
      return rows.length > 0 ? toAttendanceSummary(rows[0] as Record<string, unknown>) : null;
    });
  }

  /**
   * Manager-facing: the same scope every other manager-list endpoint
   * already uses (`SchedulingService.list`, `OfferService.list`) — a normal
   * Manager sees only attendance for Staff in their own private scope
   * (`staff_profile.created_by = ctx.userId`), a Venue Manager sees
   * attendance at their assigned venues. Manager A structurally cannot see
   * Manager B's Staff's attendance; cross-Manager visibility is available
   * only through the audited Admin Inspect mechanism.
   */
  list(ctx: AuthContext, dto: ListAttendanceDto = {}): Promise<AttendanceListPage> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_VIEW);
      const scope = await this.resourceScope.resolveTx(manager, ctx);
      if (scope.kind === 'venue' && scope.venueIds.length === 0) return { data: [], total: 0, hasMore: false };

      // Existing ownership/venue-assignment scoping is the FIRST condition,
      // never replaced — every filter below is ANDed onto it, so a caller
      // can only ever narrow within their own already-authorized scope.
      // Read-only throughout — this never writes workedMinutes/earnedPence/
      // status/approval state, matching the payroll-safety invariant that
      // filtering/sorting must never be able to alter financial data.
      const conditions: string[] = [];
      const params: unknown[] = [];
      const nextParam = (value: unknown) => { params.push(value); return `$${params.length}`; };
      // Layer 2 field policy: a hidden field is never returned, filtered on or sorted by (no probing through the
      // result set or its order). Money is hidden from callers without payroll.view.
      const fields = await this.fieldPolicy.resolveTx(manager, ctx, 'attendance');
      const earningsVisible = this.fieldPolicy.isVisible(fields, 'earnings');
      const workedVisible = this.fieldPolicy.isVisible(fields, 'workedTime');

      conditions.push(attendanceReadScopeCondition(scope, ctx, nextParam));
      if (dto.q) {
        const q = nextParam(toIlikePattern(dto.q));
        conditions.push(`(u.first_name ILIKE ${q} OR u.last_name ILIKE ${q} OR v.name ILIKE ${q})`);
      }
      if (dto.status) conditions.push(`a.status = ${nextParam(dto.status)}`);
      if (dto.staffProfileId) conditions.push(`a.staff_profile_id = ${nextParam(dto.staffProfileId)}`);
      if (dto.venueId) conditions.push(`s.venue_id = ${nextParam(dto.venueId)}`);
      if (dto.clockInFrom) conditions.push(`a.clock_in_at >= ${nextParam(new Date(dto.clockInFrom))}`);
      if (dto.clockInTo) {
        const exclusive = new Date(dto.clockInTo);
        exclusive.setUTCDate(exclusive.getUTCDate() + 1);
        conditions.push(`a.clock_in_at < ${nextParam(exclusive)}`);
      }
      if (workedVisible && dto.workedMinutesMin !== undefined) conditions.push(`a.worked_minutes >= ${nextParam(dto.workedMinutesMin)}`);
      if (workedVisible && dto.workedMinutesMax !== undefined) conditions.push(`a.worked_minutes <= ${nextParam(dto.workedMinutesMax)}`);
      if (earningsVisible && dto.earnedPenceMin !== undefined) conditions.push(`a.earned_pence >= ${nextParam(dto.earnedPenceMin)}`);
      if (earningsVisible && dto.earnedPenceMax !== undefined) conditions.push(`a.earned_pence <= ${nextParam(dto.earnedPenceMax)}`);
      // The inner join to the effective job role, as a per-row check (attendance-list-sql.ts says why): same rows, sane estimate.
      conditions.push(attendanceListRoleVisibleSql(manager));

      // sql-injection-reviewed: dynamic WHERE assembled only from literal fragments and $n / :named placeholders (values pushed to params); identifiers come from allow-lists. Reviewed 2026-11-04.
      const where = `WHERE ${conditions.join(' AND ')}`;
      const sortKey = (dto.sort === 'earnedPence' && !earningsVisible) || (dto.sort === 'workedMinutes' && !workedVisible) ? 'clockInAt' : dto.sort;
      const sortColumn = ATTENDANCE_SORT_COLUMNS[sortKey ?? 'clockInAt'] ?? ATTENDANCE_SORT_COLUMNS.clockInAt;
      const direction = (dto.direction ?? 'desc').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

      // JIT off for this transaction only, as in listMyHistory / OfferService.listMine / SearchService (decision 49 a):
      // the RLS sub-plans inflate every estimate here past jit_above_cost, and compiling (~0.14-0.24 s per statement,
      // measured, plus LLVM memory in every backend) can never pay off for a page of 50. Planner setting only: no RLS,
      // role, scope or search_path change.
      await manager.query(`SELECT set_config('jit', 'off', true)`);

      // Owner decision 60 (21 Nov): the exact total is counted for page 1 only. Counting every matching row was 9% of
      // database time at the load-test spike, and a later page only needs to know whether another page follows, which
      // the one extra row fetched below answers. Page 2+ answers `total: null` ("50 of many" in a client).
      const firstPage = (dto.page ?? 1) === 1;
      let total: number | null = null;
      if (firstPage) {
        // sql-injection-reviewed: code-constant SQL from attendance-list-sql.ts; the WHERE holds literal fragments and $n placeholders only.
        const [{ count }] = await manager.query(attendanceListCountSql(manager, where), params);
        total = count;
      }

      // Two steps, as listMyHistory: the page's ids (same FROM and WHERE as the count, in the requested order), then the
      // summary row of exactly those ids, in that order. Same rows, same order as the former single statement.
      const { skip, take } = paginationSkipTake(dto);
      const takeIdx = nextParam(take + 1);
      const skipIdx = nextParam(skip);
      const keys: Array<{ id: string }> = await manager.query(
        // sql-injection-reviewed: code-constant SQL from attendance-list-sql.ts; ORDER BY uses allow-listed columns and a fixed direction; every request value is a bound $n parameter.
        attendanceListKeysSql(manager, where, `${sortColumn} ${direction}, a.id ${direction}`, takeIdx, skipIdx),
        params,
      );
      const hasMore = keys.length > take;
      const pageIds = (hasMore ? keys.slice(0, take) : keys).map((k) => k.id);
      if (pageIds.length === 0) return { data: [], total, hasMore };
      const hydrateParams: unknown[] = [pageIds];
      const nextHydrateParam = (value: unknown) => { hydrateParams.push(value); return `$${hydrateParams.length}`; };
      const rows: Array<Record<string, unknown>> = await manager.query(
        // sql-injection-reviewed: code-constant SQL from attendance-list-sql.ts; the scope condition is a literal fragment with $n placeholders.
        attendanceListHydrateSql(ATTENDANCE_SUMMARY_SELECT(manager), attendanceReadScopeCondition(scope, ctx, nextHydrateParam)),
        hydrateParams,
      );
      return { data: rows.map((r) => this.fieldPolicy.omit(fields, toAttendanceSummary(r))), total, hasMore };
    });
  }

  /**
   * AI Phase 1 (read-only, aggregate; docs/ai/PHASE1_PLAN.md). Operational attendance COUNTS for the caller's scope
   * (`attendanceReadScopeCondition`, the same rule as `list()`), never a per-person breakdown, a name, a location, a
   * time, worked minutes or earnings — the owner rule is "aggregated operational counts, no employee-performance
   * profile, no employment judgement".
   *  - `byStatus`: attendance records whose clock-in falls in [from, to), per REAL `AttendanceStatus`.
   *  - `lateClockIns`: of those, clock-ins recorded more than `LATE_CLOCK_IN_GRACE_MINUTES` after the assignment's
   *    effective start (`assignmentTimeSql`). ASSUMPTION FLAGGED FOR THE OWNER (attendance): "late" reuses the SAME grace
   *    the Worker uses to raise the live late-clock-in alert (`isLateClockIn`); no stored "late" fact exists.
   *  - `noShows`: assignments starting in [from, to) marked no_show — `confirmed` (a manager reviewed it) vs
   *    `provisional` (the monitor's unreviewed mark, owner rule 2026-10-21: not a confirmed no-show).
   * `attendance.view` re-checked here (layer 2), as on `GET /attendance`.
   */
  async assistantAttendanceSummary(ctx: AuthContext, range: { from: Date; to: Date }): Promise<AssistantAttendanceSummary> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      // AI Phase 3 (rule 7.3): read only, 5 s per statement.
      await beginAssistantRead(manager);
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_VIEW))) throw new ForbiddenException('Permission required.');
      const summary: AssistantAttendanceSummary = {
        records: 0,
        byStatus: Object.fromEntries(Object.values(AttendanceStatus).map((st) => [st, 0])) as Record<AttendanceStatusType, number>,
        lateClockIns: 0,
        lateGraceMinutes: this.env.get('LATE_CLOCK_IN_GRACE_MINUTES'),
        noShows: { confirmed: 0, provisional: 0 },
        assignmentsStarting: 0,
        attendedAssignments: 0,
      };
      const scope = await this.resourceScope.resolveTx(manager, ctx);
      if (scope.kind === 'venue' && scope.venueIds.length === 0) return summary;
      const params: unknown[] = [];
      const nextParam = (value: unknown) => { params.push(value); return `$${params.length}`; };
      const scopeSql = attendanceReadScopeCondition(scope, ctx, nextParam);
      const from = nextParam(range.from);
      const to = nextParam(range.to);
      const grace = nextParam(summary.lateGraceMinutes);
      const start = assignmentTimeSql('sa', 's').start;
      const t = businessTables(manager);
      const statusRows: Array<{ status: string; n: number; late: number }> = await manager.query(
        // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
        `SELECT a.status, count(*)::int AS n,
                count(*) FILTER (WHERE a.clock_in_at > ${start} + make_interval(mins => ${grace}::int))::int AS late
           FROM ${t.attendance} a
           JOIN ${t.shift_assignment} sa ON sa.id = a.shift_assignment_id
           JOIN ${t.shift} s ON s.id = a.shift_id
           JOIN ${t.staff_profile} sp ON sp.id = a.staff_profile_id
          WHERE ${scopeSql} AND a.clock_in_at >= ${from} AND a.clock_in_at < ${to}
          GROUP BY a.status`,
        params,
      );
      for (const r of statusRows) {
        summary.records += Number(r.n);
        summary.lateClockIns += Number(r.late);
        if (r.status in summary.byStatus) summary.byStatus[r.status as AttendanceStatusType] = Number(r.n);
      }
      const [noShow] = await manager.query(
        // sql-injection-reviewed: dynamic WHERE assembled only from literal fragments and $n / :named placeholders (values pushed to params); identifiers come from allow-lists. Reviewed 2026-11-04.
        `SELECT count(*) FILTER (WHERE sa.attendance_reviewed_at IS NOT NULL)::int AS confirmed,
                count(*) FILTER (WHERE sa.attendance_reviewed_at IS NULL)::int AS provisional
           FROM ${t.shift_assignment} sa
           JOIN ${t.shift} s ON s.id = sa.shift_id
           JOIN ${t.staff_profile} sp ON sp.id = sa.staff_profile_id
          WHERE ${scopeSql} AND sa.status = 'no_show' AND ${start} >= ${from} AND ${start} < ${to}`,
        params.slice(0, 3),
      );
      summary.noShows = { confirmed: Number(noShow?.confirmed ?? 0), provisional: Number(noShow?.provisional ?? 0) };
      // AI Phase 3: booked assignments starting in the range and how many of them have a clock-in (counts only).
      const [booked] = await manager.query(
        // sql-injection-reviewed: dynamic WHERE assembled only from literal fragments and $n / :named placeholders (values pushed to params); identifiers come from allow-lists. Reviewed 2026-11-04.
        `SELECT count(*)::int AS starting,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM ${t.attendance} a WHERE a.shift_assignment_id = sa.id AND a.clock_in_at IS NOT NULL))::int AS attended
           FROM ${t.shift_assignment} sa
           JOIN ${t.shift} s ON s.id = sa.shift_id
           JOIN ${t.staff_profile} sp ON sp.id = sa.staff_profile_id
          WHERE ${scopeSql} AND sa.status IN ('confirmed', 'completed', 'no_show') AND ${start} >= ${from} AND ${start} < ${to}`,
        params.slice(0, 3),
      );
      summary.assignmentsStarting = Number(booked?.starting ?? 0);
      summary.attendedAssignments = Number(booked?.attended ?? 0);
      return summary;
    });
  }

  /**
   * Same scope every manager-facing endpoint on this service already
   * enforces (`list`'s own WHERE-clause logic, applied here to one record
   * instead of a filtered set): a Venue Manager may act on an attendance
   * row only at one of their own assigned venues; a normal Manager only on
   * Staff they created. 404, not 403, when out of scope — a record outside
   * the caller's scope must be indistinguishable from one that doesn't
   * exist (CLAUDE.md §"404, not 403").
   */
  private async assertCanManageAttendance(manager: EntityManager, ctx: AuthContext, attendance: Attendance): Promise<void> {
    const scope = await this.resourceScope.resolveTx(manager, ctx);
    if (scope.kind === 'venue') {
      const shift = await manager.findOneByOrFail(Shift, { id: attendance.shiftId });
      if (!scope.venueIds.includes(shift.venueId)) throw new NotFoundException('Attendance not found.');
      return;
    }
    const staffProfile = await manager.findOneByOrFail(StaffProfile, { id: attendance.staffProfileId });
    if (staffProfile.createdBy !== ctx.userId) throw new NotFoundException('Attendance not found.');
  }

  /**
   * Serialises every manager attendance write for one shift against finalisation (the same advisory lock `finalise`,
   * `reviewAttendance` and the no-show actions take), then refuses once the report is finalised: its final timesheet
   * has been delivered and payroll records exist, so a later change would silently disagree with both. There is no
   * reopen-report flow in v1 — post-finalisation changes go through the payroll correction path, not here.
   */
  private async lockOpenReport(manager: EntityManager, shiftId: string): Promise<void> {
    await manager.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`finalise:${shiftId}`]);
    const finalisedReport = await manager.count(ShiftReport, { where: { shiftId, status: 'finalised' } });
    if (finalisedReport > 0) {
      throw new ConflictException('This shift report has been finalised and can no longer be corrected.');
    }
  }

  private async dbNow(manager: EntityManager): Promise<Date> {
    const [{ now }] = await manager.query('SELECT now() AS now');
    return new Date(now);
  }

  /**
   * Which status a manager time change leaves the row in, validated against ATTENDANCE_TRANSITIONS. A recorded
   * (clocked-out/approved) row is reopened for review; one already in review stays there; an open or flagged
   * missing-clock-out row is recovered only once the monitor threshold has passed AND a clock-out is being recorded —
   * never for a shift still running.
   */
  private resolveCorrectionStatus(
    attendance: Attendance,
    assignment: ShiftAssignment,
    shift: Shift,
    now: Date,
    nextClockOutAt: Date | null,
  ): { status: AttendanceStatusType; recovered: boolean } {
    if (attendance.status === AttendanceStatus.CLOCKED_OUT || attendance.status === AttendanceStatus.APPROVED) {
      assertTransition(ATTENDANCE_TRANSITIONS, attendance.status, AttendanceStatus.UNDER_REVIEW);
      return { status: AttendanceStatus.UNDER_REVIEW, recovered: false };
    }
    if (attendance.status === AttendanceStatus.UNDER_REVIEW || attendance.status === AttendanceStatus.DISPUTED) {
      return { status: attendance.status, recovered: false };
    }
    if (
      attendance.status === AttendanceStatus.MISSING_CLOCK_OUT ||
      attendance.status === AttendanceStatus.CLOCKED_IN ||
      attendance.status === AttendanceStatus.ON_BREAK
    ) {
      // Forgotten clock-out recovery (owner brief 2026-10-18): only for a record the monitor has flagged
      // MISSING_CLOCK_OUT, or an open record already past that same threshold (the staff member's own clock-out window,
      // missing-clock-out-policy.ts) — never for a shift still running, never while the staff member can still clock out.
      const grace = this.env.get('QR_POST_SHIFT_GRACE_MINUTES');
      if (attendance.status !== AttendanceStatus.MISSING_CLOCK_OUT && !isPastClockOutGrace(effectiveAssignmentTime(assignment, shift).endsAt, grace, now)) {
        throw new ConflictException(
          `This staff member is still on shift or can still clock out. A missing clock-out can be recovered once their clock-out window has closed (${grace} minutes after their scheduled end).`,
        );
      }
      if (!nextClockOutAt) {
        throw new ConflictException('Add the missing clock-out time first.');
      }
      assertTransition(ATTENDANCE_TRANSITIONS, attendance.status, AttendanceStatus.CLOCKED_OUT);
      assertTransition(ATTENDANCE_TRANSITIONS, AttendanceStatus.CLOCKED_OUT, AttendanceStatus.UNDER_REVIEW);
      return { status: AttendanceStatus.UNDER_REVIEW, recovered: true };
    }
    throw new ConflictException('This attendance cannot be corrected in its current state.');
  }

  /**
   * The one write path for manager-changed times on an EXISTING attendance row (single-field `correct` and the
   * multi-field `recordAttendance`): recompute worked minutes (`@rab/shared` duration.ts) and pay (the assignment's
   * confirmation-time rate snapshot, never re-resolved), clear any earlier attendance review (changed times must be
   * reviewed again), insert one `attendance_correction` row per changed field (before/after, reason, manager) and
   * audit it.
   */
  private async persistManagerTimes(
    manager: EntityManager,
    ctx: AuthContext,
    attendance: Attendance,
    assignment: ShiftAssignment,
    shift: Shift,
    next: { clockInAt: Date; clockOutAt: Date | null; breakMinutes: number | null },
    opts: {
      status: AttendanceStatusType;
      recovered: boolean;
      corrections: Array<{ field: string; oldValue: string; newValue: string }>;
      reason: string;
      audit: Record<string, unknown>;
    },
  ): Promise<void> {
    const recompute = next.clockOutAt
      ? computeWorkedMinutes({
          clockInAt: next.clockInAt,
          clockOutAt: next.clockOutAt,
          scheduledBreakMinutes: next.breakMinutes ?? effectiveAssignmentBreakMinutes(assignment, shift),
        })
      : null;
    const workedMinutes = recompute?.workedMinutes ?? attendance.workedMinutes ?? null;
    const earnedPence = recompute ? payForMinutes(assignment.payRateSnapshotPence, recompute.workedMinutes) : (attendance.earnedPence ?? null);

    await manager.update(Attendance, attendance.id, {
      clockInAt: next.clockInAt,
      clockOutAt: next.clockOutAt ?? undefined,
      breakMinutes: next.breakMinutes ?? undefined,
      status: opts.status,
      workedMinutes: workedMinutes ?? undefined,
      earnedPence: earnedPence ?? undefined,
      ...(opts.recovered ? { clockOutMethod: 'manager_correction' } : {}),
    });
    // Any change to the recorded times invalidates an earlier attendance review: it must be reviewed again.
    const t = businessTables(manager);
    await manager.query(
      `UPDATE ${t.shift_assignment} SET attendance_reviewed_at = NULL, attendance_reviewed_by = NULL WHERE id = $1 AND attendance_reviewed_at IS NOT NULL`,
      [attendance.shiftAssignmentId],
    );
    for (const change of opts.corrections) {
      await manager.save(AttendanceCorrection, {
        organisationId: ctx.organisationId!,
        workspaceId: attendance.workspaceId,
        attendanceId: attendance.id,
        field: change.field,
        oldValue: change.oldValue,
        newValue: change.newValue,
        reason: opts.reason,
        correctedBy: ctx.userId,
      });
    }
    await this.auditService.record(manager, ctx, AuditAction.ATTENDANCE_CORRECTED, {
      entityType: 'attendance',
      entityId: attendance.id,
      metadata: opts.audit,
    });
    await this.emitAttendanceChanged(manager, ctx, attendance.id); // C1b realtime
  }

  /**
   * Manager correction (Parts 42-44) — one field at a time. Always: permission re-checked, scope-checked,
   * reason-required (`CorrectAttendanceDto`'s `@MinLength(10)`), inserted as a first-class `AttendanceCorrection` row
   * (never a silent overwrite), audited, and followed by a fresh `computeWorkedMinutes`/`payForMinutes` recompute so
   * the row's derived numbers never go stale relative to a corrected timestamp/break.
   */
  async correct(ctx: AuthContext, attendanceId: string, dto: CorrectAttendanceDto): Promise<AttendanceSummary> {
    return this.attendanceWriteTx(ctx, async (manager) => {
      // Layer 2: re-checked here, not only by the route guard (other services and jobs call services directly).
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_EDIT))) throw new ForbiddenException('Permission required.');
      const attendance = await manager.findOne(Attendance, { where: { id: attendanceId } });
      if (!attendance) throw new NotFoundException('Attendance not found.');
      await this.assertCanManageAttendance(manager, ctx, attendance);
      await this.assertNotOwnAttendance(manager, ctx, attendance.staffProfileId);

      const shift = await manager.findOneByOrFail(Shift, { id: attendance.shiftId });
      const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: attendance.shiftAssignmentId });

      await this.lockOpenReport(manager, attendance.shiftId);
      // Re-read under a row lock, AFTER the shift lock (same order as finalise): a staff clock-out committing at the
      // same moment is serialised against this correction, and the decision below uses the committed state.
      Object.assign(attendance, await manager.findOneOrFail(Attendance, { where: { id: attendanceId }, lock: { mode: 'pessimistic_write' } }));
      const now = await this.dbNow(manager);

      let oldValue: string;
      let clockInAt = attendance.clockInAt;
      let clockOutAt = attendance.clockOutAt ?? null;
      let breakMinutes = attendance.breakMinutes ?? null;

      if (dto.field === 'clockInAt') {
        oldValue = attendance.clockInAt.toISOString();
        const parsed = new Date(dto.newValue);
        if (Number.isNaN(parsed.getTime())) throw new BadRequestException('newValue must be a valid ISO-8601 timestamp for clockInAt.');
        if (parsed.getTime() > now.getTime()) throw new BadRequestException('A clock-in time cannot be in the future.');
        clockInAt = parsed;
      } else if (dto.field === 'clockOutAt') {
        oldValue = attendance.clockOutAt?.toISOString() ?? '';
        const parsed = new Date(dto.newValue);
        if (Number.isNaN(parsed.getTime())) throw new BadRequestException('newValue must be a valid ISO-8601 timestamp for clockOutAt.');
        // QR review L4 (owner decision 2026-11-15): a corrected or recovered clock-out lies inside the same window every
        // other clock-out path uses — not in the future (database clock), not before the clock-in, not after the staff
        // member's own end + QR_POST_SHIFT_GRACE_MINUTES (attendanceWindow(effectiveAssignmentTime(...))). Written as
        // "not inside", so an unreadable window refuses.
        if (!(parsed.getTime() <= now.getTime())) throw new InvalidClockOutTimeException('in_future', 'A clock-out time cannot be in the future.');
        if (!(parsed.getTime() >= attendance.clockInAt.getTime())) {
          throw new InvalidClockOutTimeException('before_clock_in', 'The clock-out time cannot be before the clock-in time.');
        }
        const closesAt = this.attendanceWindow(effectiveAssignmentTime(assignment, shift)).closesAt;
        if (!(parsed.getTime() <= closesAt.getTime())) {
          throw new InvalidClockOutTimeException(
            'after_clock_out_window',
            `The clock-out time cannot be more than ${this.env.get('QR_POST_SHIFT_GRACE_MINUTES')} minutes after the staff member's scheduled end.`,
          );
        }
        clockOutAt = parsed;
      } else {
        oldValue = attendance.breakMinutes != null ? String(attendance.breakMinutes) : '';
        const parsed = Number(dto.newValue);
        if (!Number.isInteger(parsed) || parsed < 0) throw new BadRequestException('newValue must be a non-negative integer for breakMinutes.');
        breakMinutes = parsed;
      }

      if (clockOutAt && clockOutAt.getTime() < clockInAt.getTime()) {
        throw new BadRequestException('clockOutAt cannot be before clockInAt.');
      }

      // Idempotent: re-submitting the value that is already recorded changes nothing — no second correction row, no
      // second audit entry, no status change (a retried or double-tapped save).
      const unchanged =
        (dto.field === 'clockInAt' && clockInAt.getTime() === attendance.clockInAt.getTime()) ||
        (dto.field === 'clockOutAt' && !!attendance.clockOutAt && clockOutAt!.getTime() === attendance.clockOutAt.getTime()) ||
        (dto.field === 'breakMinutes' && attendance.breakMinutes != null && breakMinutes === attendance.breakMinutes);
      if (unchanged) return this.fieldPolicy.omit(await this.fieldPolicy.resolveTx(manager, ctx, 'attendance'), await this.loadSummary(manager, attendance.id));

      // The hard floor is absolute (owner: "never earlier than 12 h before the staff member's start, even after
      // Confirm"): 422 when the clock-in this correction leaves in place is below it — the NEW clock-in, or, for a
      // clockOutAt / breakMinutes correction, the STORED one that a later schedule move put beyond the floor (the same
      // rule record-attendance applies). An identical resubmission returned above, so re-sending an already-stored value
      // stays the idempotent no-op. Only a new clock-in can need the confirmation (its allowance, or null), checked below
      // after the state rules; the stored one is not re-confirmed here.
      const judgedEarliest = this.checkEnteredClockIn(effectiveAssignmentTime(assignment, shift), clockInAt);
      const unusualEarliest = dto.field === 'clockInAt' ? judgedEarliest : null;

      const { status, recovered } = this.resolveCorrectionStatus(attendance, assignment, shift, now, clockOutAt);

      // Owner brief 2026-11-15: an unusually early clock-in (below the allowance, above the floor) needs the explicit
      // confirmation. Checked after every validation and state rule above, so the warning is never shown for a
      // correction that would be refused anyway. The shift's scheduled start is only read, never changed.
      const unusualAudit = this.requireUnusualClockInConfirmation(unusualEarliest, clockInAt, dto.confirmUnusualClockIn);

      await this.persistManagerTimes(manager, ctx, attendance, assignment, shift, { clockInAt, clockOutAt, breakMinutes }, {
        status,
        recovered,
        corrections: [{ field: dto.field, oldValue, newValue: dto.newValue }],
        reason: dto.reason,
        audit: {
          field: dto.field,
          oldValue,
          newValue: dto.newValue,
          reason: dto.reason,
          recoveredMissingClockOut: recovered,
          // The same single audit row records that the manager confirmed an unusually early clock-in (actor + time are
          // the audit row's own); no second audit entry and no second correction row.
          ...unusualAudit,
        },
      });
      return this.fieldPolicy.omit(await this.fieldPolicy.resolveTx(manager, ctx, 'attendance'), await this.loadSummary(manager, attendance.id));
    });
  }

  /**
   * Validation shared by every manager-ENTERED time (`recordAttendance`). Times are absolute instants, so overnight
   * shifts and the Europe/London DST change are plain millisecond arithmetic. Bounds (FLAGGED ASSUMPTION, owner to
   * confirm): clock-out no later than QR_POST_SHIFT_GRACE_MINUTES after the seat's scheduled end, never in the future,
   * clock-out strictly after clock-in, and the (recorded or scheduled) unpaid break shorter than the span. An entered
   * clock-in earlier than CLOCK_IN_EARLY_MINUTES before the seat's start is not refused here (owner decision 2026-11-15):
   * below CLOCK_IN_CONFIRM_FLOOR_HOURS it is (422), and between the two this returns the allowance so the caller can
   * require the explicit confirmation after its state rules.
   */
  private assertManagerEnteredTimes(
    window: ScheduledWindow,
    now: Date,
    clockInAt: Date,
    clockOutAt: Date | null,
    effectiveBreakMinutes: number,
    clockInEntered: boolean,
  ): Date | null {
    const invalid = (message: string) => new BadRequestException({ statusCode: 400, code: 'INVALID_ATTENDANCE_TIMES', message });
    const grace = this.env.get('QR_POST_SHIFT_GRACE_MINUTES');
    const latest = window.endsAt.getTime() + grace * 60_000;
    if (clockInAt.getTime() > now.getTime()) throw invalid('The clock-in time cannot be in the future.');
    if (clockOutAt && clockOutAt.getTime() > now.getTime()) throw invalid('The clock-out time cannot be in the future.');
    // Owner decision 2026-11-15: an early clock-in is no longer refused outright. Below the hard floor it is (422);
    // between the floor and the allowance it needs the explicit confirmation, which the caller checks after its state
    // rules. `clockInEntered`: the caller judges this clock-in (a new one, or a stored one that is now unusual and was
    // never confirmed — `recordOnExisting`); an already-confirmed or usual stored one is kept as it is.
    const unusualEarliest = clockInEntered ? this.checkEnteredClockIn(window, clockInAt) : null;
    if (clockInAt.getTime() > latest) throw invalid(`The clock-in time cannot be more than ${grace} minutes after the scheduled end.`);
    if (!clockOutAt) return unusualEarliest;
    if (clockOutAt.getTime() > latest) throw invalid(`The clock-out time cannot be more than ${grace} minutes after the scheduled end.`);
    if (clockOutAt.getTime() <= clockInAt.getTime()) throw invalid('The clock-out time must be after the clock-in time.');
    const spanMinutes = Math.round((clockOutAt.getTime() - clockInAt.getTime()) / 60_000);
    if (effectiveBreakMinutes >= spanMinutes) throw invalid('The break must be shorter than the time between clock-in and clock-out.');
    return unusualEarliest;
  }

  /** Opaque optimistic-concurrency token for one attendance row (microsecond `updated_at`); the report exposes it as `attendanceVersion`. */
  private async attendanceVersion(manager: EntityManager, attendanceId: string): Promise<string> {
    const t = businessTables(manager);
    // sql-injection-reviewed: interpolates a module-level SQL constant / constant fragment; every request value is a bound $n parameter.
    const [row] = await manager.query(`SELECT ${ATTENDANCE_VERSION_SQL('a')} AS v FROM ${t.attendance} a WHERE a.id = $1`, [attendanceId]);
    return row.v as string;
  }

  /**
   * Venue Manager "Record attendance" for ONE seat of a shift report (owner rule 2026-10-21: missing attendance is not
   * a confirmed no-show). Five layers: route PermissionGuard(ATTENDANCE_EDIT) + venue_manager_app → this permission
   * re-check + report scope (`canReadShift`: assigned venue / own shift; 404 outside) → workspace-bound transaction
   * (organisation/workspace from the session, never the body) → attendance / shift_assignment RLS.
   *
   * - No attendance row (staff never clocked in): creates one marked as manager-entered — `clock_out_method =
   *   'manager_correction'` plus `attendance_correction` rows whose old value is empty (`manuallyEntered` on the
   *   report) — never pretending the app recorded it (no coordinates, `location_verified = false`). Both times are
   *   required. The seat's assignment moves to `completed` through SHIFT_ASSIGNMENT_TRANSITIONS: from `confirmed`, or
   *   from a PROVISIONAL (unreviewed) `no_show`, which this supersedes. A confirmed no-show is refused (reopen first).
   * - Existing row (partial / incorrect): only fields that actually change are written, through the same path as
   *   `correct` (one correction row per field, recompute, review cleared, audit). Valid evidence the manager did not
   *   change is never overwritten.
   *
   * Idempotent (an identical resubmission changes nothing); `expectedVersion` refuses a lost update with 409 when a
   * different manager action landed first. Refused (409) once the report is finalised (payroll records exist from
   * then on). Never marks the attendance review complete: the manager still reviews the seat explicitly.
   */
  async recordAttendance(ctx: AuthContext, shiftId: string, staffProfileId: string, dto: RecordAttendanceDto): Promise<ShiftReportDetail> {
    const note = dto.reasonNote?.trim() ?? '';
    if (dto.reasonCode === 'other' && note.length < 10) {
      throw new BadRequestException('Explain the reason in at least 10 characters.');
    }
    const label = ATTENDANCE_RECORD_REASONS[dto.reasonCode];
    const reason = dto.reasonCode === 'other' ? `Other: ${note}` : note ? `${label}: ${note}` : label;
    const reqIn = dto.clockInAt === undefined ? undefined : new Date(dto.clockInAt);
    const reqOut = dto.clockOutAt === undefined ? undefined : new Date(dto.clockOutAt);

    return this.attendanceWriteTx(ctx, async (manager) => {
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.ATTENDANCE_EDIT))) throw new ForbiddenException('Permission required.');
      const shift = await manager.findOne(Shift, { where: { id: shiftId } });
      if (!shift || shift.organisationId !== ctx.organisationId || !(await this.shiftReports.canReadShift(manager, ctx, shift))) {
        throw new NotFoundException('Shift not found.');
      }
      const seat = await manager.findOne(ShiftAssignment, {
        where: { shiftId, staffProfileId, status: In([ShiftAssignmentStatus.CONFIRMED, ShiftAssignmentStatus.COMPLETED, ShiftAssignmentStatus.NO_SHOW]) },
      });
      if (!seat) throw new NotFoundException('Staff member not found on this shift.');
      await this.assertNotOwnAttendance(manager, ctx, staffProfileId);

      await this.lockOpenReport(manager, shiftId);
      if (shift.status === ShiftStatus.CANCELLED) throw new ConflictException('This shift was cancelled, so attendance cannot be recorded.');
      const now = await this.dbNow(manager);
      const window = effectiveAssignmentTime(seat, shift);
      const scheduledBreak = effectiveAssignmentBreakMinutes(seat, shift);

      const existing = await manager.findOne(Attendance, { where: { shiftAssignmentId: seat.id } });
      if (existing) {
        await this.recordOnExisting(manager, ctx, existing.id, seat, shift, { reqIn, reqOut, breakMinutes: dto.breakMinutes, scheduledBreak, now, window, reason, dto });
        return this.shiftReports.getReportWithManager(manager, ctx, shiftId);
      }

      // No attendance yet. Parent-first lock order, the same as clock-in (shift, then assignment), so a staff clock-in
      // racing this request is serialised against it; the worker's provisional no-show takes the assignment lock too.
      await manager.findOne(Shift, { where: { id: shiftId }, lock: { mode: 'pessimistic_write' } });
      const assignment = await manager.findOneOrFail(ShiftAssignment, { where: { id: seat.id }, lock: { mode: 'pessimistic_write' } });
      const raced = await manager.findOne(Attendance, { where: { shiftAssignmentId: assignment.id } });
      if (raced) {
        const same =
          !!reqIn && !!reqOut && raced.clockInAt.getTime() === reqIn.getTime() && raced.clockOutAt?.getTime() === reqOut.getTime() &&
          (dto.breakMinutes === undefined || dto.breakMinutes === (raced.breakMinutes ?? scheduledBreak));
        if (same) return this.shiftReports.getReportWithManager(manager, ctx, shiftId);
        throw new ConflictException('Attendance was just recorded for this staff member. Refresh to see it.');
      }
      const t = businessTables(manager);
      if (assignment.status === ShiftAssignmentStatus.NO_SHOW) {
        const [{ reviewed }] = await manager.query(`SELECT attendance_reviewed_at IS NOT NULL AS reviewed FROM ${t.shift_assignment} WHERE id = $1`, [assignment.id]);
        if (reviewed) throw new ConflictException('This no-show has been confirmed. Reopen it before recording attendance.');
      } else if (assignment.status !== ShiftAssignmentStatus.CONFIRMED) {
        throw new ConflictException('Attendance cannot be recorded for this staff member in their current booking state.');
      }
      if (!reqIn || !reqOut) {
        throw new BadRequestException({ statusCode: 400, code: 'INVALID_ATTENDANCE_TIMES', message: 'Enter both the clock-in and clock-out times.' });
      }
      const breakMinutes = dto.breakMinutes ?? null;
      const unusualEarliest = this.assertManagerEnteredTimes(window, now, reqIn, reqOut, breakMinutes ?? scheduledBreak, true);
      // After every validation and booking-state rule above, before anything is written.
      const unusualAudit = this.requireUnusualClockInConfirmation(unusualEarliest, reqIn, dto.confirmUnusualClockIn);

      const { workedMinutes } = computeWorkedMinutes({ clockInAt: reqIn, clockOutAt: reqOut, scheduledBreakMinutes: breakMinutes ?? scheduledBreak });
      const earnedPence = payForMinutes(assignment.payRateSnapshotPence, workedMinutes);
      const supersededProvisionalNoShow = assignment.status === ShiftAssignmentStatus.NO_SHOW;
      assertTransition(SHIFT_ASSIGNMENT_TRANSITIONS, assignment.status, ShiftAssignmentStatus.COMPLETED);
      assertTransition(ATTENDANCE_TRANSITIONS, AttendanceStatus.CLOCKED_OUT, AttendanceStatus.UNDER_REVIEW);

      const attendance = manager.create(Attendance, {
        organisationId: ctx.organisationId!,
        workspaceId: shift.workspaceId,
        shiftAssignmentId: assignment.id,
        shiftId: shift.id,
        staffProfileId: assignment.staffProfileId,
        clockInAt: reqIn,
        clockOutAt: reqOut,
        breakMinutes: breakMinutes ?? undefined,
        status: AttendanceStatus.UNDER_REVIEW,
        workedMinutes,
        earnedPence,
        // Provenance: never presented as an app punch — no location, not verified, manager-recorded clock-in/out.
        locationVerified: false,
        clockInMethod: 'manager_correction',
        clockOutMethod: 'manager_correction',
      });
      try {
        await manager.save(attendance);
        const moved = await manager.query(`UPDATE ${t.shift_assignment} SET status = $3 WHERE id = $1 AND status = $2`, [
          assignment.id,
          assignment.status,
          ShiftAssignmentStatus.COMPLETED,
        ]);
        if (!(moved as [unknown, number])[1]) throw new ConflictException('This booking changed while saving. Refresh and try again.');
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === '23P01') throw new ConflictException('This staff member has another booking that overlaps this shift, so attendance cannot be recorded here.');
        if (isUniqueViolation(error)) throw new ConflictException('Attendance was just recorded for this staff member. Refresh to see it.');
        throw error;
      }

      // Same shift roll-up as a staff clock-out: the shift completes only once no sibling seat is still open (this
      // transaction already holds the shift row lock, taken above).
      await completeShiftIfSettled(manager, ctx.organisationId!, shift.id);

      const corrections = [
        { field: 'clockInAt', oldValue: '', newValue: reqIn.toISOString() },
        { field: 'clockOutAt', oldValue: '', newValue: reqOut.toISOString() },
        ...(breakMinutes != null ? [{ field: 'breakMinutes', oldValue: '', newValue: String(breakMinutes) }] : []),
      ];
      for (const change of corrections) {
        await manager.save(AttendanceCorrection, {
          organisationId: ctx.organisationId!,
          workspaceId: attendance.workspaceId,
          attendanceId: attendance.id,
          field: change.field,
          oldValue: change.oldValue,
          newValue: change.newValue,
          reason,
          correctedBy: ctx.userId,
        });
      }
      await this.auditService.record(manager, ctx, AuditAction.ATTENDANCE_MANAGER_RECORDED, {
        entityType: 'attendance',
        entityId: attendance.id,
        metadata: {
          shiftId,
          staffProfileId,
          assignmentId: assignment.id,
          reasonCode: dto.reasonCode,
          reason,
          before: { assignmentStatus: assignment.status, clockInAt: null, clockOutAt: null, breakMinutes: null },
          after: { assignmentStatus: ShiftAssignmentStatus.COMPLETED, clockInAt: reqIn.toISOString(), clockOutAt: reqOut.toISOString(), breakMinutes },
          workedMinutes,
          earnedPence,
          supersededProvisionalNoShow,
          ...unusualAudit,
        },
      });
      await this.emitAttendanceChanged(manager, ctx, attendance.id); // C1b realtime
      return this.shiftReports.getReportWithManager(manager, ctx, shiftId);
    });
  }

  /**
   * Whether a manager explicitly confirmed exactly this clock-in for this attendance: an `attendance.corrected` /
   * `attendance.manager_recorded` audit row with `unusualClockInConfirmed` whose `confirmedClockInAt` equals it — the same
   * predicate the shift report uses for `unusualClockInConfirmed`. Read in the caller's tenant-bound transaction
   * (`core.audit_log` RLS is organisation-scoped), through the (organisation_id, entity_type, entity_id) index.
   */
  private async hasClockInConfirmation(manager: EntityManager, ctx: AuthContext, attendanceId: string, clockInAt: Date): Promise<boolean> {
    const rows = await manager.query(
      `SELECT 1 FROM core.audit_log
        WHERE organisation_id = $1 AND entity_type = 'attendance' AND entity_id = $2
          AND action IN ('attendance.corrected', 'attendance.manager_recorded') AND metadata->>'unusualClockInConfirmed' = 'true'
          AND (metadata->>'confirmedClockInAt')::timestamptz = $3
        LIMIT 1`,
      [ctx.organisationId, attendanceId, clockInAt],
    );
    return rows.length > 0;
  }

  /** `recordAttendance` on a seat that already has attendance: change only what differs, through the shared write path. */
  private async recordOnExisting(
    manager: EntityManager,
    ctx: AuthContext,
    attendanceId: string,
    seat: ShiftAssignment,
    shift: Shift,
    input: {
      reqIn?: Date;
      reqOut?: Date;
      breakMinutes?: number;
      scheduledBreak: number;
      now: Date;
      window: ScheduledWindow;
      reason: string;
      dto: RecordAttendanceDto;
    },
  ): Promise<void> {
    // Row lock after the report lock — the same order as `correct` and a staff clock-out's claim.
    const attendance = await manager.findOneOrFail(Attendance, { where: { id: attendanceId }, lock: { mode: 'pessimistic_write' } });
    const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: seat.id });
    const currentVersion = await this.attendanceVersion(manager, attendance.id);

    const clockInAt = input.reqIn ?? attendance.clockInAt;
    const clockOutAt = input.reqOut ?? attendance.clockOutAt ?? null;
    // A break equal to what already applies (stored, or the scheduled default when none is stored) is no change.
    const storedBreak = attendance.breakMinutes ?? null;
    const breakMinutes =
      input.breakMinutes === undefined || input.breakMinutes === (storedBreak ?? input.scheduledBreak) ? storedBreak : input.breakMinutes;

    const corrections: Array<{ field: string; oldValue: string; newValue: string }> = [];
    if (clockInAt.getTime() !== attendance.clockInAt.getTime()) {
      corrections.push({ field: 'clockInAt', oldValue: attendance.clockInAt.toISOString(), newValue: clockInAt.toISOString() });
    }
    if (clockOutAt && clockOutAt.getTime() !== attendance.clockOutAt?.getTime()) {
      corrections.push({ field: 'clockOutAt', oldValue: attendance.clockOutAt?.toISOString() ?? '', newValue: clockOutAt.toISOString() });
    }
    if (breakMinutes !== storedBreak) {
      corrections.push({ field: 'breakMinutes', oldValue: storedBreak != null ? String(storedBreak) : '', newValue: String(breakMinutes) });
    }
    if (corrections.length === 0) return; // idempotent: an identical resubmission writes nothing

    if ((input.dto.expectedVersion ?? null) !== currentVersion) {
      throw new ConflictException('This attendance was changed by someone else. Refresh to see the latest times.');
    }
    // Owner decisions 2026-11-16 (review finding 2, option b; re-review): the clock-in is judged when the manager enters
    // a new one, AND when the stored one is kept but is now earlier than the allowance against the seat's CURRENT start
    // (e.g. the seat start moved later). Judged means: the hard floor ALWAYS applies (422, confirmed or not — "never
    // earlier than 12 h before the staff member's start, even after Confirm"), and the explicit confirmation is needed
    // (409) unless exactly that stored time was already confirmed (never re-asked). "Not inside" the allowance, so an
    // unreadable bound is judged rather than skipped.
    const clockInEntered = corrections.some((c) => c.field === 'clockInAt');
    const storedOutsideAllowance = !clockInEntered && !(clockInAt.getTime() >= this.attendanceWindow(input.window).opensAt.getTime());
    const storedAlreadyConfirmed = storedOutsideAllowance && (await this.hasClockInConfirmation(manager, ctx, attendance.id, clockInAt));
    const judgedEarliest = this.assertManagerEnteredTimes(
      input.window, input.now, clockInAt, clockOutAt, breakMinutes ?? input.scheduledBreak, clockInEntered || storedOutsideAllowance,
    );
    const unusualEarliest = storedAlreadyConfirmed ? null : judgedEarliest;
    const { status, recovered } = this.resolveCorrectionStatus(attendance, assignment, shift, input.now, clockOutAt);
    const unusualAudit = this.requireUnusualClockInConfirmation(unusualEarliest, clockInAt, input.dto.confirmUnusualClockIn);
    const before = {
      clockInAt: attendance.clockInAt.toISOString(),
      clockOutAt: attendance.clockOutAt?.toISOString() ?? null,
      breakMinutes: storedBreak,
      status: attendance.status,
    };
    await this.persistManagerTimes(manager, ctx, attendance, assignment, shift, { clockInAt, clockOutAt, breakMinutes }, {
      status,
      recovered,
      corrections,
      reason: input.reason,
      audit: {
        source: 'record_attendance',
        fields: corrections.map((c) => c.field),
        reasonCode: input.dto.reasonCode,
        reason: input.reason,
        before,
        after: { clockInAt: clockInAt.toISOString(), clockOutAt: clockOutAt?.toISOString() ?? null, breakMinutes, status },
        recoveredMissingClockOut: recovered,
        ...unusualAudit,
      },
    });
  }
}
