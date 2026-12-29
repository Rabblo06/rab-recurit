import { assignmentTimeSql, validateAssignmentTime, ScheduledWindow, effectiveAssignmentBreakMinutes, defaultAssignmentTime, assignmentEnvelope, confirmationDeadlineSql, confirmationProjectionSql } from '../../scheduling/utils/assignment-time';
import { UserNoteService } from '../../identity/services/user-note.service';
import { canCancelVenueOffer } from './venue-offer-presentation';
import { assertVenueTeamSelection } from '../../staff/services/venue-team-scope';
import {
  assertTransition,
  computeWorkedMinutes,
  CONFIRMATION_DEADLINE_MESSAGES,
  CONFIRMATION_DEADLINE_PASSED,
  MANAGER_CONFIRMATION_LEAD_MINUTES,
  OFFER_CLOSED_REASON,
  OfferClosedReasonType,
  OFFER_TRANSITIONS,
  OfferStatus,
  OfferStatusType,
  payForMinutes,
  PermissionFlag,
  SHIFT_ASSIGNMENT_TRANSITIONS,
  SHIFT_TRANSITIONS,
  ShiftAssignmentStatus,
  ShiftStatus,
  ShiftStatusType,
  POST_SHIFT_EXPIRED_MS,
  assertSafePence,
} from '@rab/shared';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ExpensiveActionRateLimitService } from '../../../engine/core-modules/rate-limit/expensive-action-rate-limit.service';
import { randomUUID } from 'node:crypto';
import { EntityManager } from 'typeorm';

import { StaffProfile } from '../../staff/entities/staff-profile.entity';
import { AvailabilityAcknowledgement, assertStaffAvailabilityAcknowledged } from '../../staff/services/staff-availability';
import { assertStaffEligibleForOffer } from './assert-staff-eligible-for-offer';
import { SchedulingService } from '../../scheduling/services/scheduling.service';
import { Shift } from '../../scheduling/entities/shift.entity';
import { ShiftAssignment } from '../../scheduling/entities/shift-assignment.entity';
import { ShiftRequestStaff } from '../../scheduling/entities/shift-request-staff.entity';
import { toTstzRange } from '../../scheduling/utils/tstzrange';
import { effectiveRoleSql, staffRoleJoinSql } from '../../scheduling/utils/staff-role';
import { assertShiftActionWindowOpen } from '../../scheduling/utils/shift-action-window';
import { VENUE_MANAGER_LIST_DAYS_BACK } from '../../scheduling/constants/venue-manager-list-window';
import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { RealtimeEventService, RealtimeEventType } from '../../../engine/core-modules/realtime/realtime-event.service';
import { approverAudience, offerAudience, shiftAudience } from '../../../engine/core-modules/realtime/realtime-recipients';
import { ResourceScope, ResourceScopeService } from '../../../engine/core-modules/resource-scope/resource-scope.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { businessTables } from '../../../engine/core-modules/tenant/business-tables';
import { isLegacyUnpagedRequest, keysetSkipTake, LEGACY_UNPAGED_LIMIT, paginationSkipTake } from '../../../engine/dto/pagination.dto';
import { decodeOptionalKeysetCursor, keysetBeforeSql, keysetPage, keysetTimestampSql } from '../../../engine/dto/keyset-cursor';
import { toIlikePattern } from '../../../engine/utils/ilike-pattern.util';
import { NotificationService } from '../../notification/services/notification.service';
import { ApproveShiftRequestDto } from '../dto/approve-shift-request.dto';
import { CreateShiftAndSendDto } from '../dto/create-shift-and-send.dto';
import { DeclineOfferDto } from '../dto/decline-offer.dto';
import { ListOffersDto } from '../dto/list-offers.dto';
import { ListMyOffersDto } from '../dto/list-my-offers.dto';
import { RejectOfferDto } from '../dto/reject-offer.dto';
import { SendBulkOfferDto } from '../dto/send-bulk-offer.dto';
import { MULTI_SHIFT_SEND_MAX_OFFERS, MULTI_SHIFT_SEND_MAX_SHIFTS, SendOffersToShiftsDto } from '../dto/send-offers-to-shifts.dto';
import { overlappingWithinBatch } from './multi-shift-send-plan';
import { SendOfferDto } from '../dto/send-offer.dto';
import { JobOffer } from '../entities/job-offer.entity';
import { applyOfferConfirmation, ConfirmationDeadlinePassedException } from './apply-offer-confirmation';
import { withdrawUnconfirmedOffer } from './withdraw-unconfirmed-offer';
import { completeShiftIfSettled, lockShiftRow } from '../../scheduling/utils/complete-shift-if-settled';
import { claimExpiredOffer, OFFER_EXPIRED_MESSAGE } from './claim-expired-offer';
import { resolveStaffShiftPresentation } from './staff-shift-presentation';
import { assertPayRateSet } from '../../scheduling/utils/pay-rate-rules';
import { schedulePointer } from '../../../engine/core-modules/due-work/schedule-due-work';
import { TimerTriggerQueueService } from '../../../engine/core-modules/timer-trigger/timer-trigger-queue.service';
import { PermissionsService } from '../../../engine/core-modules/permissions/permissions.service';
import { OfferKind, OfferKindType } from '../constants/offer-kind';
import { loadShiftVacancy, ShiftVacancy } from './shift-vacancy';
import { resolveSeatPayRate } from '../../staff/services/staff-role-rate-resolution';
import { beginAssistantRead } from '../../../engine/utils/assistant-read.util';

/** Same allowlist-via-lookup-map pattern as `StaffService`'s `STAFF_SORT_COLUMNS` — see that file's comment. Raw SQL column expressions, never a client-supplied string. */
/**
 * The ONE manager-facing offer read scope (extracted from `OfferService.list()` unchanged; AI Phase 1 reuses it): a Venue
 * Manager reads offers at their assigned venues (`s` = the joined shift), everyone else the offers they sent (`o`).
 */
export function offerReadScopeCondition(scope: ResourceScope, ctx: Pick<AuthContext, 'userId'>, nextParam: (value: unknown) => string): string {
  return scope.kind === 'venue' ? `s.venue_id = ANY(${nextParam(scope.venueIds)}::uuid[])` : `o.created_by = ${nextParam(ctx.userId)}`;
}

const OFFER_SORT_COLUMNS: Record<string, string> = {
  sentAt: 'o.sent_at',
  shiftDate: assignmentTimeSql().start,
  staff: 'u.first_name',
  venue: 'v.name',
  status: 'o.status',
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.';
}

/**
 * `GET /offers` (manager list). `total` is the exact count on page 1 only and `null` on every later page (owner decision
 * 60); `hasMore` says on every page whether another page follows.
 */
export interface OfferListPage {
  data: OfferSummary[];
  total: number | null;
  hasMore: boolean;
}

/** The stable `code` of a coded HttpException body (`{ code, message }`), else undefined; never internal detail. */
function errorCode(error: unknown): { code: string } | Record<string, never> {
  if (!(error instanceof HttpException)) return {};
  const response = error.getResponse();
  const code = typeof response === 'object' && response !== null ? (response as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? { code } : {};
}

export interface OfferSummary {
  id: string;
  status: string;
  sentAt: Date;
  expiresAt: Date;
  respondedAt: Date | null;
  declineReason: string | null;
  staffAcceptedAt: Date | null;
  managerConfirmedAt: Date | null;
  managerRejectedAt: Date | null;
  rejectionReason: string | null;
  estimatedPayPence: number;
  offerBatchId: string | null;
  shiftId: string;
  startsAt: Date;
  endsAt: Date;
  venueName: string;
  roleName: string;
  staffProfileId: string;
  staffName: string;
  payRatePence: number;
  venueAddress: string | null;
  shiftNotes: string | null;
  /** Opaque stored_file id of the venue's profile photo (load with GET /files/:id), or null. */
  venuePhotoFileId: string | null;
  /** standard | replacement | standby — see `constants/offer-kind.ts`. */
  offerKind: OfferKindType;
  /**
   * The ORIGINAL shift's scheduled window (`startsAt`/`endsAt` above are THIS staff member's assignment window, which for
   * a replacement sent after the shift started begins at the time it was sent). Lets the staff app show "Original
   * shift: …" from real data.
   */
  originalStartsAt: Date;
  originalEndsAt: Date;
  /** Check In (attendance agent, 2026-10-21): this booking must be checked in before Clock In. */
  checkInRequired: boolean;
  /** Server time of this booking's Check In, or null. */
  checkedInAt: Date | null;
  /** 'staff' | 'qr' | null. */
  checkInSource: string | null;
  /** The venue enforces its geofence: Check In / Clock In / Clock Out need lat, lng, accuracyM and capturedAt. */
  geofenceEnforced: boolean;
  presentation: ReturnType<typeof resolveStaffShiftPresentation>;
  /**
   * Manager-confirmation deadline contract (`OfferConfirmationDeadlineFields` in @rab/shared), database clock. Standard:
   * assignment start - 30 min; replacement/standby: assignment end.
   */
  approvalDeadlineAt: Date;
  awaitingManagerConfirmation: boolean;
  closedReason: OfferClosedReasonType | null;
  /** Manager reads only (`GET /offers`, `GET /offers/batches/:id`): awaiting AND the caller sent it. Absent on `/offers/mine`. */
  canConfirm?: boolean;
  /** Staff read only (`GET /offers/mine`): the offer could be accepted right now (display only; the accept CAS decides). */
  canAccept?: boolean;
}

export interface BulkOfferResult {
  batchId: string;
  /** `code`: the refusal's stable code when it has one (e.g. REQUEST_ROLE_UNPRICED on a Venue Manager request approval). */
  results: Array<{ staffProfileId: string; ok: boolean; offerId?: string; message?: string; code?: string }>;
}

/** The 409 code of a refused multi-shift send: nothing was sent; the body's `results` says why, row by row. */
export const BULK_OFFER_REJECTED = 'BULK_OFFER_REJECTED';
/** A row that would have been fine, rolled back because another row of the batch failed. */
const NOT_SENT_BATCH_FAILED = 'Not sent: another offer in this batch failed.';

/** `POST /offers/send-to-shifts` success: every row sent (otherwise the call is a 409 and nothing is sent). */
export interface MultiShiftOfferResult {
  /** shiftId -> the offer_batch_id of that shift's offers. */
  batches: Record<string, string>;
  results: Array<{ shiftId: string; staffProfileId: string; ok: boolean; offerId?: string; message?: string }>;
}

/** `GET /offers/mine` when any paging parameter is sent (Phase C1, contract §3). */
export interface MyOffersPage {
  data: OfferSummary[];
  /** Opaque keyset cursor for the next page, or null when there are no more rows. */
  nextCursor: string | null;
}

/** `POST /shifts/:id/offers/bulk` with `mode: 'replacement'` — the same batch result plus what the server decided. */
export interface ReplacementOfferResult extends BulkOfferResult {
  shiftId: string;
  offerKind: OfferKindType;
  vacancy: ShiftVacancy;
}

/** Read model behind the "Send replacement offer" form. Every value comes from the ORIGINAL shift row; nothing is editable. */
export interface ReplacementContext {
  shift: {
    id: string;
    venueId: string;
    jobRoleId: string;
    venueName: string;
    roleName: string;
    address: string | null;
    startsAt: Date;
    endsAt: Date;
    breakMinutes: number;
    payRatePence: number;
    notes: string | null;
    status: string;
  };
  vacancy: ShiftVacancy;
  /** What a send right now would create: `replacement` while a seat is vacant, otherwise `standby`. */
  offerKind: OfferKindType;
  canSend: boolean;
  /** Why `canSend` is false (the same text the send would return as a 409), else null. */
  blockedReason: string | null;
  /** The window a replacement sent now would be booked for (starts now if the shift already started), else null. */
  replacementWindow: { startsAt: Date; endsAt: Date } | null;
  serverNow: Date;
}

/** Shift states in which the replacement form may send: published and not finished. */
const REPLACEABLE_SHIFT_STATUSES: readonly ShiftStatusType[] = [
  ShiftStatus.OPEN,
  ShiftStatus.OFFERED,
  ShiftStatus.PARTIALLY_FILLED,
  ShiftStatus.FULLY_FILLED,
  ShiftStatus.CONFIRMED,
  ShiftStatus.IN_PROGRESS,
];

export interface OfferBatchSummary {
  batchId: string;
  shift: { id: string; startsAt: Date; endsAt: Date; venueName: string; roleName: string } | null;
  counts: Record<string, number>;
  recipients: OfferSummary[];
}

/** The offer summary SELECT, over `manager`'s transaction's schema-qualified business tables. */
function offerSummarySelect(manager: EntityManager): string {
  const t = businessTables(manager);
  // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
  return `
  SELECT
    o.id, o.status, o.sent_at, o.expires_at, o.responded_at, o.decline_reason, o.estimated_pay_pence,
    o.staff_accepted_at, o.manager_confirmed_at, o.manager_rejected_at, o.rejection_reason, o.offer_batch_id,
    s.id AS shift_id, ${assignmentTimeSql().start} AS starts_at, ${assignmentTimeSql().end} AS ends_at, sa.pay_rate_snapshot_pence AS pay_rate_pence, s.address AS shift_address, s.notes AS shift_notes,
    o.offer_kind, COALESCE(s.default_starts_at, s.starts_at) AS original_starts_at, COALESCE(s.default_ends_at, s.ends_at) AS original_ends_at,
    v.name AS venue_name, v.photo_file_id AS venue_photo_file_id, jr.name AS role_name,
    sp.id AS staff_profile_id, u.first_name, u.last_name,
    sa.status AS assignment_status, s.status AS shift_status,
    sa.check_in_required, sa.checked_in_at, sa.check_in_source, v.enforce_geofence,
    a.status AS attendance_status, a.clock_in_at, a.clock_out_at, a.post_shift_completed_at, a.post_shift_expired_at,
    org.timezone, now() AS presentation_now, o.created_by AS offer_created_by,
    ${confirmationProjectionSql('o', 'sa', 's')}
  FROM ${t.job_offer} o
  JOIN ${t.shift_assignment} sa ON sa.id = o.shift_assignment_id
  JOIN ${t.shift} s ON s.id = sa.shift_id
  JOIN ${t.venue} v ON v.id = s.venue_id
  ${staffRoleJoinSql('sa')}
  JOIN ${t.job_role} jr ON jr.id = ${effectiveRoleSql('s')}
  JOIN ${t.staff_profile} sp ON sp.id = o.staff_profile_id
  JOIN core."user" u ON u.id = sp.user_id
  JOIN core.organisation org ON org.id = o.organisation_id
  LEFT JOIN ${t.attendance} a ON a.shift_assignment_id = sa.id
    AND a.staff_profile_id = sp.id AND a.organisation_id = o.organisation_id
`;
}

/**
 * `audience` 'manager' (with the caller's user id) adds `canConfirm` — the confirm endpoint's own ownership rule;
 * 'staff' adds `canAccept` on the row and on `presentation`.
 */
function toOfferSummary(r: Record<string, unknown>, audience: { kind: 'manager'; viewerUserId: string } | { kind: 'staff' }): OfferSummary {
  const viewerUserId = audience.kind === 'manager' ? audience.viewerUserId : undefined;
  const canAccept = audience.kind === 'staff' ? r.can_accept === true : undefined;
  const awaitingManagerConfirmation = r.awaiting_manager_confirmation === true;
  const closedReason = (r.closed_reason as OfferClosedReasonType | null) ?? null;
  return {
    id: r.id as string,
    status: r.status as string,
    sentAt: r.sent_at as Date,
    expiresAt: r.expires_at as Date,
    respondedAt: (r.responded_at as Date) ?? null,
    declineReason: (r.decline_reason as string) ?? null,
    staffAcceptedAt: (r.staff_accepted_at as Date) ?? null,
    managerConfirmedAt: (r.manager_confirmed_at as Date) ?? null,
    managerRejectedAt: (r.manager_rejected_at as Date) ?? null,
    rejectionReason: (r.rejection_reason as string) ?? null,
    estimatedPayPence: assertSafePence(Number(r.estimated_pay_pence), 'job_offer.estimated_pay_pence'),
    offerBatchId: (r.offer_batch_id as string) ?? null,
    shiftId: r.shift_id as string,
    startsAt: r.starts_at as Date,
    endsAt: r.ends_at as Date,
    venueName: r.venue_name as string,
    roleName: r.role_name as string,
    staffProfileId: r.staff_profile_id as string,
    staffName: `${r.first_name} ${r.last_name}`,
    // Lane C: the SEAT's rate (send-time snapshot, re-taken at confirmation), so the hourly rate shown next to
    // estimatedPayPence is the one it was computed from (a staff role rate may differ from the shift's rate).
    payRatePence: assertSafePence(Number(r.pay_rate_pence), 'shift_assignment.pay_rate_snapshot_pence'),
    venueAddress: (r.shift_address as string) ?? null,
    shiftNotes: (r.shift_notes as string) ?? null,
    venuePhotoFileId: (r.venue_photo_file_id as string) ?? null,
    offerKind: ((r.offer_kind as string) ?? OfferKind.STANDARD) as OfferKindType,
    originalStartsAt: r.original_starts_at as Date,
    originalEndsAt: r.original_ends_at as Date,
    checkInRequired: Boolean(r.check_in_required),
    checkedInAt: (r.checked_in_at as Date) ?? null,
    checkInSource: (r.check_in_source as string) ?? null,
    geofenceEnforced: Boolean(r.enforce_geofence),
    presentation: resolveStaffShiftPresentation({
      offerStatus: r.status as string, assignmentStatus: r.assignment_status as string,
      shiftStatus: r.shift_status as string, attendanceStatus: r.attendance_status as string,
      clockInAt: r.clock_in_at as Date, clockOutAt: r.clock_out_at as Date,
      completedAt: r.post_shift_completed_at as Date, expiredAt: r.post_shift_expired_at as Date,
      startsAt: r.starts_at as Date, endsAt: r.ends_at as Date,
      serverNow: r.presentation_now as Date, timezone: r.timezone as string,
      closedReason,
      ...(canAccept !== undefined ? { canAccept } : {}),
    }),
    approvalDeadlineAt: r.approval_deadline_at as Date,
    awaitingManagerConfirmation,
    closedReason,
    ...(viewerUserId !== undefined ? { canConfirm: awaitingManagerConfirmation && r.offer_created_by === viewerUserId } : {}),
    ...(canAccept !== undefined ? { canAccept } : {}),
  };
}

/** The persisted marker of a withdrawal at the manager-confirmation deadline (withdraw-unconfirmed-offer.ts). */
function isWithdrawnAtDeadline(offer: JobOffer): boolean {
  return offer.status === OfferStatus.MANAGER_REJECTED && offer.rejectedBy == null && offer.rejectionReason === OFFER_CLOSED_REASON.CONFIRMATION_DEADLINE_PASSED;
}

/** Every recipient was refused only because the deadline passed: answer with the coded 409 itself (rolls the whole action back). */
function throwIfEveryRecipientPastDeadline(results: BulkOfferResult['results']): void {
  if (results.length > 0 && results.every((r) => !r.ok && r.message === CONFIRMATION_DEADLINE_MESSAGES.SEND)) {
    throw new ConflictException({ statusCode: 409, code: CONFIRMATION_DEADLINE_PASSED, message: CONFIRMATION_DEADLINE_MESSAGES.SEND });
  }
}

/**
 * Per-recipient windows on the Manager send paths (sendBulk, createShiftAndSend) must sit INSIDE the shift's own window
 * (its original bounds): a window starting before it or ending after it is a 400, and the shift is never extended by
 * them — scheduled hours and the estimated pay can only shrink, never grow, from an individual time. FLAGGED pay
 * assumption for the owner (security review, 2026-11-24). The Venue-Manager request path keeps its own, wider rule
 * (venue-manager-scoping.integration.spec.ts), so this is not in the shared validateAssignmentTime helper.
 */
function assertWindowInsideShift(shift: Shift, window: ScheduledWindow): ScheduledWindow {
  const bounds = defaultAssignmentTime(shift);
  if (window.startsAt.getTime() < bounds.startsAt.getTime() || window.endsAt.getTime() > bounds.endsAt.getTime()) {
    throw new BadRequestException('Each staff member’s time must be within the shift.');
  }
  return window;
}

/**
 * Per-person job roles exist only on a Venue Manager's request (`POST /shifts/request`, core.shift_staff_role). The manager
 * offer routes (`/shifts/:id/offers/bulk`, `/shifts/with-offers`) never record one, so a `jobRoleId` on their assignment rows
 * is refused (400) rather than silently ignored — also for internal callers that bypass the DTO's forbidNonWhitelisted.
 */
function assertNoAssignmentRoles(rows: ReadonlyArray<object> | undefined): void {
  if ((rows ?? []).some((row) => row && typeof row === 'object' && 'jobRoleId' in row)) {
    throw new BadRequestException('A job role per person can only be set on a Venue Manager request.');
  }
}

@Injectable()
export class OfferService {
  /** §5.5 EXPENSIVE limiter for the multi-shift send (property-injected, so the constructor signature is unchanged). */
  @Inject(ExpensiveActionRateLimitService)
  private readonly expensiveLimit!: ExpensiveActionRateLimitService;
  private readonly logger = new Logger(OfferService.name);

  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly auditService: AuditService,
    private readonly realtimeEventService: RealtimeEventService,
    private readonly notificationService: NotificationService,
    private readonly schedulingService: SchedulingService,
    private readonly resourceScope: ResourceScopeService,
    private readonly userNotes: UserNoteService,
    private readonly permissions: PermissionsService,
    // Phase D-Q4b: delayed timer triggers (WORKER_TIMER_TRIGGERS, default off ⇒ these arm nothing). Optional so a context
    // without the producer behaves exactly as before; the backstop scans never depend on them.
    @Optional() private readonly timerTriggers?: TimerTriggerQueueService,
  ) {}

  /**
   * A normal manager's private scope is "offers I sent" (see
   * `StaffService.assertOwned`'s identical reasoning). Stage 2A Phase 2
   * retired the platform-admin org-wide bypass this used to have — cross-
   * Manager visibility is available only through the audited Admin Inspect
   * mechanism, which rebinds `ctx.userId` to the inspected target so this
   * same check naturally resolves against the target's own scope. An offer
   * with no recorded sender (predates ownership tracking and wasn't
   * recoverable from the audit trail — see
   * ResourceOwnershipSchema1786666700000) stays invisible to everyone,
   * never guessed into a manager's scope.
   */
  private assertOfferOwned(ctx: AuthContext, offer: JobOffer): void {
    if (offer.createdBy === ctx.userId) return;
    throw new NotFoundException('Offer not found.');
  }

  /**
   * Manager-facing: offers this manager sent, or offers at a Venue
   * Manager's assigned venues (they never send offers themselves —
   * `OFFER_SEND` isn't in their permission set — so a plain sender check
   * always came back empty for them, a real bug fixed alongside the
   * identical one in SchedulingService.list).
   */
  list(ctx: AuthContext, dto: ListOffersDto = {}): Promise<OfferListPage> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      // SF-2 layer 2: the route's schedule.view, before any row is read (jobs / other services skip the guard).
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.SCHEDULE_VIEW);
      const scope = await this.resourceScope.resolveTx(manager, ctx);
      if (scope.kind === 'venue' && scope.venueIds.length === 0) return { data: [], total: 0, hasMore: false };

      // Existing ownership/venue-assignment scoping is the FIRST condition,
      // never replaced — every filter below is ANDed onto it, so a caller
      // can only ever narrow within their own already-authorized scope.
      const conditions: string[] = [];
      const params: unknown[] = [];
      const nextParam = (value: unknown) => { params.push(value); return `$${params.length}`; };

      conditions.push(offerReadScopeCondition(scope, ctx, nextParam));
      if (dto.q) {
        const q = nextParam(toIlikePattern(dto.q));
        conditions.push(`(u.first_name ILIKE ${q} OR u.last_name ILIKE ${q} OR v.name ILIKE ${q} OR jr.name ILIKE ${q})`);
      }
      if (dto.status) conditions.push(`o.status = ${nextParam(dto.status)}`);
      if (dto.staffProfileId) conditions.push(`o.staff_profile_id = ${nextParam(dto.staffProfileId)}`);
      if (dto.venueId) conditions.push(`s.venue_id = ${nextParam(dto.venueId)}`);
      if (dto.jobRoleId) conditions.push(`${effectiveRoleSql('s')} = ${nextParam(dto.jobRoleId)}`);
      if (dto.shiftDateFrom) conditions.push(`${assignmentTimeSql().start} >= ${nextParam(new Date(dto.shiftDateFrom))}`);
      if (dto.shiftDateTo) {
        const exclusive = new Date(dto.shiftDateTo);
        exclusive.setUTCDate(exclusive.getUTCDate() + 1);
        conditions.push(`${assignmentTimeSql().start} < ${nextParam(exclusive)}`);
      }
      if (dto.sentAtFrom) conditions.push(`o.sent_at >= ${nextParam(new Date(dto.sentAtFrom))}`);
      if (dto.sentAtTo) {
        const exclusive = new Date(dto.sentAtTo);
        exclusive.setUTCDate(exclusive.getUTCDate() + 1);
        conditions.push(`o.sent_at < ${nextParam(exclusive)}`);
      }
      if (scope.kind === 'venue' && !dto.shiftDateFrom && !dto.shiftDateTo && !dto.sentAtFrom && !dto.sentAtTo) {
        // M3: the seat's own start, the same basis as `shiftDateFrom`.
        conditions.push(`${assignmentTimeSql().start} >= now() - make_interval(days => ${nextParam(VENUE_MANAGER_LIST_DAYS_BACK)})`);
      }

      // sql-injection-reviewed: dynamic WHERE assembled only from literal fragments and $n / :named placeholders (values pushed to params); identifiers come from allow-lists. Reviewed 2026-11-04.
      const where = `WHERE ${conditions.join(' AND ')}`;
      const sortColumn = OFFER_SORT_COLUMNS[dto.sort ?? 'sentAt'] ?? OFFER_SORT_COLUMNS.sentAt;
      const direction = (dto.direction ?? 'desc').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

      // Owner decision 60 (21 Nov): the exact total is counted for page 1 only. Counting every matching row was 18% of
      // database time at the load-test spike; a later page only needs to know whether another page follows, which the one
      // extra row fetched below answers. Page 2+ answers `total: null` ("50 of many" in the console).
      const t = businessTables(manager);
      let total: number | null = null;
      if ((dto.page ?? 1) === 1) {
        const [{ count }] = await manager.query(
          // sql-injection-reviewed: dynamic WHERE assembled only from literal fragments and $n / :named placeholders (values pushed to params); identifiers come from allow-lists. Reviewed 2026-11-04.
          `SELECT count(*)::int AS count FROM ${t.job_offer} o
             JOIN ${t.shift_assignment} sa ON sa.id = o.shift_assignment_id
             JOIN ${t.shift} s ON s.id = sa.shift_id
             JOIN ${t.venue} v ON v.id = s.venue_id
             ${staffRoleJoinSql('sa')}
             JOIN ${t.job_role} jr ON jr.id = ${effectiveRoleSql('s')}
             JOIN ${t.staff_profile} sp ON sp.id = o.staff_profile_id
             JOIN core."user" u ON u.id = sp.user_id
           ${where}`,
          params,
        );
        total = count;
      }

      const { skip, take } = paginationSkipTake(dto);
      const takeIdx = nextParam(take + 1);
      const skipIdx = nextParam(skip);
      // sql-injection-reviewed: interpolates a module-level SQL constant / constant fragment; every request value is a bound $n parameter.
      const fetched = await manager.query(`${offerSummarySelect(manager)} ${where} ORDER BY ${sortColumn} ${direction}, o.id ${direction} LIMIT ${takeIdx} OFFSET ${skipIdx}`, params);
      const hasMore = fetched.length > take;
      const rows = hasMore ? fetched.slice(0, take) : fetched;
      return { data: rows.map((r: Record<string, unknown>) => toOfferSummary(r, { kind: 'manager', viewerUserId: ctx.userId })), total, hasMore };
    }, { useReplica: true });
  }

  /**
   * AI Phase 1 (read-only, aggregate; docs/ai/PHASE1_PLAN.md): how many of the caller's offers are in each REAL offer
   * status (`OfferStatus` in @rab/shared — nothing invented), for offers whose assignment STARTS in [from, to). Same
   * scope as `list()` (`offerReadScopeCondition`) and the same date basis as its `shiftDateFrom/To` filter. Counts only:
   * no staff, shift or offer identity is returned. `schedule.view` re-checked here (layer 2), as on `GET /offers`.
   */
  async assistantOfferStatusCounts(ctx: AuthContext, range: { from: Date; to: Date }): Promise<Record<OfferStatusType, number>> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      // AI Phase 3 (rule 7.3): read only, 5 s per statement.
      await beginAssistantRead(manager);
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.SCHEDULE_VIEW))) throw new ForbiddenException('Permission required.');
      const counts = Object.fromEntries(Object.values(OfferStatus).map((status) => [status, 0])) as Record<OfferStatusType, number>;
      const scope = await this.resourceScope.resolveTx(manager, ctx);
      if (scope.kind === 'venue' && scope.venueIds.length === 0) return counts;
      const params: unknown[] = [];
      const nextParam = (value: unknown) => { params.push(value); return `$${params.length}`; };
      const t = businessTables(manager);
      const conditions = [
        offerReadScopeCondition(scope, ctx, nextParam),
        `${assignmentTimeSql().start} >= ${nextParam(range.from)}`,
        `${assignmentTimeSql().start} < ${nextParam(range.to)}`,
      ];
      const rows: Array<{ status: string; n: number }> = await manager.query(
        // sql-injection-reviewed: dynamic WHERE assembled only from literal fragments and $n / :named placeholders (values pushed to params); identifiers come from allow-lists. Reviewed 2026-11-04.
        `SELECT o.status, count(*)::int AS n
           FROM ${t.job_offer} o
           JOIN ${t.shift_assignment} sa ON sa.id = o.shift_assignment_id
           JOIN ${t.shift} s ON s.id = sa.shift_id
          WHERE ${conditions.join(' AND ')}
          GROUP BY o.status`,
        params,
      );
      for (const r of rows) if (r.status in counts) counts[r.status as OfferStatusType] = Number(r.n);
      return counts;
    });
  }

  /**
   * Staff-facing: only the caller's own offers (mobile "my offers"). Two shapes (Phase C1, contract §2/§3):
   *
   * - LEGACY — none of `limit`, `cursor`, `scope` sent: the pre-C1 response exactly (bare array, up to
   *   `LEGACY_UNPAGED_LIMIT` = 500 rows, newest sent first, `page` offsets by 500, no time window). Installed staff app
   *   builds call it this way and cannot change; do not route this through the global default page size.
   * - PAGED — any of them sent: `{ data, nextCursor }`, `limit` <= 200 (default 50), keyset order `sent_at DESC, id
   *   DESC`, `scope=current` (default) or `all` (see `ListMyOffersDto`).
   *
   * Either way the only row filter that grants access is `o.staff_profile_id = <the caller's own profile>` inside the
   * caller's tenant context (RLS underneath); window and cursor only narrow it.
   */
  listMine(ctx: AuthContext, dto?: { page?: number; limit?: undefined; cursor?: undefined; scope?: undefined }): Promise<OfferSummary[]>;
  listMine(ctx: AuthContext, dto: ListMyOffersDto): Promise<OfferSummary[] | MyOffersPage>;
  listMine(ctx: AuthContext, dto: ListMyOffersDto = {}): Promise<OfferSummary[] | MyOffersPage> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.OFFER_RESPOND);
      const legacy = isLegacyUnpagedRequest(dto);
      // Validated before anything is read, so a malformed cursor is a 400 whoever calls (no staff profile included).
      const after = legacy ? null : decodeOptionalKeysetCursor(dto.cursor);
      const paging = legacy ? null : keysetSkipTake(dto);
      // Step 9: only the id is used below — the full row was ~1.9 KB of columns read on every 30 s poll.
      const staffProfile = await manager.findOne(StaffProfile, { where: { userId: ctx.userId }, select: { id: true } });
      if (!staffProfile) return legacy ? [] : { data: [], nextCursor: null };

      // Two steps, same rows and order as one joined query (Phase C1, measured with EXPLAIN ANALYZE on 200k offers /
      // 1M audit rows): (1) the page's offer ids from job_offer alone, in keyset order; (2) the summary
      // of exactly those ids. As one joined query the planner, blind to the selectivity of the RLS predicates, started from
      // the venues and joined every shift and seat of the organisation before filtering to this staff member (~0.4 s for
      // a long-tenure staff member, on every poll). Every read in both steps runs under the caller's tenant context/RLS,
      // and the caller's own staff profile is the only row filter that grants anything.
      const t = businessTables(manager);
      const params: unknown[] = [staffProfile.id];
      const nextParam = (value: unknown) => { params.push(value); return `$${params.length}`; };
      const conditions = ['o.staff_profile_id = $1'];
      let skip: number;
      let take: number;
      if (legacy) {
        // LEGACY: up to 500 rows, `page` offsets by 500, no window — exactly the pre-C1 response.
        ({ skip, take } = paginationSkipTake({ page: dto.page, limit: LEGACY_UNPAGED_LIMIT }));
      } else {
        ({ skip, take } = paging!);
        if ((dto.scope ?? 'current') === 'current') {
          // "Current" (database clock): sent in the last 30 days (contract §3), OR the booking's lifecycle has not ended —
          // its window has not ended, the staff member is still clocked in, or the post-shift steps after a clock-out are
          // still running (the same POST_SHIFT_EXPIRED_MS the presentation uses). Correlated per offer, so the page is
          // still read from job_offer in keyset order.
          conditions.push(`(o.sent_at >= now() - interval '30 days' OR EXISTS (
            SELECT 1 FROM ${t.shift_assignment} sa JOIN ${t.shift} s ON s.id = sa.shift_id
              LEFT JOIN ${t.attendance} a ON a.shift_assignment_id = sa.id AND a.staff_profile_id = o.staff_profile_id AND a.organisation_id = o.organisation_id
             WHERE sa.id = o.shift_assignment_id
               AND (${assignmentTimeSql().end} > now()
                    OR a.status IN ('clocked_in', 'on_break')
                    OR a.clock_out_at > now() - make_interval(secs => ${nextParam(POST_SHIFT_EXPIRED_MS / 1000)}))))`);
        }
        if (after) conditions.push(keysetBeforeSql('o.sent_at', 'o.id', nextParam(after.t), nextParam(after.i)));
      }
      // Paged mode reads one extra key to know whether a next page exists; the cursor's timestamp is PostgreSQL's exact
      // (microsecond) text form of sent_at, which a JS Date would truncate.
      const keys: Array<{ id: string; keyset_ts: string }> = await manager.query(
        // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
        `SELECT o.id, ${keysetTimestampSql('o.sent_at')} AS keyset_ts FROM ${t.job_offer} o
          WHERE ${conditions.join(' AND ')}
          ORDER BY o.sent_at DESC, o.id DESC LIMIT ${nextParam(legacy ? take : take + 1)} OFFSET ${nextParam(skip)}`,
        params,
      );
      const page = legacy ? { data: keys, nextCursor: null } : keysetPage(keys, take, (k) => ({ t: k.keyset_ts, i: k.id }));
      // Hydrate key by key: a fenced (OFFSET 0) LATERAL per id is one primary-key lookup each, whatever the planner
      // estimates (with `o.id = ANY(<500 ids>)` it went back to starting from the venues). JIT is off for this transaction
      // already (every tenant transaction's binding statement sets it, JIT_OFF_SET_CONFIG; M6 removed the separate statement
      // that was here): the RLS sub-plans inflate the estimate past jit_above_cost, and compiling (~0.2 s measured) can
      // never pay off for a few hundred primary-key lookups.
      const rows: Array<Record<string, unknown>> = page.data.length
        ? await manager.query(
            // sql-injection-reviewed: interpolates a module-level SQL constant / constant fragment; every request value is a bound $n parameter.
            `SELECT x.* FROM unnest($1::uuid[]) AS k(id)
               CROSS JOIN LATERAL (${offerSummarySelect(manager)} WHERE o.id = k.id AND o.staff_profile_id = $2 OFFSET 0) x
              ORDER BY x.sent_at DESC, x.id DESC`,
            [page.data.map((k) => k.id), staffProfile.id],
          )
        : [];
      const data = rows.map((r) => toOfferSummary(r, { kind: 'staff' }));
      return legacy ? data : { data, nextCursor: page.nextCursor };
    });
  }

  private async loadSendableShift(manager: EntityManager, ctx: AuthContext, shiftId: string): Promise<Shift> {
    const shift = await manager.findOne(Shift, { where: { id: shiftId }, lock: { mode: 'pessimistic_write' } });
    if (!shift) throw new NotFoundException('Shift not found.');
    // A manager may only send offers against a shift they own — otherwise a
    // guessed/enumerated shiftId for another manager's shift would let
    // Manager B reach into Manager A's private scheduling scope even though
    // Manager B can't list or GET Shift A directly (SchedulingService).
    if (shift.createdBy !== ctx.userId) {
      throw new NotFoundException('Shift not found.');
    }
    const acceptableStatuses: ShiftStatusType[] = [ShiftStatus.OPEN, ShiftStatus.OFFERED, ShiftStatus.PARTIALLY_FILLED];
    if (!acceptableStatuses.includes(shift.status)) {
      throw new ConflictException('Offers can only be sent for a published, unfilled shift.');
    }
    if (shift.filledCount >= shift.requiredCount) {
      throw new ConflictException('This shift is already fully staffed.');
    }
    return shift;
  }

  private async getShiftLabel(manager: EntityManager, shiftId: string): Promise<string | undefined> {
    const t = businessTables(manager);
    const rows = await manager.query(
      `SELECT v.name AS venue_name, jr.name AS role_name FROM ${t.shift} s
       JOIN ${t.venue} v ON v.id = s.venue_id JOIN ${t.job_role} jr ON jr.id = s.job_role_id
       WHERE s.id = $1`,
      [shiftId],
    );
    const row = rows[0] as { venue_name: string; role_name: string } | undefined;
    return row ? `${row.venue_name} · ${row.role_name}` : undefined;
  }

  /**
   * The per-recipient core shared by `send()` and `sendBulk()` — "batch of
   * 1" and "batch of 12" are the same code path, differing only in how many
   * times this is called and whether a shared transaction needs per-item
   * SAVEPOINTs around it (see `sendBulk`). Creates the seat (`shift_assignment`,
   * status `offered`) and the offer together — the assignment is what the
   * GiST "no double-booking" constraint and the race-safe confirm in
   * `confirmOne()` both key off, so it has to exist before anyone can respond.
   */
  private async sendOne(
    manager: EntityManager,
    ctx: AuthContext,
    shift: Shift,
    shiftLabel: string | undefined,
    staffProfileId: string,
    expiresInHours: number | undefined,
    batchId: string,
    availabilityAcknowledgements: readonly AvailabilityAcknowledgement[],
    proposedTime?: ScheduledWindow & { breakMinutes?: number | null },
    offerKind: OfferKindType = OfferKind.STANDARD,
  ): Promise<JobOffer> {
    await assertShiftActionWindowOpen(manager, shift.id, 'send');
    // Owner decision 39: never offer a seat at £0 (a shift priced before the rule), on every send path including
    // replacement and standby offers — refused before the seat or the offer exists.
    assertPayRateSet(shift.payRatePence);
    const scheduledBreak = effectiveAssignmentBreakMinutes(proposedTime ?? null, shift);
    const time = validateAssignmentTime(shift, proposedTime ?? defaultAssignmentTime(shift), scheduledBreak);
    await assertVenueTeamSelection(manager, ctx, [staffProfileId], shift.workspaceId);
    // DOM-01 — the single canonical eligibility check (active employment,
    // active account, no duplicate offer, no overlapping confirmed shift),
    // shared by every offer-creation path via this one function. Per-recipient
    // failures here are tolerated by the batch loops that call `sendOne`,
    // same as before.
    // Owner decision Q1a (2026-11-06): a STANDARD offer is refused once this recipient's manager-confirmation deadline
    // (their assignment start - 30 min, database clock) has passed — it could never be confirmed. Every standard send path
    // reaches this line (send, bulk, new shift, VM-request approval, pipeline replace, replacement-request approval).
    // Replacement / standby offers keep their own window (Q1b) and are not refused here.
    if (offerKind === OfferKind.STANDARD) {
      const [{ past }] = await manager.query<Array<{ past: boolean }>>(
        // sql-injection-reviewed: interpolates a module-level numeric constant from @rab/shared; the start is a bound $1 parameter.
        `SELECT clock_timestamp() >= ($1::timestamptz - make_interval(mins => ${MANAGER_CONFIRMATION_LEAD_MINUTES})) AS past`,
        [time.startsAt],
      );
      if (past) throw new ConflictException({ statusCode: 409, code: CONFIRMATION_DEADLINE_PASSED, message: CONFIRMATION_DEADLINE_MESSAGES.SEND });
    }
    const staffProfile = await assertStaffEligibleForOffer(manager, staffProfileId, shift.id, time);
    // Declared weekday availability, against THIS recipient's authoritative window, at the dispatch boundary every path
    // reaches. Multi-recipient callers pre-check all recipients first (so nobody is silently dropped from a batch); this
    // second evaluation is the authoritative one and is what gets audited.
    const [acknowledgedConflict] = await assertStaffAvailabilityAcknowledged(manager, [{ staffProfileId, ...time }], availabilityAcknowledgements);

    // THE seat rate lookup, the same call confirmation makes (applyOfferConfirmation is the authority and re-reads it):
    //   - a person the Venue Manager requested in a role other than the shift's (core.shift_staff_role, recorded on the
    //     request; every send path reaches here, so a re-offer to the same person on the same shift keeps it) takes that
    //     role's rate for THIS window (owner decision 98 a; venue role rate in force on the window's organisation-local start,
    //     inclusive, decision 40 → role default), never a per-staff rate (decision 97). An unpriced role — one a Venue
    //     Manager created from the app starts with a 0 default — refuses the send, 409 REQUEST_ROLE_UNPRICED (decision 39),
    //     instead of offering £0 work; the manager sets a venue rate or the role's default rate, then approves again;
    //   - every other seat: the staff role rate in force on this seat's start, else the shift's rate (Lane C), never £0.
    // The offer's estimate therefore matches what the staff member is confirmed at.
    const seatRate = await resolveSeatPayRate(manager, {
      shiftId: shift.id,
      venueId: shift.venueId,
      staffProfileId,
      jobRoleId: shift.jobRoleId,
      startsAt: time.startsAt,
      fallbackPence: shift.payRatePence,
    });
    const assignment = manager.create(ShiftAssignment, {
      organisationId: ctx.organisationId!,
      // Inherited from the parent Shift — keeps ShiftAssignment.workspaceId
      // = Shift.workspaceId true by construction.
      workspaceId: shift.workspaceId,
      shiftId: shift.id,
      staffProfileId,
      status: ShiftAssignmentStatus.OFFERED,
      payRateSnapshotPence: seatRate.payRatePence,
      assignedBy: ctx.userId,
      period: toTstzRange(time.startsAt, time.endsAt),
      breakMinutes: proposedTime?.breakMinutes ?? null,
    });
    await manager.save(assignment);
    // Caller holds the shift lock. Expand only after a valid assignment exists.
    const envelope = assignmentEnvelope(shift, [time]);
    const t = businessTables(manager);
    await manager.query(`UPDATE ${t.shift} SET starts_at=LEAST(starts_at,$2), ends_at=GREATEST(ends_at,$3),
      default_starts_at=COALESCE(default_starts_at,$4), default_ends_at=COALESCE(default_ends_at,$5) WHERE id=$1`,
      [shift.id, envelope.startsAt, envelope.endsAt, shift.defaultStartsAt ?? shift.startsAt, shift.defaultEndsAt ?? shift.endsAt]);

    const { workedMinutes } = computeWorkedMinutes({
      clockInAt: time.startsAt,
      clockOutAt: time.endsAt,
      scheduledBreakMinutes: scheduledBreak,
    });
    const estimatedPayPence = payForMinutes(seatRate.payRatePence, workedMinutes);
    const expiresAt = new Date(Date.now() + (expiresInHours ?? 48) * 60 * 60 * 1000);

    const offer = manager.create(JobOffer, {
      organisationId: ctx.organisationId!,
      // Inherited from the ShiftAssignment (itself inherited from Shift) —
      // keeps JobOffer.workspaceId = ShiftAssignment.workspaceId true by
      // construction.
      workspaceId: assignment.workspaceId,
      shiftAssignmentId: assignment.id,
      staffProfileId,
      offerBatchId: batchId,
      status: OfferStatus.PENDING,
      offerKind,
      sentAt: new Date(),
      expiresAt,
      estimatedPayPence,
      createdBy: ctx.userId,
    });
    await manager.save(offer);
    // Phase D-Q4b: arm the offer-expiry trigger AFTER this transaction commits (a rollback — of the whole send or of a
    // bulk send's savepoint — arms nothing). Ids and the committed expires_at only; never throws into this transaction.
    // An offer with no workspace is unreachable by the workspace-scoped Worker, so it gets no trigger (the scan ignores it too).
    if (offer.workspaceId) {
      this.timerTriggers?.afterCommit(manager, {
        kind: 'offer-expiry',
        organisationId: offer.organisationId,
        workspaceId: offer.workspaceId,
        subjectId: offer.id,
        dueAt: expiresAt,
      });
    }

    await this.auditService.record(manager, ctx, AuditAction.OFFER_SENT, {
      entityType: 'offer',
      entityId: offer.id,
      metadata: {
        ...(offerKind === OfferKind.STANDARD
          ? { name: shiftLabel, shiftId: shift.id, staffProfileId, offerBatchId: batchId }
          : { name: shiftLabel, shiftId: shift.id, staffProfileId, offerBatchId: batchId, offerKind }),
        // A Venue Manager's per-person role chose this seat's price (security review F2 of #364): record which role and rate.
        ...(seatRate.source === 'request_role' ? { effectiveJobRoleId: seatRate.effectiveJobRoleId, payRateSnapshotPence: seatRate.payRatePence } : {}),
      },
    });
    if (acknowledgedConflict) {
      await this.auditService.record(manager, ctx, AuditAction.OFFER_AVAILABILITY_CONFLICT_ACKNOWLEDGED, {
        entityType: 'offer',
        entityId: offer.id,
        metadata: {
          shiftId: shift.id,
          staffProfileId,
          dates: acknowledgedConflict.conflictDates.map((d) => d.date),
          weekdays: acknowledgedConflict.conflictDates.map((d) => d.weekday),
          availableDays: acknowledgedConflict.availableDays,
        },
      });
    }
    await this.notificationService.notify(manager, {
      organisationId: ctx.organisationId!,
      userId: staffProfile.userId,
      type: 'offer_sent',
      // FLAGGED wording (owner to confirm): a standby offer must never read as a booking.
      title: offerKind === OfferKind.REPLACEMENT ? 'Replacement shift offer' : offerKind === OfferKind.STANDBY ? 'Standby shift offer' : 'New shift offer',
      message: offerKind === OfferKind.STANDBY
        ? `${shiftLabel ?? 'A shift'} — standby: you will only be booked if a place becomes free and your manager confirms you.`
        : shiftLabel ?? 'You have a new shift offer.',
      relatedEntityType: 'offer',
      relatedEntityId: offer.id,
    });
    // Stage 1 proof point for the real-time outbox (REALTIME-PUBSUB-DESIGN.md) —
    // same `manager`/transaction as the assignment+offer above, so a rollback
    // (e.g. a later recipient's failure in `sendBulk`'s per-item SAVEPOINT)
    // removes this row with it. `event.id` is a freshly generated UUID, so
    // `eventKey` is naturally unique per send — no risk of colliding with a
    // retried attempt. No delivery mechanism consumes this row yet (later stage).
    await this.realtimeEventService.record(manager, {
      organisationId: ctx.organisationId!,
      workspaceId: assignment.workspaceId,
      targetUserId: staffProfile.userId,
      eventKey: `offer.sent:${offer.id}`,
      eventType: RealtimeEventType.OFFER_SENT,
      entityType: 'offer',
      entityId: offer.id,
      payload: offerKind === OfferKind.STANDARD
        ? { shiftId: shift.id, staffProfileId, offerBatchId: batchId }
        : { shiftId: shift.id, staffProfileId, offerBatchId: batchId, offerKind },
    });

    return offer;
  }

  /**
   * PHASE 4 (replacement-staff workflow) — the manager-accepting entry
   * point for a caller that ALREADY has its own open transaction and must
   * create the offer inside it, not a new one. `ReplacementRequestService.
   * approve()` uses this instead of the public `send()` so the whole
   * "claim → revalidate → create offer → advance request → audit" sequence
   * is one atomic unit, never split across separate `runInWorkspaceContext`
   * calls (which would each acquire an independent pooled connection — see
   * `TenantContextService.runInWorkspaceContext`'s own doc comment on why a
   * nested call is unsafe).
   *
   * Reuses `sendOne()` — the exact same assignment/offer creation, overlap
   * check, audit, and notification every other send path uses — verbatim,
   * never duplicated. The one thing it deliberately DOESN'T reuse is
   * `loadSendableShift()`'s `shift.createdBy !== ctx.userId` ownership gate:
   * that gate encodes "a manager may only send offers for a shift they
   * personally created," which is the right rule for the direct send
   * endpoints but not for replacement approval, where any manager with
   * `OFFER_SEND` and legitimate visibility of the request (enforced by
   * `ReplacementRequest`'s own RLS policy plus the caller's service-level
   * checks) may approve a candidate for a shift someone else created. The
   * caller is responsible for its own equivalent authorization and for
   * passing an already-validated, already-loaded `shift`.
   */
  async sendOneWithManager(
    manager: EntityManager,
    ctx: AuthContext,
    shift: Shift,
    staffProfileId: string,
    availabilityAcknowledgements: readonly AvailabilityAcknowledgement[] = [],
    expiresInHours?: number,
  ): Promise<JobOffer> {
    const shiftLabel = await this.getShiftLabel(manager, shift.id);
    const batchId = randomUUID();
    const offer = await this.sendOne(manager, ctx, shift, shiftLabel, staffProfileId, expiresInHours, batchId, availabilityAcknowledgements);
    if (shift.status === ShiftStatus.OPEN) {
      assertTransition(SHIFT_TRANSITIONS, shift.status, ShiftStatus.OFFERED);
      await manager.update(Shift, shift.id, { status: ShiftStatus.OFFERED });
    }
    return offer;
  }

  /**
   * `sendBulk` is the same underlying flow as this, just N times in one
   * batch — see `sendOne`'s doc comment. Kept as a thin wrapper so the
   * single-recipient endpoint's behaviour/return type is unchanged.
   */
  async send(ctx: AuthContext, shiftId: string, dto: SendOfferDto): Promise<JobOffer> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.OFFER_SEND);
      const shift = await this.loadSendableShift(manager, ctx, shiftId);
      const shiftLabel = await this.getShiftLabel(manager, shiftId);
      const batchId = randomUUID();

      const offer = await this.sendOne(manager, ctx, shift, shiftLabel, dto.staffProfileId, dto.expiresInHours, batchId, dto.acknowledgedAvailabilityConflicts ?? []);

      if (shift.status === ShiftStatus.OPEN) {
        assertTransition(SHIFT_TRANSITIONS, shift.status, ShiftStatus.OFFERED);
        await manager.update(Shift, shiftId, { status: ShiftStatus.OFFERED });
      }

      return offer;
    });
  }

  /**
   * One send action, 1 or 100 recipients — see `sendOne`. All recipients
   * share one transaction (so `offer_batch_id` genuinely groups one atomic
   * "send" action), but each recipient's own failure (already offered,
   * etc.) must not abort the others' — every iteration runs inside its own
   * SAVEPOINT, rolled back only on that recipient's failure, so a bad
   * recipient can't poison a batch-mate's successful insert.
   */
  async sendBulk(ctx: AuthContext, shiftId: string, dto: SendBulkOfferDto): Promise<BulkOfferResult> {
    assertNoAssignmentRoles(dto.staffAssignments);
    const resizing = dto.requiredCount !== undefined || dto.expectedRequiredCount !== undefined;
    if (resizing && dto.mode === 'replacement') throw new BadRequestException('Headcount changes cannot be combined with replacement offers.');
    if (dto.mode === 'replacement') return this.sendReplacementBulk(ctx, shiftId, dto); // re-checks offer.send itself
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.OFFER_SEND);
      if (resizing) await this.increaseHeadcountTx(manager, ctx, shiftId, dto);
      const shift = await this.loadSendableShift(manager, ctx, shiftId);
      const shiftLabel = await this.getShiftLabel(manager, shiftId);
      const batchId = randomUUID();

      const windows = new Map<string, ScheduledWindow & { breakMinutes?: number | null }>();
      for (const row of dto.staffAssignments ?? []) {
        if (!dto.staffProfileIds.includes(row.staffProfileId) || windows.has(row.staffProfileId)) throw new BadRequestException('Invalid or duplicate staff assignment.');
        windows.set(row.staffProfileId, { ...assertWindowInsideShift(shift, validateAssignmentTime(shift, { startsAt: new Date(row.startsAt), endsAt: new Date(row.endsAt) }, effectiveAssignmentBreakMinutes(row, shift))), breakMinutes: row.breakMinutes });
      }
      // Whole-batch availability pre-check BEFORE any recipient is processed: an unacknowledged conflict returns one 409
      // listing every affected recipient, and nothing is sent — never a silently thinned batch.
      const acknowledgements = dto.acknowledgedAvailabilityConflicts ?? [];
      await assertStaffAvailabilityAcknowledged(
        manager,
        dto.staffProfileIds.map((staffProfileId) => ({ staffProfileId, ...(windows.get(staffProfileId) ?? defaultAssignmentTime(shift)) })),
        acknowledgements,
      );
      const results: BulkOfferResult['results'] = [];
      for (const staffProfileId of dto.staffProfileIds) {
        await manager.query('SAVEPOINT sp_bulk_send');
        try {
          const offer = await this.sendOne(manager, ctx, shift, shiftLabel, staffProfileId, dto.expiresInHours, batchId, acknowledgements, windows.get(staffProfileId));
          results.push({ staffProfileId, ok: true, offerId: offer.id });
        } catch (error) {
          await manager.query('ROLLBACK TO SAVEPOINT sp_bulk_send');
          results.push({ staffProfileId, ok: false, message: errorMessage(error) });
        }
      }

      // Throwing rolls back the headcount change and its audit row too when no offer was sent.
      if (resizing && !results.some((r) => r.ok)) throw new ConflictException('No offers were sent; headcount was not changed. Check staff eligibility and try again.');

      if (shift.status === ShiftStatus.OPEN && results.some((r) => r.ok)) {
        assertTransition(SHIFT_TRANSITIONS, shift.status, ShiftStatus.OFFERED);
        await manager.update(Shift, shiftId, { status: ShiftStatus.OFFERED });
      }

      return { batchId, results };
    });
  }

  /**
   * Named action `sendOffersToShifts` (`POST /offers/send-to-shifts`): many shifts, each with its own recipients, in ONE
   * all-or-nothing transaction. Every offer goes through the same `sendOne` as a single send (venue-team scope, the
   * DOM-01 eligibility check incl. the confirmed-overlap read of the GiST double-booking rule, the confirmation deadline,
   * availability, the pay rate snapshot from the shift, audit, notification and realtime outbox, all in this transaction).
   *
   * Layers: route PermissionGuard(OFFER_SEND) -> OFFER_SEND re-checked here first (403 before any row is read) -> each
   * shift loaded under `loadSendableShift` (own shift only; anything else reads as "Shift not found."; published and
   * not full; row-locked in id order so two batches never deadlock) -> workspace RLS.
   *
   * All or nothing: when any row fails, nothing is sent and the 409 body (`code: BULK_OFFER_REJECTED`) lists every row
   * with `ok` and the reason, so the manager can fix the batch and resend. The whole-batch availability pre-check keeps
   * the existing contract: one 409 `STAFF_AVAILABILITY_CONFLICT` listing every affected recipient, nothing sent.
   * Each shift keeps its own `offer_batch_id` (one send action per shift, as the batch summary reads it).
   */
  async sendOffersToShifts(ctx: AuthContext, dto: SendOffersToShiftsDto): Promise<MultiShiftOfferResult> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.OFFER_SEND))) {
        throw new ForbiddenException('Sending offers is not permitted.');
      }
      // §5.5 EXPENSIVE class (bulk scheduling): 10/min per user, 30/min per organisation; 429, or 503 if the limiter is down.
      await this.expensiveLimit.admit('bulk-offer-send', { userId: ctx.userId, organisationId: ctx.organisationId! });
      const items = Array.isArray(dto?.items) ? dto.items : [];
      const shiftIds = items.map((item) => item?.shiftId);
      const total = items.reduce((sum, item) => sum + (Array.isArray(item?.staffProfileIds) ? item.staffProfileIds.length : 0), 0);
      if (items.length === 0 || items.length > MULTI_SHIFT_SEND_MAX_SHIFTS || new Set(shiftIds).size !== shiftIds.length) {
        throw new BadRequestException(`Name 1 to ${MULTI_SHIFT_SEND_MAX_SHIFTS} different shifts.`);
      }
      if (total === 0 || total > MULTI_SHIFT_SEND_MAX_OFFERS || items.some((item) => new Set(item.staffProfileIds).size !== item.staffProfileIds.length)) {
        throw new BadRequestException(`Send 1 to ${MULTI_SHIFT_SEND_MAX_OFFERS} offers, each staff member once per shift.`);
      }

      const rows = items.flatMap((item) => item.staffProfileIds.map((staffProfileId) => ({ shiftId: item.shiftId, staffProfileId })));
      const report = new Map<string, MultiShiftOfferResult['results'][number]>();
      const rowKey = (shiftId: string, staffProfileId: string) => `${shiftId}|${staffProfileId}`;
      const fail = (shiftId: string, staffProfileId: string, message: string) => report.set(rowKey(shiftId, staffProfileId), { shiftId, staffProfileId, ok: false, message });
      const rejectIfAnyFailed = () => {
        if (![...report.values()].some((r) => !r.ok)) return;
        const results = rows.map(({ shiftId, staffProfileId }) => {
          const row = report.get(rowKey(shiftId, staffProfileId));
          return { shiftId, staffProfileId, ok: false, message: row && !row.ok ? row.message! : NOT_SENT_BATCH_FAILED };
        });
        const failed = [...report.values()].filter((r) => !r.ok).length;
        throw new ConflictException({ statusCode: 409, code: BULK_OFFER_REJECTED, message: `Nothing was sent: ${failed} of ${rows.length} offers could not be sent.`, results });
      };

      // Shifts, locked in id order (a deterministic lock order: two concurrent batches never deadlock).
      const shifts = new Map<string, Shift>();
      for (const shiftId of [...shiftIds].sort()) {
        try {
          shifts.set(shiftId, await this.loadSendableShift(manager, ctx, shiftId));
        } catch (error) {
          for (const row of rows.filter((r) => r.shiftId === shiftId)) fail(row.shiftId, row.staffProfileId, this.safeRowMessage(error));
        }
      }
      rejectIfAnyFailed();

      const planned = rows.map((row) => ({ ...row, ...defaultAssignmentTime(shifts.get(row.shiftId)!) }));
      for (const clash of overlappingWithinBatch(planned)) fail(clash.shiftId, clash.staffProfileId, clash.message);
      rejectIfAnyFailed();

      const acknowledgements = dto.acknowledgedAvailabilityConflicts ?? [];
      await assertStaffAvailabilityAcknowledged(
        manager,
        planned.map(({ staffProfileId, startsAt, endsAt }) => ({ staffProfileId, startsAt, endsAt })),
        acknowledgements,
      );

      const batches: Record<string, string> = {};
      for (const shiftId of shiftIds) {
        const shift = shifts.get(shiftId)!;
        const shiftLabel = await this.getShiftLabel(manager, shiftId);
        const batchId = randomUUID();
        batches[shiftId] = batchId;
        for (const row of rows.filter((r) => r.shiftId === shiftId)) {
          // A savepoint per row only so EVERY failure can be reported; any failure still rolls the whole batch back below.
          await manager.query('SAVEPOINT sp_multi_shift_send');
          try {
            const offer = await this.sendOne(manager, ctx, shift, shiftLabel, row.staffProfileId, dto.expiresInHours, batchId, acknowledgements);
            report.set(rowKey(shiftId, row.staffProfileId), { ...row, ok: true, offerId: offer.id });
          } catch (error) {
            await manager.query('ROLLBACK TO SAVEPOINT sp_multi_shift_send');
            fail(shiftId, row.staffProfileId, this.safeRowMessage(error));
          }
        }
      }
      rejectIfAnyFailed();

      for (const shift of shifts.values()) {
        if (shift.status === ShiftStatus.OPEN) {
          assertTransition(SHIFT_TRANSITIONS, shift.status, ShiftStatus.OFFERED);
          await manager.update(Shift, shift.id, { status: ShiftStatus.OFFERED });
        }
      }
      return { batches, results: rows.map((r) => report.get(rowKey(r.shiftId, r.staffProfileId))!) };
    });
  }

  /**
   * Adds places to an existing shift as part of one send action (never an increment: an absolute `requiredCount` paired
   * with the `expectedRequiredCount` the client last saw, so a retry or a concurrent edit is a 409, not a double resize).
   * Layer 2 re-checks offer.send AND schedule.create; the shift must be the caller's own in the caller's workspace (404
   * otherwise), active, published and not yet ended. A full shift reopens to partially_filled through assertTransition.
   * Runs in the caller's transaction, so a send with no successful offer rolls the resize back.
   */
  private async increaseHeadcountTx(manager: EntityManager, ctx: AuthContext, shiftId: string, dto: SendBulkOfferDto): Promise<void> {
    if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.OFFER_SEND)) || !(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.SCHEDULE_CREATE))) {
      throw new ForbiddenException('Permission required.');
    }
    const current = await manager.findOne(Shift, { where: { id: shiftId }, lock: { mode: 'pessimistic_write' } });
    if (!current || current.organisationId !== ctx.organisationId || !ctx.workspaceId || current.workspaceId !== ctx.workspaceId || current.createdBy !== ctx.userId) {
      throw new NotFoundException('Shift not found.');
    }
    const requiredCount = dto.requiredCount;
    if (requiredCount === undefined || dto.expectedRequiredCount === undefined || !Number.isInteger(requiredCount) || requiredCount < 1 || requiredCount > 1000 || requiredCount <= current.requiredCount) {
      throw new BadRequestException('The new headcount must be greater than the current headcount.');
    }
    if (current.requiredCount !== dto.expectedRequiredCount) throw new ConflictException('Headcount changed. Reload the shift before adding staff.');
    const [{ now }] = await manager.query('SELECT clock_timestamp() AS now');
    const resizable: string[] = [ShiftStatus.OPEN, ShiftStatus.OFFERED, ShiftStatus.PARTIALLY_FILLED, ShiftStatus.FULLY_FILLED, ShiftStatus.CONFIRMED];
    if (current.archivedAt || new Date(current.endsAt).getTime() <= new Date(now).getTime() || !resizable.includes(current.status)) {
      throw new ConflictException('Only an active, published shift can accept additional places.');
    }
    const full: string[] = [ShiftStatus.FULLY_FILLED, ShiftStatus.CONFIRMED];
    const nextStatus = full.includes(current.status) ? ShiftStatus.PARTIALLY_FILLED : current.status;
    if (nextStatus !== current.status) assertTransition(SHIFT_TRANSITIONS, current.status, nextStatus);
    await manager.update(Shift, shiftId, { requiredCount, status: nextStatus });
    await this.auditService.record(manager, ctx, AuditAction.SHIFT_HEADCOUNT_INCREASED, {
      entityType: 'shift',
      entityId: shiftId,
      metadata: { previousRequiredCount: current.requiredCount, requiredCount },
    });
  }

  /**
   * A per-row reason that is safe to show: the message of an HttpException this code threw on purpose (all plain,
   * user-facing text). Anything else (a database error naming a constraint, a driver error) is logged server-side
   * with a correlation id and shown only as a generic line carrying that id, so no schema detail leaves the server.
   */
  private safeRowMessage(error: unknown): string {
    if (error instanceof HttpException) {
      const response = error.getResponse();
      const message = typeof response === 'object' && response !== null ? (response as { message?: unknown }).message : response;
      if (typeof message === 'string' && message) return message;
      if (Array.isArray(message) && typeof message[0] === 'string') return message[0];
    }
    const reference = randomUUID();
    this.logger.error(`multi-shift send: unexpected per-row error (reference ${reference}): ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    return `This offer could not be sent (reference ${reference}).`;
  }

  /**
   * Layers 2–3 for the replacement form. Permission re-checked in the service (jobs and other services call this without
   * a guard); the shift must be this manager's own (`created_by`) in the caller's own workspace — anything else is 404,
   * never 403, so a guessed id from another workspace or another manager discloses nothing. Status / time problems are
   * returned as `blockedReason` (the read model shows them; the send turns them into 409s).
   *
   * Time rule (existing rules, made explicit — FLAGGED for owner confirmation): replacements may be sent while the
   * ORIGINAL shift has not reached its scheduled end. A shift that already started is allowed (urgent replacement): the
   * replacement's own assignment window starts at the database time of sending, so it is never presented with — and its
   * estimate never includes — time before it was even asked. The generic 5-hour post-end offer window
   * (`SHIFT_ACTION_WINDOW_HOURS`) is NOT used here: replacing someone after the shift ended is meaningless.
   */
  private async loadReplacementShift(manager: EntityManager, ctx: AuthContext, shiftId: string, lock: boolean): Promise<{
    shift: Shift;
    dbNow: Date;
    blockedReason: string | null;
    window: ScheduledWindow | null;
  }> {
    if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.OFFER_SEND))) {
      throw new ForbiddenException('Permission required.');
    }
    const shift = await manager.findOne(Shift, { where: { id: shiftId }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    if (
      !shift ||
      shift.organisationId !== ctx.organisationId ||
      !ctx.workspaceId ||
      shift.workspaceId !== ctx.workspaceId ||
      shift.createdBy !== ctx.userId
    ) {
      throw new NotFoundException('Shift not found.');
    }
    const [{ now }] = await manager.query('SELECT now() AS now');
    const dbNow = new Date(now);
    const original = defaultAssignmentTime(shift);
    if (!REPLACEABLE_SHIFT_STATUSES.includes(shift.status)) {
      return { shift, dbNow, window: null, blockedReason: 'Replacement offers can only be sent for a published shift that has not finished.' };
    }
    if (dbNow.getTime() >= original.endsAt.getTime()) {
      return { shift, dbNow, window: null, blockedReason: 'This shift has ended, so no replacement offers can be sent.' };
    }
    const startsAt = new Date(Math.max(original.startsAt.getTime(), dbNow.getTime()));
    const remainingMinutes = (original.endsAt.getTime() - startsAt.getTime()) / 60_000;
    if (remainingMinutes <= shift.breakMinutes) {
      return { shift, dbNow, window: null, blockedReason: 'Too little of this shift remains to send a replacement offer.' };
    }
    return { shift, dbNow, window: { startsAt, endsAt: original.endsAt }, blockedReason: null };
  }

  /** `GET /shifts/:id/replacement-context` — the prefill and context lines for the "Send replacement offer" form. */
  async getReplacementContext(ctx: AuthContext, shiftId: string): Promise<ReplacementContext> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      const { shift, dbNow, blockedReason, window } = await this.loadReplacementShift(manager, ctx, shiftId, false);
      const vacancy = await loadShiftVacancy(manager, shift.id);
      const t = businessTables(manager);
      const [details] = await manager.query(
        `SELECT v.name AS venue_name, jr.name AS role_name FROM ${t.venue} v, ${t.job_role} jr WHERE v.id = $1 AND jr.id = $2`,
        [shift.venueId, shift.jobRoleId],
      );
      const original = defaultAssignmentTime(shift);
      return {
        shift: {
          id: shift.id,
          venueId: shift.venueId,
          jobRoleId: shift.jobRoleId,
          venueName: details?.venue_name ?? '',
          roleName: details?.role_name ?? '',
          address: shift.address ?? null,
          startsAt: original.startsAt,
          endsAt: original.endsAt,
          breakMinutes: shift.breakMinutes,
          payRatePence: shift.payRatePence,
          notes: shift.notes ?? null,
          status: shift.status,
        },
        vacancy,
        offerKind: vacancy.vacancy > 0 ? OfferKind.REPLACEMENT : OfferKind.STANDBY,
        canSend: !blockedReason,
        blockedReason,
        replacementWindow: window,
        serverNow: dbNow,
      };
    });
  }

  /**
   * The "Send replacement offer" form's submit: `POST /shifts/:id/offers/bulk` with `mode: 'replacement'`. Offers are
   * created on the ORIGINAL shift (same id — never a new shift, never a change to its venue/role/times/rate/notes),
   * through the same `sendOne` every other path uses (eligibility, duplicate/overlap, availability, audit, notification,
   * realtime outbox). Nothing is auto-assigned: each offer goes pending → staff accepts → a manager approves.
   *
   * Kind (server-decided, under the shift row lock): `replacement` while the shift has a vacant seat (a manager-confirmed
   * no-show frees one; a provisional one does not — see `occupiedSeatSql`), otherwise `standby`. More offers than
   * vacancies may be sent (as for ordinary sends); the approval-time capacity claim in `applyOfferConfirmation` is what
   * guarantees no overstaffing. Idempotent per staff member: a second send to someone already offered this shift is a
   * per-recipient failure ("already been offered"), never a second offer.
   */
  async sendReplacementBulk(ctx: AuthContext, shiftId: string, dto: SendBulkOfferDto): Promise<ReplacementOfferResult> {
    if (dto.staffAssignments?.length) {
      throw new BadRequestException('A replacement inherits the original shift times; per-staff times are not accepted.');
    }
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      const { shift, blockedReason, window } = await this.loadReplacementShift(manager, ctx, shiftId, true);
      if (blockedReason || !window) throw new ConflictException(blockedReason ?? 'Replacement offers cannot be sent for this shift.');
      const vacancy = await loadShiftVacancy(manager, shift.id);
      const offerKind = vacancy.vacancy > 0 ? OfferKind.REPLACEMENT : OfferKind.STANDBY;
      const shiftLabel = await this.getShiftLabel(manager, shift.id);
      const batchId = randomUUID();
      const proposed = { startsAt: window.startsAt, endsAt: window.endsAt, breakMinutes: null };

      const acknowledgements = dto.acknowledgedAvailabilityConflicts ?? [];
      await assertStaffAvailabilityAcknowledged(
        manager,
        dto.staffProfileIds.map((staffProfileId) => ({ staffProfileId, ...window })),
        acknowledgements,
      );
      const results: BulkOfferResult['results'] = [];
      for (const staffProfileId of dto.staffProfileIds) {
        await manager.query('SAVEPOINT sp_replacement_send');
        try {
          // Defence in depth on top of RLS: a recipient must belong to the shift's own workspace (404-shaped per row).
          const recipient = await manager.findOne(StaffProfile, { where: { id: staffProfileId } });
          if (!recipient || recipient.workspaceId !== shift.workspaceId) throw new NotFoundException('Staff member not found.');
          const offer = await this.sendOne(manager, ctx, shift, shiftLabel, staffProfileId, dto.expiresInHours, batchId, acknowledgements, proposed, offerKind);
          results.push({ staffProfileId, ok: true, offerId: offer.id });
        } catch (error) {
          await manager.query('ROLLBACK TO SAVEPOINT sp_replacement_send');
          results.push({ staffProfileId, ok: false, message: errorMessage(error) });
        }
      }

      if (shift.status === ShiftStatus.OPEN && results.some((r) => r.ok)) {
        assertTransition(SHIFT_TRANSITIONS, shift.status, ShiftStatus.OFFERED);
        await manager.update(Shift, shift.id, { status: ShiftStatus.OFFERED });
      }
      return { batchId, shiftId: shift.id, results, offerKind, vacancy };
    });
  }

  /**
   * The unified "New Shift" drawer's single action: creates the shift and
   * sends every selected staff member their offer in one transaction, no
   * separate create → publish → send-offer round trip. The shift row comes from
   * `SchedulingService.insertNewShiftTx`, the same insert `SchedulingService.create`
   * uses (scope, archive checks, rate snapshot, `shift.created` audit — SF-3), and
   * each offer from `sendOne` (this file); neither is duplicated here.
   *
   * The shift is created directly in OPEN status, skipping DRAFT — `assertTransition`
   * only guards explicit status *changes* on existing rows, never an initial
   * INSERT value, so there's nothing to satisfy here (`insertNewShiftTx` accepts
   * only DRAFT or OPEN). `requiredCount` is set to the number of
   * staff *successfully* sent an offer, corrected down after the send loop if
   * any recipient failed eligibility — never inflated by an attempt that never
   * became a real offer. If every recipient fails, the whole transaction
   * (including the shift row) rolls back rather than leaving a dangling
   * empty shift.
   */
  async createShiftAndSend(
    ctx: AuthContext,
    dto: CreateShiftAndSendDto,
  ): Promise<BulkOfferResult & { shiftId: string }> {
    assertNoAssignmentRoles(dto.staffAssignments);
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      // Layer 2: the route's PermissionGuard(OFFER_SEND), re-checked here (jobs / other services never pass the guard).
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.OFFER_SEND))) {
        throw new ForbiddenException('Sending offers is not permitted.');
      }
      // Creating the shift needs what POST /shifts needs (owner decision batch 13, 2026-11-16): schedule.create, checked
      // before any referenced id is read (403, a categorical lack — never an existence oracle).
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.SCHEDULE_CREATE))) {
        throw new ForbiddenException('Creating shifts is not permitted.');
      }
      // SF-3: the same insert as SchedulingService.create — venue AND job-role scope (404 out of scope), archived venue or
      // job role refused (409), the pay rate snapshot, and the shift.created audit row — only the initial status differs.
      const shift = await this.schedulingService.insertNewShiftTx(
        manager,
        ctx,
        {
          venueId: dto.venueId,
          jobRoleId: dto.jobRoleId,
          startsAt: dto.startsAt,
          endsAt: dto.endsAt,
          breakMinutes: dto.breakMinutes,
          requiredCount: dto.requiredCount ?? dto.staffProfileIds.length,
          payRatePence: dto.payRatePence,
          notes: dto.notes,
          address: dto.address,
        },
        ShiftStatus.OPEN,
      );

      const shiftLabel = await this.getShiftLabel(manager, shift.id);
      const batchId = randomUUID();

      // Per-recipient windows, validated exactly like sendBulk's (inside the parent shift, one row per selected recipient).
      const windows = new Map<string, ScheduledWindow & { breakMinutes?: number | null }>();
      for (const row of dto.staffAssignments ?? []) {
        if (!dto.staffProfileIds.includes(row.staffProfileId) || windows.has(row.staffProfileId)) throw new BadRequestException('Invalid or duplicate staff assignment.');
        windows.set(row.staffProfileId, { ...assertWindowInsideShift(shift, validateAssignmentTime(shift, { startsAt: new Date(row.startsAt), endsAt: new Date(row.endsAt) }, effectiveAssignmentBreakMinutes(row, shift))), breakMinutes: row.breakMinutes });
      }
      // Same whole-batch pre-check as sendBulk; a 409 here also rolls back the just-inserted shift row.
      const acknowledgements = dto.acknowledgedAvailabilityConflicts ?? [];
      await assertStaffAvailabilityAcknowledged(
        manager,
        dto.staffProfileIds.map((staffProfileId) => ({ staffProfileId, ...(windows.get(staffProfileId) ?? defaultAssignmentTime(shift)) })),
        acknowledgements,
      );
      const results: BulkOfferResult['results'] = [];
      for (const staffProfileId of dto.staffProfileIds) {
        await manager.query('SAVEPOINT sp_create_and_send');
        try {
          const offer = await this.sendOne(manager, ctx, shift, shiftLabel, staffProfileId, dto.expiresInHours, batchId, acknowledgements, windows.get(staffProfileId));
          results.push({ staffProfileId, ok: true, offerId: offer.id });
        } catch (error) {
          await manager.query('ROLLBACK TO SAVEPOINT sp_create_and_send');
          results.push({ staffProfileId, ok: false, message: errorMessage(error) });
        }
      }

      const successCount = results.filter((r) => r.ok).length;
      if (successCount === 0) {
        throwIfEveryRecipientPastDeadline(results);
        throw new ConflictException('No offer could be sent to any of the selected staff — see the errors above.');
      }

      // OPEN → OFFERED, same transition sendBulk already makes when sending
      // to a pre-existing OPEN shift — same reasoning, see sendBulk above.
      assertTransition(SHIFT_TRANSITIONS, shift.status, ShiftStatus.OFFERED);
      // Explicit staffing requirements are independent of recipient count.
      // Preserve the web drawer's legacy default when it omits this field.
      const nextStatus = dto.requiredCount === undefined && successCount < dto.staffProfileIds.length ? { requiredCount: successCount } : {};
      await manager.update(Shift, shift.id, { status: ShiftStatus.OFFERED, ...nextStatus });

      return { batchId, shiftId: shift.id, results };
    });
  }

  /**
   * The other half of the Venue-Manager-request workflow —
   * `SchedulingService.submitRequest`/`listPendingApprovals`/`declineRequest`
   * handle everything that never touches an offer; this lives here instead
   * because approving *is* "make the shift OPEN, then send offers to the
   * selected staff," the same combined shape `createShiftAndSend` already
   * has for a brand-new shift, just against an existing, already-priced/
   * scheduled one. `requiredCount` is never adjusted down here (unlike
   * `createShiftAndSend`'s legacy-default case above) — it's always the
   * Venue Manager's own explicit `staffRequired` from submission, and
   * sending fewer offers than that now is exactly the "open positions"
   * shortfall Part H's staffing view is supposed to show, not an error to
   * silently paper over.
   *
   * `createdBy` is reassigned to the approving Internal Manager here
   * (`createdBy: ctx.userId`) — from this point on the shift is a normal
   * Internal-Manager-owned shift for every existing `assertShiftOwned`-
   * gated action (cancel, further `send`/`sendBulk` for replacement staff,
   * etc.); `requestedBy` is untouched, staying the permanent record of who
   * originally asked for this.
   */
  async approveShiftRequest(
    ctx: AuthContext,
    shiftId: string,
    dto: ApproveShiftRequestDto,
  ): Promise<BulkOfferResult & { shiftId: string }> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      // SF-2 layer 2: the route's staffing_request.approve, before the shift row is read or locked.
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.STAFFING_REQUEST_APPROVE);
      const shift = await manager.findOne(Shift, { where: { id: shiftId }, lock: { mode: 'pessimistic_write' } });
      // Explicit org check alongside RLS — see SchedulingService
      // .assertShiftViewable's own comment on why a single enforcement
      // layer (RLS alone) isn't enough for this cross-user (Venue Manager
      // submits, Internal Manager approves) action.
      if (!shift || shift.organisationId !== ctx.organisationId) throw new NotFoundException('Shift not found.');
      if (shift.status !== ShiftStatus.PENDING_MANAGER_APPROVAL) {
        throw new NotFoundException('Shift not found.');
      }
      // Owner decision 39: approving opens the shift (publishes it); a request priced at £0 is refused, never opened.
      assertPayRateSet(shift.payRatePence);

      // The recipient list is re-derived from `shift_request_staff` here,
      // never taken from `dto.staffProfileIds` — the Venue Offers detail
      // drawer lets an Internal Manager add/remove staff on the pending
      // request BEFORE approving (`SchedulingService.addRequestedStaff`/
      // `removeRequestedStaff`), each persisted immediately as its own
      // action. Trusting a client-supplied list here would let a stale or
      // manipulated array re-include someone already removed (who was
      // explicitly told they were removed) or exclude someone added after
      // the client last fetched the page — the persisted table is the only
      // honest source of "who is actually still selected right now."
      const recipientRows = await manager.find(ShiftRequestStaff, { where: { shiftId } });
      const staffProfileIds = recipientRows.map((r) => r.staffProfileId);
      if (staffProfileIds.length === 0) {
        throw new ConflictException('No staff are selected on this request — add at least one before approving.');
      }

      const shiftLabel = await this.getShiftLabel(manager, shift.id);
      const batchId = randomUUID();

      const windowFor = (staffProfileId: string) => {
        const row = recipientRows.find((r) => r.staffProfileId === staffProfileId)!;
        return { startsAt: row.startsAt ?? defaultAssignmentTime(shift).startsAt, endsAt: row.endsAt ?? defaultAssignmentTime(shift).endsAt, breakMinutes: row.breakMinutes };
      };
      // Approval is the dispatch boundary for a Venue Manager request: availability is re-evaluated here against the
      // persisted recipient windows, and the APPROVER must acknowledge any conflict (the Venue Manager's acknowledgement at
      // submission is audited separately and never carries over). The approval requirement itself is unchanged.
      const acknowledgements = dto.acknowledgedAvailabilityConflicts ?? [];
      await assertStaffAvailabilityAcknowledged(
        manager,
        staffProfileIds.map((staffProfileId) => ({ staffProfileId, ...windowFor(staffProfileId) })),
        acknowledgements,
      );

      const results: BulkOfferResult['results'] = [];
      for (const staffProfileId of staffProfileIds) {
        await manager.query('SAVEPOINT sp_approve_and_send');
        try {
          // DOM-01 — employment-status/account-active/duplicate/overlap
          // eligibility is now the single canonical check inside `sendOne`
          // (`assertStaffEligibleForOffer`); this used to duplicate the
          // employment-status half of it here, separately, which is exactly
          // how it drifted out of sync with send()/sendBulk()/
          // createShiftAndSend() (which never had this check at all).
          const offer = await this.sendOne(manager, ctx, shift, shiftLabel, staffProfileId, dto.expiresInHours, batchId, acknowledgements, windowFor(staffProfileId));
          results.push({ staffProfileId, ok: true, offerId: offer.id });
        } catch (error) {
          await manager.query('ROLLBACK TO SAVEPOINT sp_approve_and_send');
          results.push({ staffProfileId, ok: false, message: errorMessage(error), ...errorCode(error) });
        }
      }

      const successCount = results.filter((r) => r.ok).length;
      if (successCount === 0) {
        throwIfEveryRecipientPastDeadline(results);
        throw new ConflictException('No offer could be sent to any of the selected staff — see the errors above.');
      }

      assertTransition(SHIFT_TRANSITIONS, shift.status, ShiftStatus.OPEN);
      await manager.update(Shift, shift.id, {
        status: ShiftStatus.OPEN,
        approvedAt: new Date(),
        approvedBy: ctx.userId,
        createdBy: ctx.userId,
      });
      assertTransition(SHIFT_TRANSITIONS, ShiftStatus.OPEN, ShiftStatus.OFFERED);
      await manager.update(Shift, shift.id, { status: ShiftStatus.OFFERED });

      await this.auditService.record(manager, ctx, AuditAction.SHIFT_REQUEST_APPROVED, {
        entityType: 'shift',
        entityId: shift.id,
        metadata: { offerBatchId: batchId, sentTo: successCount, requested: staffProfileIds.length },
      });

      if (shift.requestedBy) {
        await this.notificationService.notify(manager, {
          organisationId: ctx.organisationId!,
          userId: shift.requestedBy,
          type: 'shift_request_approved',
          title: 'Shift request approved',
          message: shiftLabel ? `Your request for ${shiftLabel} was approved and offers are being sent.` : 'Your shift request was approved.',
          relatedEntityType: 'shift',
          relatedEntityId: shift.id,
        });
      }
      // C1b realtime (same transaction): shift_request.approved → requester, new owner, venue managers, and every other
      // approver (their pending-approval list just lost this row).
      await this.realtimeEventService.recordForRecipients(manager, {
        organisationId: ctx.organisationId!, eventKey: `shift_request.approved:${shift.id}`, eventType: RealtimeEventType.SHIFT_REQUEST_APPROVED, entityType: 'shift', entityId: shift.id,
      }, async (m) => [...(await shiftAudience(m, shift.id)), ...(await approverAudience(m, ctx.organisationId!))]);

      return { batchId, shiftId: shift.id, results };
    });
  }

  /**
   * Transactional individual booking cancellation. Caller owns and locks the shift. Returns 'expired' (BUG-005) when the
   * offer was still pending past its `expires_at`: the expiry was claimed in the caller's transaction instead of a
   * withdrawal, and the caller must let that transaction COMMIT before it answers 409 (`OFFER_EXPIRED_MESSAGE`).
   */
  async cancelBookingWithManager(manager: EntityManager, ctx: AuthContext, shift: Shift, offerId: string, reason?: string): Promise<'cancelled' | 'expired'> {
    const offer = await manager.findOne(JobOffer, { where: { id: offerId }, lock: { mode: 'pessimistic_write' } });
    if (!offer) throw new NotFoundException('Offer not found.');
    this.assertOfferOwned(ctx, offer);
    const assignment = await manager.findOne(ShiftAssignment, { where: { id: offer.shiftAssignmentId }, lock: { mode: 'pessimistic_write' } });
    if (!assignment || assignment.shiftId !== shift.id) throw new NotFoundException('Offer not found.');
    const [clock] = await manager.query('SELECT clock_timestamp() AS now');
    const t = businessTables(manager);
    const attendance = await manager.query(`SELECT 1 FROM ${t.attendance} WHERE shift_assignment_id=$1`, [assignment.id]);
    if (!canCancelVenueOffer({ startsAt: shift.startsAt, serverNow: new Date(clock.now), shiftStatus: shift.status, assignmentStatus: assignment.status, offerStatus: offer.status, hasAttendance: attendance.length > 0 })) {
      throw new ConflictException('This booking cannot be cancelled. Cancellation closes 15 minutes before the shift starts.');
    }
    const staff = await manager.findOne(StaffProfile, { where: { id: offer.staffProfileId } });
    if (!staff || staff.createdBy !== ctx.userId || staff.workspaceId !== ctx.workspaceId) throw new NotFoundException('Staff not found.');
    // BUG-005: a pending offer already past its expiry is expired, never withdrawn (shift and offer are locked above).
    if (await this.expireIfPastExpiry(manager, ctx, offer, assignment.assignedBy ?? null, 'cancel')) return 'expired';
    const nextAssignment = offer.status === OfferStatus.PENDING ? ShiftAssignmentStatus.WITHDRAWN : ShiftAssignmentStatus.CANCELLED;
    assertTransition(SHIFT_ASSIGNMENT_TRANSITIONS, assignment.status, nextAssignment);
    if (offer.status === OfferStatus.PENDING) {
      assertTransition(OFFER_TRANSITIONS, offer.status, OfferStatus.WITHDRAWN);
      await manager.update(JobOffer, offer.id, { status: OfferStatus.WITHDRAWN, respondedAt: new Date(clock.now) });
    } else if (offer.status === OfferStatus.STAFF_ACCEPTED) {
      assertTransition(OFFER_TRANSITIONS, offer.status, OfferStatus.MANAGER_REJECTED);
      await manager.update(JobOffer, offer.id, { status: OfferStatus.MANAGER_REJECTED, managerRejectedAt: new Date(clock.now), rejectedBy: ctx.userId, rejectionReason: reason });
    }
    await manager.update(ShiftAssignment, assignment.id, { status: nextAssignment });
    if (assignment.status === ShiftAssignmentStatus.CONFIRMED) {
      const filledCount = Math.max(0, shift.filledCount - 1);
      const next = filledCount ? ShiftStatus.PARTIALLY_FILLED : ShiftStatus.OFFERED;
      if (next !== shift.status) assertTransition(SHIFT_TRANSITIONS, shift.status, next);
      await manager.update(Shift, shift.id, { filledCount, status: next });
    }
    if (reason?.trim()) {
      const label = await this.getShiftLabel(manager, shift.id);
      await this.userNotes.add(manager, ctx, staff.userId, `Offer cancelled - ${label ?? 'Venue shift'}\n${shift.startsAt.toISOString()}\n\n${reason.trim()}`);
    }
    await this.auditService.record(manager, ctx, AuditAction.OFFER_WITHDRAWN, {
      entityType: 'offer', entityId: offer.id,
      metadata: { source: 'manager_pipeline_cancellation', shiftId: shift.id, reason: reason?.trim() || null, assignmentStatus: nextAssignment },
    });
    await this.notificationService.notify(manager, { organisationId: ctx.organisationId!, userId: staff.userId,
      type: 'shift_cancelled', title: 'Offer cancelled', message: reason?.trim() || 'Your booking has been cancelled by your manager.', relatedEntityType: 'offer', relatedEntityId: offer.id });
    // C1b realtime (same transaction): the offer went to MANAGER_REJECTED (accepted, unconfirmed) or WITHDRAWN (pending,
    // or a confirmed booking called off — audited as OFFER_WITHDRAWN). Recipients: staff, sender, shift owner, venue managers.
    const cancelledAs = offer.status === OfferStatus.STAFF_ACCEPTED ? RealtimeEventType.OFFER_REJECTED : RealtimeEventType.OFFER_WITHDRAWN;
    await this.realtimeEventService.recordForRecipients(manager, {
      organisationId: ctx.organisationId!, eventKey: `${cancelledAs}:${offer.id}`, eventType: cancelledAs, entityType: 'offer', entityId: offer.id, payload: { shiftId: shift.id },
    }, (m) => offerAudience(m, offer.id));
    return 'cancelled';
  }

  /**
   * BUG-005 (#431 Q2, owner decision 2026-12-19). A still-`pending` offer whose `expires_at` has passed by database time
   * is EXPIRED at action time — never recorded as declined, withdrawn or cancelled. Called inside the action's own
   * transaction, after its ownership checks and its shift row lock, immediately before its own write. The transition is
   * checked by `assertTransition` and claimed by the one canonical `claimExpiredOffer` (CAS `status = 'pending' AND
   * expires_at <= now()`, unchanged): `now()` is the transaction's start, so "not expired here" holds for the action's own
   * write in the same transaction, and the Worker's expiry waits on the shift lock taken first. True when this call claimed
   * the expiry (audit `OFFER_EXPIRED`, sender notified, realtime `offer.expired`): the caller must then RETURN so the
   * transaction commits, and answer 409 only afterwards — throwing inside would roll the expiry back.
   */
  private async expireIfPastExpiry(
    manager: EntityManager,
    ctx: AuthContext,
    offer: JobOffer,
    assignedBy: string | null,
    attemptedAction: 'decline' | 'withdraw' | 'cancel',
  ): Promise<boolean> {
    if (offer.status !== OfferStatus.PENDING) return false;
    assertTransition(OFFER_TRANSITIONS, offer.status, OfferStatus.EXPIRED);
    const expired = await claimExpiredOffer(manager, offer.id);
    if (!expired) return false;
    await this.recordOfferExpiry(manager, ctx, expired, assignedBy, { attemptedAction });
    return true;
  }

  /** The side effects of a lazy (action-time) expiry claim: one copy for accept, decline, withdraw and cancel. */
  private async recordOfferExpiry(manager: EntityManager, ctx: AuthContext, offer: JobOffer, assignedBy: string | null, extraMetadata: Record<string, unknown> = {}): Promise<void> {
    await this.auditService.record(manager, ctx, AuditAction.OFFER_EXPIRED, {
      entityType: 'offer',
      entityId: offer.id,
      metadata: { offerBatchId: offer.offerBatchId, ...extraMetadata },
    });
    if (assignedBy) {
      await this.notificationService.notify(manager, {
        organisationId: ctx.organisationId!,
        userId: assignedBy,
        type: 'offer_expired',
        title: 'Offer expired',
        message: 'A shift offer expired before the staff member responded.',
        relatedEntityType: 'offer',
        relatedEntityId: offer.id,
      });
    }
    // C1b realtime (same transaction as the expiry claim): offer.expired → staff, sender, shift owner, venue managers.
    await this.realtimeEventService.recordForRecipients(manager, {
      organisationId: ctx.organisationId!, eventKey: `offer.expired:${offer.id}`, eventType: RealtimeEventType.OFFER_EXPIRED, entityType: 'offer', entityId: offer.id,
    }, (m) => offerAudience(m, offer.id));
  }

  async withdraw(ctx: AuthContext, offerId: string): Promise<JobOffer> {
    const result = await this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.OFFER_WITHDRAW);
      const offer = await manager.findOne(JobOffer, { where: { id: offerId } });
      if (!offer) throw new NotFoundException('Offer not found.');
      this.assertOfferOwned(ctx, offer);
      assertTransition(OFFER_TRANSITIONS, offer.status, OfferStatus.WITHDRAWN);

      const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: offer.shiftAssignmentId });
      assertTransition(SHIFT_ASSIGNMENT_TRANSITIONS, assignment.status, ShiftAssignmentStatus.WITHDRAWN);
      // Shift row lock before the offer claim (shift → offer → assignment, as confirm and accept) — for the roll-up below.
      await lockShiftRow(manager, ctx.organisationId!, assignment.shiftId);
      // BUG-005: past its expiry it is expired, not withdrawn — returned (committed) here, the 409 is thrown below.
      if (await this.expireIfPastExpiry(manager, ctx, offer, assignment.assignedBy ?? null, 'withdraw')) return { expired: true as const };

      // WHERE status = :priorStatus (the status we just read and validated
      // via assertTransition) — a concurrent duplicate request (double-tap,
      // network retry) gets zero affected rows and a clean 409 instead of
      // silently re-applying the same transition twice.
      const t = businessTables(manager);
      const [, withdrawnCount] = (await manager.query(
        `UPDATE ${t.job_offer} SET status = $1, responded_at = $2 WHERE id = $3 AND status = $4`,
        [OfferStatus.WITHDRAWN, new Date(), offer.id, offer.status],
      )) as [unknown, number];
      if (withdrawnCount === 0) {
        throw new ConflictException('This offer was already responded to — please refresh and try again.');
      }
      await manager.update(ShiftAssignment, assignment.id, { status: ShiftAssignmentStatus.WITHDRAWN });
      // A pending offer is an open seat: withdrawing the last one on a running shift completes it (the clock-out roll-up).
      await completeShiftIfSettled(manager, ctx.organisationId!, assignment.shiftId);

      await this.auditService.record(manager, ctx, AuditAction.OFFER_WITHDRAWN, {
        entityType: 'offer',
        entityId: offer.id,
        metadata: { offerBatchId: offer.offerBatchId },
      });
      // C1b realtime (same transaction): offer.withdrawn → staff, sender, shift owner, venue managers. Ids only.
      await this.realtimeEventService.recordForRecipients(manager, {
        organisationId: ctx.organisationId!, eventKey: `offer.withdrawn:${offer.id}`, eventType: RealtimeEventType.OFFER_WITHDRAWN, entityType: 'offer', entityId: offer.id, payload: { shiftId: assignment.shiftId },
      }, (m) => offerAudience(m, offer.id));

      return { expired: false as const, offer: await manager.findOneByOrFail(JobOffer, { id: offer.id }) };
    });
    if (result.expired) throw new ConflictException(OFFER_EXPIRED_MESSAGE);
    return result.offer;
  }

  /**
   * Step 1 of 2 (CLAUDE.md two-step confirmation flow): staff accepting an
   * offer only reserves it for manager review. It does NOT claim a shift
   * seat, does NOT touch `shift.filled_count`, and does NOT satisfy the
   * GiST no-double-booking constraint (that only fires on `confirmed`).
   * The only way to reach `MANAGER_CONFIRMED` is `confirmOne()` below —
   * there is no transition from PENDING or STAFF_ACCEPTED straight to
   * MANAGER_CONFIRMED in `OFFER_TRANSITIONS`, so this is enforced by the
   * state machine itself, not just by which endpoints exist.
   */
  async staffAccept(ctx: AuthContext, offerId: string): Promise<JobOffer> {
    const claim = await this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      // SF-2 layer 2: offer.respond first; a refusal here ends the call, so the lazy-expiry transaction below never runs.
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.OFFER_RESPOND);
      const staffProfile = await manager.findOne(StaffProfile, { where: { userId: ctx.userId } });
      if (!staffProfile) throw new NotFoundException('Offer not found.');

      const offer = await manager.findOne(JobOffer, {
        where: { id: offerId, staffProfileId: staffProfile.id },
      });
      if (!offer) throw new NotFoundException('Offer not found.');

      // Fails fast, with the existing clean error, for a status that could
      // never legitimately reach STAFF_ACCEPTED regardless of timing
      // (declined/withdrawn/already-accepted/etc). Deliberately NOT the
      // authority on whether a PENDING offer has expired — this is a
      // possibly-stale in-memory read; PHASE 6's atomic claim below, against
      // real DB time, is what actually decides that.
      assertTransition(OFFER_TRANSITIONS, offer.status, OfferStatus.STAFF_ACCEPTED);

      const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: offer.shiftAssignmentId });
      assertTransition(SHIFT_ASSIGNMENT_TRANSITIONS, assignment.status, ShiftAssignmentStatus.STAFF_ACCEPTED);

      // PHASE 5 (§4) — lock + reload the shift BEFORE claiming the offer.
      // Without this, a shift cancelled between send and accept let the
      // accept through anyway:
      // this method never previously re-checked `shift.status` at all, only
      // `offer.status`/`assignment.status`. `pessimistic_write` serialises
      // this against `SchedulingService.cancel()`'s own row-level UPDATE on
      // the exact same shift row — whichever commits first, the other sees
      // the fresh, post-commit state.
      const shift = await manager.findOne(Shift, { where: { id: assignment.shiftId }, lock: { mode: 'pessimistic_write' } });
      if (!shift || shift.status === ShiftStatus.CANCELLED) {
        throw new ConflictException('This shift has been cancelled and can no longer be accepted.');
      }
      await assertShiftActionWindowOpen(manager, shift.id, 'accept');

      // Owner rule 2026-11-06: an acceptance ALWAYS ends at STAFF_ACCEPTED and waits for an explicit Internal Manager
      // confirmation — including on a shift born from a Venue Manager request (the previous auto-confirm of those was
      // removed). Nothing in this method can confirm.
      //
      // PHASE 6 — ONE atomic claim: still PENDING, not yet past its expiry (`now()`), and — owner decision Q2 — strictly
      // before its manager-confirmation deadline (`clock_timestamp() < confirmationDeadlineSql`), all by REAL DB time,
      // never Node's `Date.now()` or any client-supplied time. This is the accept-vs-expire mutual-exclusion boundary:
      // whichever of this UPDATE or the worker's own `claimExpiredOffer` reaches this row's lock first wins. A concurrent
      // double-accept (double-tap, retry, a second device) hits the same guard — zero affected rows, clean 409. The
      // deadline comes back from the same statement, so the pointer and timer below are armed with the database's own
      // instant.
      const now = new Date();
      const deadlineSql = confirmationDeadlineSql('o', 'sa', 's');
      const t = businessTables(manager);
      const [claimedRows] = (await manager.query(
        // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
        `UPDATE ${t.job_offer} o
           SET status = $1, responded_at = $2, staff_accepted_at = $2
           FROM ${t.shift_assignment} sa JOIN ${t.shift} s ON s.id = sa.shift_id
           WHERE o.id = $3 AND o.status = $4 AND o.expires_at > now()
             AND sa.id = o.shift_assignment_id
             AND clock_timestamp() < ${deadlineSql}
           RETURNING o.id, ${deadlineSql} AS deadline_at`,
        [OfferStatus.STAFF_ACCEPTED, now, offer.id, OfferStatus.PENDING],
      )) as [Array<{ id: string; deadline_at: Date }>, number];

      // An offer with no workspace is unreachable by the workspace-scoped worker either way, so it gets no pointer (and the accept is not refused).
      // Every kind gets a pointer now (standby included): the Worker WITHDRAWS at the deadline, it never confirms.
      if (claimedRows.length > 0 && offer.workspaceId) {
        const deadlineAt = new Date(claimedRows[0].deadline_at);
        // Schedule the deadline pointer in this same transaction, so the discovery record commits or rolls back with the
        // acceptance. `job_type` 'manager_confirmation_timeout' is reused (no migration); it now means "manager-
        // confirmation deadline".
        await schedulePointer(manager, {
          organisationId: offer.organisationId,
          workspaceId: offer.workspaceId,
          jobType: 'manager_confirmation_timeout',
          subjectType: 'job_offer',
          subjectId: offer.id,
          dueAt: deadlineAt,
        });
        // Phase D-Q4b: WAKE the Worker's deadline cycle at the deadline, after this transaction commits. The pointer above
        // stays the authority; the Worker re-reads the offer and recomputes the deadline itself. Never throws into this transaction.
        this.timerTriggers?.afterCommit(manager, {
          kind: 'manager-confirmation',
          organisationId: offer.organisationId,
          workspaceId: offer.workspaceId,
          subjectId: offer.id,
          dueAt: deadlineAt,
        });
      }

      if (claimedRows.length === 0) {
        // Deliberately does NOT attempt the expiry claim here. This whole
        // callback runs inside `runInTenantContext`'s `dataSource.transaction()`
        // — if it throws (as every branch below eventually does, to report
        // the failed accept to the caller), TypeORM rolls back EVERYTHING
        // this transaction wrote, including a `claimExpiredOffer` call made
        // moments earlier in the same transaction. An earlier version of this
        // method claimed the expiry, audited it, and then threw — which
        // silently discarded that exact claim and audit row every time,
        // leaving the offer stuck at PENDING in the database even though the
        // caller correctly saw "this offer has expired." The real claim
        // happens below, AFTER this transaction has returned (committed),
        // in its own separate transaction that does not end in a throw.
        // Q2: a still-pending, unexpired offer whose deadline has passed is refused with the coded 409 and left exactly
        // as it is (pending until its own expires_at). Read-only here, so throwing loses nothing.
        const [late] = await manager.query<Array<{ past_deadline: boolean; offer_kind: string | null }>>(
          // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
          `SELECT (o.status = 'pending' AND o.expires_at > now() AND clock_timestamp() >= ${deadlineSql}) AS past_deadline, o.offer_kind
             FROM ${t.job_offer} o JOIN ${t.shift_assignment} sa ON sa.id = o.shift_assignment_id JOIN ${t.shift} s ON s.id = sa.shift_id
            WHERE o.id = $1`,
          [offer.id],
        );
        if (late?.past_deadline) {
          const message = (late.offer_kind ?? OfferKind.STANDARD) === OfferKind.STANDARD ? CONFIRMATION_DEADLINE_MESSAGES.ACCEPT : CONFIRMATION_DEADLINE_MESSAGES.ACCEPT_REPLACEMENT;
          throw new ConflictException({ statusCode: 409, code: CONFIRMATION_DEADLINE_PASSED, message });
        }
        return { outcome: 'not-claimed' as const, assignmentAssignedBy: assignment.assignedBy };
      }
      await manager.update(ShiftAssignment, assignment.id, { status: ShiftAssignmentStatus.STAFF_ACCEPTED });

      await this.auditService.record(manager, ctx, AuditAction.OFFER_ACCEPTED, {
        entityType: 'offer',
        entityId: offer.id,
        metadata: { offerBatchId: offer.offerBatchId },
      });
      // The sender is always told: every acceptance now awaits their confirmation (Venue-Manager-requested shifts too).
      if (assignment.assignedBy) {
        await this.notificationService.notify(manager, {
          organisationId: ctx.organisationId!,
          userId: assignment.assignedBy,
          type: 'offer_accepted',
          title: offer.offerKind === OfferKind.STANDBY ? 'Standby offer accepted' : 'Offer accepted',
          message: offer.offerKind === OfferKind.STANDBY
            ? 'A staff member accepted a standby offer. They can only be confirmed if a place on the shift becomes free.'
            : 'A staff member accepted a shift offer and is awaiting your confirmation.',
          relatedEntityType: 'offer',
          relatedEntityId: offer.id,
        });
        // Stage 4 — same real-time outbox pattern as `sendOne()`'s own `offer.sent` write: same
        // transaction, same recipient (`assignment.assignedBy`, the manager) the notify() call
        // above already targets — never a second, diverging notion of who should be told.
        await this.realtimeEventService.record(manager, {
          organisationId: ctx.organisationId!,
          workspaceId: offer.workspaceId,
          targetUserId: assignment.assignedBy,
          eventKey: `offer.accepted:${offer.id}`,
          eventType: RealtimeEventType.OFFER_ACCEPTED,
          entityType: 'offer',
          entityId: offer.id,
        });
      }

      return { outcome: 'accepted' as const, offer: await manager.findOneByOrFail(JobOffer, { id: offer.id }) };
    });

    if (claim.outcome === 'accepted') return claim.offer;

    // Not claimed as accepted — resolve WHY in a fresh transaction. Either
    // this is genuinely expired by real DB time and nobody has claimed that
    // transition yet (claim it ourselves via the SAME shared, canonical
    // function the worker uses — never a second, diverging expiry
    // implementation, per Phase 6's "one canonical transition layer"
    // requirement), or something else already resolved this offer (another
    // device's accept, a decline, a manager's withdraw). This transaction
    // does not throw on a successful claim, so a genuine expiry here
    // actually commits.
    const expiredOffer = await this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      const offer = await claimExpiredOffer(manager, offerId);
      if (offer) await this.recordOfferExpiry(manager, ctx, offer, claim.assignmentAssignedBy ?? null);
      return offer;
    });
    if (expiredOffer) {
      throw new ConflictException(OFFER_EXPIRED_MESSAGE);
    }
    const current = await this.tenantContext.runInWorkspaceContext(ctx, (manager) => manager.findOneByOrFail(JobOffer, { id: offerId }));
    if (current.status === OfferStatus.EXPIRED) {
      throw new ConflictException(OFFER_EXPIRED_MESSAGE);
    }
    throw new ConflictException('This offer was already responded to — please refresh and try again.');
  }

  async decline(ctx: AuthContext, offerId: string, dto: DeclineOfferDto): Promise<JobOffer> {
    const result = await this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.OFFER_RESPOND);
      const staffProfile = await manager.findOne(StaffProfile, { where: { userId: ctx.userId } });
      if (!staffProfile) throw new NotFoundException('Offer not found.');

      const offer = await manager.findOne(JobOffer, {
        where: { id: offerId, staffProfileId: staffProfile.id },
      });
      if (!offer) throw new NotFoundException('Offer not found.');
      assertTransition(OFFER_TRANSITIONS, offer.status, OfferStatus.DECLINED);

      const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: offer.shiftAssignmentId });
      assertTransition(SHIFT_ASSIGNMENT_TRANSITIONS, assignment.status, ShiftAssignmentStatus.DECLINED);
      // Shift row lock before the offer claim (shift → offer → assignment, as confirm and accept) — for the roll-up below.
      await lockShiftRow(manager, ctx.organisationId!, assignment.shiftId);
      // BUG-005: past its expiry it is expired, not declined — returned (committed) here, the 409 is thrown below.
      if (await this.expireIfPastExpiry(manager, ctx, offer, assignment.assignedBy ?? null, 'decline')) return { expired: true as const };

      // WHERE status = :priorStatus — see staffAccept's identical guard.
      const t = businessTables(manager);
      const [, declinedCount] = (await manager.query(
        `UPDATE ${t.job_offer} SET status = $1, responded_at = $2, decline_reason = $3 WHERE id = $4 AND status = $5`,
        [OfferStatus.DECLINED, new Date(), dto.reason, offer.id, offer.status],
      )) as [unknown, number];
      if (declinedCount === 0) {
        throw new ConflictException('This offer was already responded to — please refresh and try again.');
      }
      await manager.update(ShiftAssignment, assignment.id, { status: ShiftAssignmentStatus.DECLINED });
      // A pending offer is an open seat: declining the last one on a running shift completes it (the clock-out roll-up).
      await completeShiftIfSettled(manager, ctx.organisationId!, assignment.shiftId);

      await this.auditService.record(manager, ctx, AuditAction.OFFER_DECLINED, {
        entityType: 'offer',
        entityId: offer.id,
        metadata: { offerBatchId: offer.offerBatchId, reason: dto.reason },
      });
      if (assignment.assignedBy) {
        await this.notificationService.notify(manager, {
          organisationId: ctx.organisationId!,
          userId: assignment.assignedBy,
          type: 'offer_declined',
          title: 'Offer declined',
          message: 'A staff member declined a shift offer.',
          relatedEntityType: 'offer',
          relatedEntityId: offer.id,
        });
      }
      // C1b realtime (same transaction): offer.declined → staff (own other devices), sender, shift owner, venue managers.
      await this.realtimeEventService.recordForRecipients(manager, {
        organisationId: ctx.organisationId!, eventKey: `offer.declined:${offer.id}`, eventType: RealtimeEventType.OFFER_DECLINED, entityType: 'offer', entityId: offer.id, payload: { shiftId: assignment.shiftId },
      }, (m) => offerAudience(m, offer.id));

      return { expired: false as const, offer: await manager.findOneByOrFail(JobOffer, { id: offer.id }) };
    });
    if (result.expired) throw new ConflictException(OFFER_EXPIRED_MESSAGE);
    return result.offer;
  }

  /**
   * Step 2 of 2: only a manager can reach this, only from STAFF_ACCEPTED
   * (enforced by `assertTransition`, not just by who can call the
   * endpoint — see `OfferController`'s `OFFER_CONFIRM` guard for the
   * authorisation half). This is where the last-seat race
   * (rab-workforce-architecture.md §8.4) actually resolves: the atomic
   * `UPDATE ... WHERE filled_count < required_count` is the lock. Whoever's
   * UPDATE returns a row wins the seat; everyone else gets zero rows back
   * and a clean `SHIFT_FULL`, never a duplicate booking. `confirmAll` calls
   * this once per batch recipient inside its own SAVEPOINT, so one
   * recipient losing the race doesn't abort a batch-mate's successful
   * confirm.
   *
   * The offer's own status is claimed atomically FIRST (`WHERE status =
   * :priorStatus`), before the filled_count claim below — without this, two
   * concurrent confirms of the SAME offer (double-click, network retry)
   * both pass the in-memory `assertTransition` check (neither has committed
   * yet), then both reach the filled_count UPDATE: the first's row lock
   * blocks the second until it commits, and under READ COMMITTED the
   * second's UPDATE then re-evaluates against the now-committed row and
   * can ALSO succeed if capacity allows — incrementing filled_count twice
   * for one real confirmation. Claiming the offer's status first closes
   * that window: only one caller can ever win the `WHERE status =
   * STAFF_ACCEPTED` guard, so only one caller ever reaches the capacity
   * claim for this offer.
   */
  private async confirmOne(manager: EntityManager, ctx: AuthContext, offerId: string): Promise<JobOffer> {
    const offer = await manager.findOne(JobOffer, { where: { id: offerId } });
    if (!offer) throw new NotFoundException('Offer not found.');
    this.assertOfferOwned(ctx, offer);
    const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: offer.shiftAssignmentId });
    return applyOfferConfirmation(manager, this.auditService, this.notificationService, this.realtimeEventService, ctx, offer, assignment, ctx.userId);
  }

  async managerConfirm(ctx: AuthContext, offerId: string): Promise<JobOffer> {
    try {
      return await this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
        // SF-2 layer 2: the route's offer.confirm. A refusal is a ForbiddenException, so the deadline withdrawal below never runs.
        await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.OFFER_CONFIRM);
        return this.confirmOne(manager, ctx, offerId);
      });
    } catch (error) {
      if (error instanceof ConfirmationDeadlinePassedException) await this.withdrawPastDeadline(ctx, [error.offerId]);
      throw error;
    }
  }

  /**
   * The API's lazy half of the deadline rule (like `staffAccept`'s lazy expiry): after a confirm was refused because the
   * deadline passed, withdraw the acceptance in a SECOND transaction that commits, so the state, audit and notifications
   * land even if the Worker is down. The shared CAS makes this idempotent with the Worker (only one side ever wins). Runs
   * only for offers the caller already proved they own (the refused confirm checked ownership first). Never masks the
   * caller's 409: a failure here is swallowed and left to the Worker.
   */
  private async withdrawPastDeadline(ctx: AuthContext, offerIds: string[]): Promise<void> {
    if (offerIds.length === 0) return;
    try {
      await this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
        for (const offerId of offerIds) {
          await withdrawUnconfirmedOffer(
            manager,
            { auditService: this.auditService, notificationService: this.notificationService, realtimeEventService: this.realtimeEventService },
            ctx.organisationId!,
            offerId,
            'api_confirm',
          );
        }
      });
    } catch {
      // The Worker's pointer / backstop scan withdraws it within a minute; the caller still gets the 409.
    }
  }

  /**
   * "Confirm All Accepted" — every `STAFF_ACCEPTED` offer in one batch,
   * one manager action. Each recipient runs inside its own SAVEPOINT (see
   * `confirmOne`'s doc comment) so one recipient losing the last-seat race
   * doesn't roll back a batch-mate's already-successful confirm.
   */
  async confirmAll(ctx: AuthContext, batchId: string): Promise<BulkOfferResult> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.OFFER_CONFIRM);
      const offers = await manager.find(JobOffer, { where: { offerBatchId: batchId } });
      if (offers.length === 0) throw new NotFoundException('Offer batch not found.');

      const toConfirm = offers.filter((o) => o.status === OfferStatus.STAFF_ACCEPTED);
      const results: BulkOfferResult['results'] = [];
      const pastDeadline: string[] = [];
      for (const offer of toConfirm) {
        await manager.query('SAVEPOINT sp_bulk_confirm');
        try {
          const confirmed = await this.confirmOne(manager, ctx, offer.id);
          results.push({ staffProfileId: offer.staffProfileId, ok: true, offerId: confirmed.id });
        } catch (error) {
          await manager.query('ROLLBACK TO SAVEPOINT sp_bulk_confirm');
          if (error instanceof ConfirmationDeadlinePassedException) pastDeadline.push(error.offerId);
          results.push({ staffProfileId: offer.staffProfileId, ok: false, message: errorMessage(error) });
        }
      }

      return { batchId, results, pastDeadline };
    }).then(async ({ batchId: id, results, pastDeadline }) => {
      await this.withdrawPastDeadline(ctx, pastDeadline);
      return { batchId: id, results };
    });
  }

  /** Batch summary for `BatchOfferDrawer` — one shift, N recipients, counted by status. RLS scopes the org filter. */
  async getBatch(ctx: AuthContext, batchId: string): Promise<OfferBatchSummary> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.SCHEDULE_VIEW);
      const t = businessTables(manager);
      // sql-injection-reviewed: interpolates a module-level SQL constant / constant fragment; every request value is a bound $n parameter.
      const rows = await manager.query(`${offerSummarySelect(manager)} WHERE o.offer_batch_id = $1 ORDER BY u.first_name`, [
        batchId,
      ]);
      if (rows.length === 0) throw new NotFoundException('Offer batch not found.');

      // A batch shares one sender — every row was stamped with the same
      // ctx.userId in the same send() call — so checking one row's
      // ownership speaks for the whole batch.
      const [sample] = await manager.query(`SELECT created_by FROM ${t.job_offer} WHERE offer_batch_id = $1 LIMIT 1`, [
        batchId,
      ]);
      const isOwner = sample?.created_by === ctx.userId;
      if (!isOwner) {
        throw new NotFoundException('Offer batch not found.');
      }

      const recipients = rows.map((r: Record<string, unknown>) => toOfferSummary(r, { kind: 'manager', viewerUserId: ctx.userId }));
      const counts: Record<string, number> = {};
      for (const r of recipients) counts[r.status] = (counts[r.status] ?? 0) + 1;

      const first = recipients[0]!;
      return {
        batchId,
        shift: {
          id: first.shiftId,
          startsAt: first.startsAt,
          endsAt: first.endsAt,
          venueName: first.venueName,
          roleName: first.roleName,
        },
        counts,
        recipients,
      };
    });
  }

  /** The manager's alternative to confirming: decline the staff member's acceptance. Never claims a seat, so no capacity bookkeeping to undo. */
  async managerReject(ctx: AuthContext, offerId: string, dto: RejectOfferDto): Promise<JobOffer> {
    return this.tenantContext.runInWorkspaceContext(ctx, async (manager) => {
      await this.permissions.assertPermissionTx(manager, ctx, PermissionFlag.OFFER_CONFIRM);
      const offer = await manager.findOne(JobOffer, { where: { id: offerId } });
      if (!offer) throw new NotFoundException('Offer not found.');
      this.assertOfferOwned(ctx, offer);
      // Owner rule 2026-11-06: an acceptance already withdrawn at its deadline cannot be rejected again — the coded 409,
      // nothing changes. Past the deadline but not yet withdrawn, a manual reject is still a valid manager decision.
      if (isWithdrawnAtDeadline(offer)) throw new ConflictException({ statusCode: 409, code: CONFIRMATION_DEADLINE_PASSED, message: CONFIRMATION_DEADLINE_MESSAGES.REJECT });
      assertTransition(OFFER_TRANSITIONS, offer.status, OfferStatus.MANAGER_REJECTED);

      const assignment = await manager.findOneByOrFail(ShiftAssignment, { id: offer.shiftAssignmentId });
      assertTransition(SHIFT_ASSIGNMENT_TRANSITIONS, assignment.status, ShiftAssignmentStatus.REJECTED);
      // Shift row lock before the offer claim (shift → offer → assignment, as confirm and accept) — for the roll-up below.
      await lockShiftRow(manager, ctx.organisationId!, assignment.shiftId);

      const now = new Date();
      // WHERE status = :priorStatus — see staffAccept's identical guard
      // (double-tap "reject" must not double-fire the staff notification).
      const t = businessTables(manager);
      const [, rejectedCount] = (await manager.query(
        `UPDATE ${t.job_offer} SET status = $1, manager_rejected_at = $2, rejected_by = $3, rejection_reason = $4
           WHERE id = $5 AND status = $6`,
        [OfferStatus.MANAGER_REJECTED, now, ctx.userId, dto.reason, offer.id, offer.status],
      )) as [unknown, number];
      if (rejectedCount === 0) {
        // Lost the row to a concurrent deadline withdrawal: the same coded 409.
        const current = await manager.findOne(JobOffer, { where: { id: offer.id } });
        if (current && isWithdrawnAtDeadline(current)) throw new ConflictException({ statusCode: 409, code: CONFIRMATION_DEADLINE_PASSED, message: CONFIRMATION_DEADLINE_MESSAGES.REJECT });
        throw new ConflictException('This offer was already responded to — please refresh and try again.');
      }
      await manager.update(ShiftAssignment, assignment.id, { status: ShiftAssignmentStatus.REJECTED });
      // An unconfirmed acceptance is an open seat: rejecting the last one on a running shift completes it (the clock-out
      // roll-up, the same one the deadline withdrawal runs).
      await completeShiftIfSettled(manager, ctx.organisationId!, assignment.shiftId);

      await this.auditService.record(manager, ctx, AuditAction.OFFER_REJECTED, {
        entityType: 'offer',
        entityId: offer.id,
        metadata: { offerBatchId: offer.offerBatchId, reason: dto.reason },
      });
      const staffProfile = await manager.findOne(StaffProfile, { where: { id: offer.staffProfileId } });
      if (staffProfile) {
        await this.notificationService.notify(manager, {
          organisationId: ctx.organisationId!,
          userId: staffProfile.userId,
          type: 'offer_rejected',
          title: 'Offer not confirmed',
          message: dto.reason ?? 'Your accepted offer was not confirmed by the manager.',
          relatedEntityType: 'offer',
          relatedEntityId: offer.id,
        });
      }
      // C1b realtime (same transaction): offer.rejected → staff, sender, shift owner, venue managers. Ids only (never the reason).
      await this.realtimeEventService.recordForRecipients(manager, {
        organisationId: ctx.organisationId!, eventKey: `offer.rejected:${offer.id}`, eventType: RealtimeEventType.OFFER_REJECTED, entityType: 'offer', entityId: offer.id, payload: { shiftId: assignment.shiftId },
      }, (m) => offerAudience(m, offer.id));

      return manager.findOneByOrFail(JobOffer, { id: offer.id });
    });
  }
}
