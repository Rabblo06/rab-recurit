import { effectiveAssignmentTime, assignmentTimeSql } from '@rab/server/modules/scheduling/utils/assignment-time';
import { PostShiftLifecycleService } from '@rab/server/modules/attendance/services/post-shift-lifecycle.service';
import { NO_SHOW_GRACE_MINUTES, NO_SHOW_SCAN_WINDOW_DAYS } from '@rab/server/modules/attendance/services/no-show-policy';
import { NotificationType, NotificationTypeType, POST_SHIFT_COMPLETE_HOURS, POST_SHIFT_EXPIRED_HOURS, ShiftAssignmentStatus, ShiftStatus, UserStatus } from '@rab/shared';
import { BUSINESS_SCAN_FALLBACK_MAX_SECONDS } from '@rab/server/engine/worker-shared/business-scan-planning.contract';
import { DataSource, EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '@rab/server/engine/core-modules/audit/audit.service';
import { businessTables } from '@rab/server/engine/core-modules/tenant/business-tables';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { NotificationService } from '@rab/server/modules/notification/services/notification.service';
import { Shift } from '@rab/server/modules/scheduling/entities/shift.entity';
import { ShiftAssignment } from '@rab/server/modules/scheduling/entities/shift-assignment.entity';
import { StaffProfile } from '@rab/server/modules/staff/entities/staff-profile.entity';
import { User } from '@rab/server/modules/identity/entities/index';
import { runScopedForOrg } from '../../core/database/scoped-job';
import { cancelWorkerEvent, claimWorkerEvent, completeWorkerEvent } from '../../core/database/worker-event';
import { resolveResponsibleManager } from '../../core/domain/resolve-responsible-manager';
import { discoverInWorkspaces } from '../../core/database/workspace-discovery';

/**
 * Shift-time monitoring — reminders (24h/2h/30m before a confirmed shift,
 * plus a 4th window when the clock-in window itself opens) and no-show
 * detection, combined into one periodic scan since both key off the same
 * `shift_assignment` × `shift` join. A **periodic scan**, not a
 * per-assignment BullMQ delayed job — deliberate: the alternative (schedule
 * 3 deterministic delayed jobs at `confirmOne()` time, reschedule on shift-
 * time-change, cancel on shift-cancel/assignment-withdrawal) would mean
 * threading producer calls through `OfferService`'s already-large, already-
 * tested confirm/withdraw/reject flow and `SchedulingService`'s cancel flow
 * — real regression risk for zero behavioural gain, since a shift reminder
 * being a few minutes late is immaterial. This scan naturally self-corrects
 * on shift reschedule/cancellation (a changed `starts_at` or a cancelled
 * shift simply stops matching the query next run — no explicit
 * reschedule/cancel code needed at all) and is idempotent by construction
 * (see below), so it delivers every real requirement without touching
 * offer/scheduling business logic.
 *
 * Two-phase, same shape as `account-invite-cleanup.job.ts`: an owner-
 * connection SCAN (cross-org, read-only, FORCE-RLS-bracketed since
 * `shift`/`shift_assignment` are both FORCE'd) finds candidate ids, then
 * EACH candidate is re-loaded and mutated inside its own `crewflow`-scoped
 * transaction (`runScopedForOrg`) — never mutated over the owner connection
 * itself, unlike the maintenance sweep this pattern is modelled on. This is
 * the explicit distinction CLAUDE.md's layer-2 rule and this task's own
 * brief draw between "genuinely cross-tenant maintenance" (owner connection
 * throughout) and "operational per-row work" (owner connection for
 * discovery only, `crewflow` + real tenant context for every mutation).
 *
 * Staleness bound for every window, including the new one: all four only
 * ever fire inside the `if (msUntilStart > 0)` block below — once a shift
 * has actually started, none of them can fire any more regardless of how
 * late the worker is catching up, so "clock-in is now available" can never
 * surface hours after it stopped being the relevant message. The only
 * latency any window has is "up to one `SHIFT_MONITOR_INTERVAL_MS` poll
 * tick" (5 minutes today) — the same tolerance the pre-existing 24h/2h/30m
 * windows have always had; nothing about adding a 4th window changes it.
 */

interface ReminderWindowDefinition {
  type: NotificationTypeType;
  /** Threshold against `msUntilStart` — fires the first scan where `msUntilStart <= ms`. */
  ms: number;
  /** Short label for audit metadata/event-type derivation — never user-facing. */
  auditNote: string;
  eventKeySlug: string;
  title: string;
  buildMessage: (snapshot: ReminderCandidateSnapshot) => string;
  /**
   * Only the clock-in-window-open window sets this. The 24h/2h/30m windows
   * deliberately keep their pre-existing behaviour (no attendance check) —
   * nothing in this change alters what they already do.
   */
  requiresNoAttendance: boolean;
}

const FIXED_REMINDER_WINDOWS: ReminderWindowDefinition[] = [
  {
    type: NotificationType.SHIFT_REMINDER_24H,
    ms: 24 * 3600 * 1000,
    auditNote: '24h',
    eventKeySlug: 'shift-reminder-24h',
    title: 'Upcoming shift reminder',
    buildMessage: ({ assignment, shift }) => `Your shift starts at ${effectiveAssignmentTime(assignment, shift).startsAt.toISOString()} (in about 24h).`,
    requiresNoAttendance: false,
  },
  {
    type: NotificationType.SHIFT_REMINDER_2H,
    ms: 2 * 3600 * 1000,
    auditNote: '2h',
    eventKeySlug: 'shift-reminder-2h',
    title: 'Upcoming shift reminder',
    buildMessage: ({ assignment, shift }) => `Your shift starts at ${effectiveAssignmentTime(assignment, shift).startsAt.toISOString()} (in about 2h).`,
    requiresNoAttendance: false,
  },
  {
    type: NotificationType.SHIFT_REMINDER_30M,
    ms: 30 * 60 * 1000,
    auditNote: '30m',
    eventKeySlug: 'shift-reminder-30m',
    title: 'Upcoming shift reminder',
    buildMessage: ({ assignment, shift }) => `Your shift starts at ${effectiveAssignmentTime(assignment, shift).startsAt.toISOString()} (in about 30m).`,
    requiresNoAttendance: false,
  },
];

const CLOCK_IN_WINDOW_OPEN_EVENT_SLUG = 'clock-in-window-open';

/**
 * `ms` is derived from `CLOCK_IN_EARLY_MINUTES` — the SAME env var and the
 * SAME `effectiveAssignmentTime(assignment, shift).startsAt` basis
 * `AttendanceService.assertClockWindow` uses for its own authoritative
 * `earliestClockIn = shift.startsAt − CLOCK_IN_EARLY_MINUTES` check
 * (attendance.service.ts, `assertClockWindow`/`clockIn` — called as
 * `assertClockWindow(effectiveAssignmentTime(assignment, shift))`). This is
 * the identical formula, not a second invented one: `msUntilStart <=
 * CLOCK_IN_EARLY_MINUTES * 60_000` is algebraically the same condition as
 * `now >= shift.startsAt − CLOCK_IN_EARLY_MINUTES`. Nothing here calls
 * `AttendanceService` directly (that method is private and throws rather
 * than returning a boolean) — this computes the same threshold the way
 * every other window in this file already computes its own.
 *
 * Deliberately NEVER added if its `ms` exactly matches one of the three
 * fixed windows' `ms` (e.g. `CLOCK_IN_EARLY_MINUTES=30` colliding with the
 * 30-minute reminder) — see `buildReminderWindows` below for why.
 */
function buildClockInWindowOpenDefinition(clockInEarlyMinutes: number): ReminderWindowDefinition {
  return {
    type: NotificationType.CLOCK_IN_WINDOW_OPEN,
    ms: clockInEarlyMinutes * 60_000,
    auditNote: CLOCK_IN_WINDOW_OPEN_EVENT_SLUG,
    eventKeySlug: CLOCK_IN_WINDOW_OPEN_EVENT_SLUG,
    title: 'Clock-In Is Available',
    buildMessage: () => "Your shift clock-in window is now open. Open Crewflow to clock in when you're at the venue.",
    requiresNoAttendance: true,
  };
}

/**
 * Builds the full window list for one scan. The clock-in-window-open window
 * is OMITTED entirely when its threshold exactly coincides with one of the
 * three fixed windows' thresholds — a deliberate consolidation rule, not an
 * oversight: when e.g. `CLOCK_IN_EARLY_MINUTES=30`, the 30-minute shift
 * reminder and "clock-in is now available" would both become eligible on
 * the exact same scan for the exact same assignment, producing two
 * near-simultaneous pushes for what is, to the member receiving them, one
 * moment ("your shift is basically now"). The pre-existing 30-minute
 * reminder already carries that signal; a second, separately-worded push
 * seconds apart adds noise, not information. No fixed window's own
 * behaviour changes either way — this only ever suppresses the NEW window,
 * never an existing one.
 */
function buildReminderWindows(clockInEarlyMinutes: number): ReminderWindowDefinition[] {
  const clockInWindow = buildClockInWindowOpenDefinition(clockInEarlyMinutes);
  const collides = FIXED_REMINDER_WINDOWS.some((w) => w.ms === clockInWindow.ms);
  return collides ? FIXED_REMINDER_WINDOWS : [...FIXED_REMINDER_WINDOWS, clockInWindow];
}

// A shift that started this long ago with no clock-in from a still-
// confirmed assignment is flagged as a PROVISIONAL no-show — long enough that
// a staff member running a few minutes late (a real, common case) is never
// wrongly flagged. Owner rule 2026-10-21: missing attendance is NOT a
// confirmed no-show. BUG-004 (owner decision W4 (a), 2026-12-19): the mark is a
// FLAG only — the completed `no-show:<assignment>` worker_event (the ledger), the
// manager's notification and the `shift_assignment.no_show` audit row. The seat
// stays `confirmed`, so a late arrival can still check in and clock in (marked
// late for the manager's review). A manager confirms the no-show (confirm-no-show
// performs `confirmed → no_show`) or records verified attendance. The worker
// never changes the seat's status, confirms, reviews or finalises anything.
// One shared threshold with the manager-side confirmation (no-show-policy.ts).
const NO_SHOW_GRACE_MS = NO_SHOW_GRACE_MINUTES * 60 * 1000;

// Owner decision 2026-12-18 (backend speed SW-3, item 4b): the no-show branch of the discovery below only reads shifts that
// ended less than NO_SHOW_SCAN_WINDOW_DAYS ago (no-show-policy.ts, shared with the read-only `shift:no-show-backlog`
// report). Every seat inside the window is treated exactly as before; the next-due query plans only
// NO_SHOW_REPLAN_LOOKBACK_HOURS back (inside the window), unchanged.


interface ScanCandidate {
  assignment_id: string;
  organisation_id: string;
  workspace_id: string | null;
  starts_at: string;
}

export interface ShiftMonitorResult {
  remindersSent: number;
  noShowsFlagged: number;
  postShiftTransitions: number;
}

interface ReminderCandidateSnapshot {
  assignment: ShiftAssignment;
  shift: Shift;
  staffProfile: StaffProfile;
  user: User;
}

/**
 * PHASE 5 (§6/§8) — the single, shared "is this still a real, active,
 * staffed occurrence right now" read, used for Pass A (before claiming a
 * reminder window or the no-show event) AND Pass B (immediately before the
 * irreversible notify/audit side effects). Previously this file only ever
 * checked once, before the reminder-window loop / no-show claim — a
 * cancellation (or assignment change, or staff deactivation) landing in the
 * window between that single check and the actual claim+notify could still
 * produce a visible reminder or no-show for an occurrence that had already
 * stopped being valid. Mirrors `late-clock-in.job.ts`'s own Pass A/claim/
 * Pass B shape (Phase 3) rather than inventing a second pattern.
 */
async function hasAttendanceRow(manager: EntityManager, assignmentId: string): Promise<boolean> {
  const t = businessTables(manager);
  const rows = await manager.query(`SELECT 1 FROM ${t.attendance} WHERE shift_assignment_id = $1 LIMIT 1`, [assignmentId]);
  return rows.length > 0;
}

async function loadReminderCandidate(manager: EntityManager, assignmentId: string): Promise<ReminderCandidateSnapshot | null> {
  const assignment = await manager.findOne(ShiftAssignment, { where: { id: assignmentId } });
  if (!assignment || assignment.status !== ShiftAssignmentStatus.CONFIRMED) return null;
  const shift = await manager.findOne(Shift, { where: { id: assignment.shiftId } });
  if (!shift || shift.status === ShiftStatus.CANCELLED || shift.status === ShiftStatus.COMPLETED) return null;
  const staffProfile = await manager.findOne(StaffProfile, { where: { id: assignment.staffProfileId } });
  if (!staffProfile) return null;
  const user = await manager.findOne(User, { where: { id: staffProfile.userId } });
  if (!user || user.status !== UserStatus.ACTIVE) return null;
  return { assignment, shift, staffProfile, user };
}

/**
 * Phase D (D6) — idempotency short-circuit for the reminder path, measured as the dominant idle re-load loop (cost harness
 * d0-baseline idle-O200: Shift / ShiftAssignment / User / StaffProfile loads ≈ 920/min each + ≈ 460/min conflicting
 * `INSERT … core.worker_event … ON CONFLICT DO NOTHING`). Every 5 min each confirmed assignment starting within 24 h is
 * re-discovered; for an assignment whose applicable reminder windows were ALL claimed on an earlier tick, the code below
 * could only load the 4 entities (`first`), load them again per window (Pass A), INSERT the window's worker_event, get
 * null back from the UNIQUE claim and `continue` — no side effect at all.
 *
 * This read answers the same question first, in one statement, in the same scoped transaction: the assignment's
 * effective start (period / parent shift — parsed by `effectiveAssignmentTime`, exactly as the loop does) and which of
 * its window event keys already exist. It returns true ONLY when the shift has not started and every window with
 * `msUntilStart <= window.ms` already has its worker_event row — the case in which the existing loop is a guaranteed
 * no-op (a visible row with that key makes the INSERT conflict). It never decides anything else: an unclaimed window, the
 * no-show path (shift started), an assignment not visible here all return false and the existing code runs unchanged,
 * with its own Pass A / claim / Pass B revalidation. Business rules, windows and deadlines are untouched; the worker_event
 * key remains the cross-replica authority.
 */
async function reminderWindowsAlreadyClaimed(
  manager: EntityManager,
  assignmentId: string,
  reminderWindows: readonly ReminderWindowDefinition[],
): Promise<boolean> {
  const keys = reminderWindows.map((w) => `${w.eventKeySlug}:${assignmentId}`);
  const t = businessTables(manager);
  const [row] = await manager.query<Array<{ period: string | null; starts_at: Date; ends_at: Date; claimed: string[] | null }>>(
    `SELECT sa.period::text AS period, s.starts_at, s.ends_at,
            ARRAY(SELECT we.event_key FROM core.worker_event we WHERE we.event_key = ANY($2::text[])) AS claimed
       FROM ${t.shift_assignment} sa
       JOIN ${t.shift} s ON s.id = sa.shift_id
      WHERE sa.id = $1`,
    [assignmentId, keys],
  );
  if (!row) return false;
  let startsAt: Date;
  try {
    ({ startsAt } = effectiveAssignmentTime({ period: row.period }, { startsAt: new Date(row.starts_at), endsAt: new Date(row.ends_at) }));
  } catch {
    return false; // an unparsable period: let the existing code meet it exactly as before
  }
  const msUntilStart = startsAt.getTime() - Date.now();
  if (msUntilStart <= 0) return false;
  const claimed = new Set(row.claimed ?? []);
  return reminderWindows.every((w, i) => msUntilStart > w.ms || claimed.has(keys[i]!));
}

/**
 * D-Q4a (refactor only, no behaviour change): the shift monitor split into its per-workspace DISCOVERY, its per-candidate
 * bodies and the cycle that ties them together. `runShiftMonitorCycle` (separate mode) runs exactly the same SQL, in the
 * same order, with the same per-candidate transactions as before. The combined shift scan (D-Q4a,
 * WORKER_SHIFT_SCAN_MODE=combined) calls the same `discoverShiftMonitorInWorkspace` inside its shared workspace walk and
 * the same `processShiftMonitorDiscoveries` afterwards. D-Q4b's timer triggers reuse `flagNoShowCandidate` (the scan's
 * no-show body: row lock, Pass B, compare-and-set, the same worker_event key), never a second copy.
 */
export interface ShiftMonitorDeps {
  notificationService: NotificationService;
  auditService: AuditService;
}

/** The ids a per-candidate body needs (a discovery row, or a trigger payload that is re-read under RLS). */
export type ShiftMonitorCandidate = Pick<ScanCandidate, 'assignment_id' | 'organisation_id' | 'workspace_id'>;

export interface ShiftMonitorDiscovery {
  assignments: ScanCandidate[];
  lifecycleCandidates: Awaited<ReturnType<typeof PostShiftLifecycleService.discover>>;
}

/**
 * The shift monitor's discovery for ONE workspace, on the caller's RLS-bound, read-only manager (`discoverInWorkspaces` in
 * separate mode, the combined walk in combined mode). Returns exactly the value the pre-D-Q4a callback returned.
 */
export async function discoverShiftMonitorInWorkspace(manager: EntityManager): Promise<ShiftMonitorDiscovery[]> {
  // P2.2 — ONE round trip, not two: the reminder and no-show branches are combined via
  // UNION ALL of two independently-LIMITed subqueries, rather than two separate
  // `manager.query()` calls. Each branch keeps its OWN `ORDER BY ... LIMIT 500` — this is
  // not a cosmetic merge: a single combined `ORDER BY starts_at LIMIT 1000` would NOT be
  // equivalent and would reintroduce exactly the starvation bug the original two-query split
  // existed to avoid (long-dead CONFIRMED assignments filling every slot and starving
  // imminent shifts of their reminders). Halving the round-trips matters here specifically
  // because this callback runs once per workspace via `discoverInWorkspaces`, and this
  // dev database alone has 9,673 workspaces (see that function's own doc comment) — one
  // fewer query per workspace is a real, measurable, risk-free reduction in total worker
  // round-trips, not a micro-optimisation.
  //   reminders: shifts that have NOT started, starting within a day — soonest first.
  //   no-shows: shifts already past the grace period — most recent first, so stale rows sink to the back.
  // BUG-004 (SQL-REVIEW §85.10 change 2): the no-show branch skips a seat already flagged (its `no-show:<assignment>` ledger
  // row) or with attendance, since the flag no longer changes the seat's status. SW-3: the ledger key is a column of the
  // fenced derived table n (OFFSET 0 keeps it from being flattened), so the probe is `text = text` (leakproof) and uses
  // worker_event_event_key_key under RLS instead of hashing the organisation's whole worker_event history on every tick.
  const t = businessTables(manager);
  const combinedCandidates = await manager.query<ScanCandidate[]>(
    // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
    `
        (SELECT sa.id AS assignment_id, sa.organisation_id, sa.workspace_id, ${assignmentTimeSql().start} AS starts_at
           FROM ${t.shift_assignment} sa
           JOIN ${t.shift} s ON s.id = sa.shift_id
          WHERE sa.status = 'confirmed'
            AND s.status NOT IN ('cancelled', 'completed')
            AND ${assignmentTimeSql().start} > now()
            AND ${assignmentTimeSql().start} <= now() + interval '24 hours 10 minutes'
          ORDER BY ${assignmentTimeSql().start} ASC
          LIMIT 500)
        UNION ALL
        (SELECT n.assignment_id, n.organisation_id, n.workspace_id, n.starts_at
           FROM (
             SELECT sa.id AS assignment_id, sa.organisation_id, sa.workspace_id, ${assignmentTimeSql().start} AS starts_at,
                    'no-show:' || sa.id::text AS event_key
               FROM ${t.shift_assignment} sa
               JOIN ${t.shift} s ON s.id = sa.shift_id
              WHERE sa.status = 'confirmed'
                AND s.status NOT IN ('cancelled', 'completed')
                AND ${assignmentTimeSql().start} <= now() - make_interval(secs => $1)
                AND s.ends_at > now() - make_interval(days => $2)
                AND sa.checked_in_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM ${t.attendance} a WHERE a.shift_assignment_id = sa.id)
             OFFSET 0
           ) n
          WHERE NOT EXISTS (SELECT 1 FROM core.worker_event we WHERE we.event_key = n.event_key)
          ORDER BY n.starts_at DESC
          LIMIT 500)
      `,
    [NO_SHOW_GRACE_MS / 1000, NO_SHOW_SCAN_WINDOW_DAYS],
  );
  const lifecycleCandidates = await PostShiftLifecycleService.discover(manager);
  return [{ assignments: combinedCandidates, lifecycleCandidates }];
}

export async function runShiftMonitorCycle(
  ownerDataSource: DataSource,
  tenantContext: TenantContextService,
  notificationService: NotificationService,
  auditService: AuditService,
  clockInEarlyMinutes: number,
): Promise<ShiftMonitorResult> {
  const discoveries = await discoverInWorkspaces(ownerDataSource, tenantContext, discoverShiftMonitorInWorkspace);
  return processShiftMonitorDiscoveries(tenantContext, { notificationService, auditService }, clockInEarlyMinutes, discoveries);
}

/** Everything after discovery: one scoped transaction per assignment, then the post-shift lifecycle (unchanged order). */
export async function processShiftMonitorDiscoveries(
  tenantContext: TenantContextService,
  deps: ShiftMonitorDeps,
  clockInEarlyMinutes: number,
  discoveries: readonly ShiftMonitorDiscovery[],
): Promise<ShiftMonitorResult> {
  const reminderWindows = buildReminderWindows(clockInEarlyMinutes);
  const discovery = { assignments: discoveries.flatMap(d => d.assignments), lifecycleCandidates: discoveries.flatMap(d => d.lifecycleCandidates) };
  let remindersSent = 0;
  let noShowsFlagged = 0;

  for (const candidate of discovery.assignments) {
    const result = await runScopedForOrg(tenantContext, candidate.organisation_id, candidate.workspace_id, (manager) =>
      processShiftMonitorCandidate(manager, deps, reminderWindows, candidate),
    );

    remindersSent += result.reminders;
    if (result.noShow) noShowsFlagged += 1;
  }

  const lifecycle = new PostShiftLifecycleService(deps.auditService);
  let postShiftTransitions = 0;
  for (const candidate of discovery.lifecycleCandidates) {
    postShiftTransitions += await runScopedForOrg(tenantContext, candidate.organisation_id, candidate.workspace_id,
      manager => lifecycle.advance(manager, candidate.id));
  }
  return { remindersSent, noShowsFlagged, postShiftTransitions };
}

/** One assignment, inside the caller's scoped transaction: the reminder windows before start, the no-show check after. */
async function processShiftMonitorCandidate(
  manager: EntityManager,
  deps: ShiftMonitorDeps,
  reminderWindows: readonly ReminderWindowDefinition[],
  candidate: ShiftMonitorCandidate,
): Promise<{ reminders: number; noShow: boolean }> {
  // Phase D (D6): nothing left to do for this assignment on this tick (every applicable window already claimed).
  if (await reminderWindowsAlreadyClaimed(manager, candidate.assignment_id, reminderWindows)) return { reminders: 0, noShow: false };
  // Shared by Pass A (below) and every window/no-show's own Pass B —
  // one definition of "still a real, active, staffed occurrence."
  const loadCurrent = () => loadReminderCandidate(manager, candidate.assignment_id);

  const first = await loadCurrent();
  if (!first) return { reminders: 0, noShow: false };
  const { shift } = first;

  const msUntilStart = effectiveAssignmentTime(first.assignment, shift).startsAt.getTime() - Date.now();
  let reminders = 0;

  if (msUntilStart > 0) {
    for (const window of reminderWindows) {
      if (msUntilStart > window.ms) continue;
      // --- Pass A: still eligible right before claiming this window? ---
      const beforeClaim = await loadCurrent();
      if (!beforeClaim) continue;
      if (window.requiresNoAttendance && (await hasAttendanceRow(manager, beforeClaim.assignment.id))) continue;

      const eventId = await claimWorkerEvent(manager, {
        organisationId: candidate.organisation_id,
        workspaceId: candidate.workspace_id,
        eventKey: `${window.eventKeySlug}:${beforeClaim.assignment.id}`,
        eventType: window.eventKeySlug.replace(/-/g, '_'),
        entityType: 'shift_assignment',
        entityId: beforeClaim.assignment.id,
      });
      if (!eventId) continue; // another replica/tick already claimed this reminder window

      // --- Pass B: final revalidation, immediately before the irreversible side effects. ---
      const beforeSend = await loadCurrent();
      if (!beforeSend) {
        await cancelWorkerEvent(manager, eventId, 'condition_no_longer_true');
        continue;
      }
      // Catches a clock-in landing in the exact window between the claim above and now —
      // e.g. the member clocked in seconds before this worker reached the irreversible
      // notify() call. The reminder is suppressed, never sent for a window that is already moot.
      if (window.requiresNoAttendance && (await hasAttendanceRow(manager, beforeSend.assignment.id))) {
        await cancelWorkerEvent(manager, eventId, 'staff_clocked_in_before_completion');
        continue;
      }
      const { assignment: currentAssignment, user: currentUser } = beforeSend;

      await deps.notificationService.notify(manager, {
        organisationId: candidate.organisation_id,
        userId: currentUser.id,
        type: window.type,
        title: window.title,
        message: window.buildMessage(beforeSend),
        relatedEntityType: 'shift_assignment',
        relatedEntityId: currentAssignment.id,
      });
      await deps.auditService.record(manager, { organisationId: candidate.organisation_id, userId: '' }, AuditAction.SHIFT_REMINDER_SENT, {
        targetUserId: currentUser.id,
        metadata: { assignmentId: currentAssignment.id, window: window.auditNote },
        actorUserId: null,
      });
      await completeWorkerEvent(manager, eventId);
      reminders += 1;
    }
    return { reminders, noShow: false };
  }

  // Shift has already started — no-show check, gated by grace period (no reminder is ever sent on this path).
  return { reminders, noShow: await flagNoShowLoaded(manager, deps, candidate, first, msUntilStart) };
}

/**
 * D-Q4b entry (shared, not a copy): the scan's no-show body for ONE assignment, inside the caller's `runScopedForOrg`
 * transaction. Loads the assignment exactly as the scan's Pass A does and returns false (no claim, no write) unless the
 * shift has started; then runs the scan's own grace check, row lock, Pass B, compare-and-set and worker_event key
 * `no-show:<assignment>`. True only when this call flagged the provisional no-show.
 */
export async function flagNoShowCandidate(manager: EntityManager, deps: ShiftMonitorDeps, candidate: ShiftMonitorCandidate): Promise<boolean> {
  const first = await loadReminderCandidate(manager, candidate.assignment_id);
  if (!first) return false;
  const msUntilStart = effectiveAssignmentTime(first.assignment, first.shift).startsAt.getTime() - Date.now();
  if (msUntilStart > 0) return false;
  return flagNoShowLoaded(manager, deps, candidate, first, msUntilStart);
}

/** The no-show body, verbatim from the pre-D-Q4a cycle, given Pass A's snapshot and the start offset it computed. */
async function flagNoShowLoaded(
  manager: EntityManager,
  deps: ShiftMonitorDeps,
  candidate: ShiftMonitorCandidate,
  first: ReminderCandidateSnapshot,
  msUntilStart: number,
): Promise<boolean> {
  const t = businessTables(manager);
  const loadCurrent = () => loadReminderCandidate(manager, candidate.assignment_id);
  if (-msUntilStart < NO_SHOW_GRACE_MS) return false;
  // A checked-in staff member proved arrival (owner brief 2026-10-21): never flagged as a no-show by the worker. A
  // missing clock-in is then the manager's call (clock in on behalf, record attendance, or confirm the no-show).
  if (first.assignment.checkedInAt) return false;
  const hasAttendance = await manager.query(`SELECT 1 FROM ${t.attendance} WHERE shift_assignment_id = $1 LIMIT 1`, [first.assignment.id]);
  if (hasAttendance.length > 0) return false;

  // A blind status read-then-write is racy across replicas by itself
  // (two replicas can both observe CONFIRMED and both flip to NO_SHOW,
  // both firing notify()+audit() redundantly even though the final
  // status ends up correct either way) — the worker_event UNIQUE claim
  // is the real cross-replica guard here, not the status transition
  // alone.
  const noShowEventId = await claimWorkerEvent(manager, {
    organisationId: candidate.organisation_id,
    workspaceId: candidate.workspace_id,
    eventKey: `no-show:${first.assignment.id}`,
    eventType: 'no_show',
    entityType: 'shift_assignment',
    entityId: first.assignment.id,
  });
  if (!noShowEventId) return false; // another replica/tick already claimed this

  // --- Pass B: final revalidation, immediately before the irreversible side effects. ---
  // Row lock first (owner rule 2026-10-21): a manager recording attendance or confirming the no-show holds this
  // same assignment lock, so the worker waits for it and then re-reads the committed state instead of overwriting
  // a manager's action with a stale decision.
  await manager.query(`SELECT 1 FROM ${t.shift_assignment} WHERE id = $1 FOR UPDATE`, [first.assignment.id]);
  const beforeNoShow = await loadCurrent();
  if (!beforeNoShow) {
    await cancelWorkerEvent(manager, noShowEventId, 'condition_no_longer_true');
    return false;
  }
  // Re-read under the row lock: a Check In committed while this tick was deciding wins (check-in takes the same lock).
  if (beforeNoShow.assignment.checkedInAt) {
    await cancelWorkerEvent(manager, noShowEventId, 'staff_checked_in');
    return false;
  }
  const hasAttendanceNow = await manager.query(`SELECT 1 FROM ${t.attendance} WHERE shift_assignment_id = $1 LIMIT 1`, [beforeNoShow.assignment.id]);
  if (hasAttendanceNow.length > 0) {
    await cancelWorkerEvent(manager, noShowEventId, 'staff_clocked_in_before_completion');
    return false;
  }
  const { assignment: noShowAssignment, shift: noShowShift, user: noShowUser } = beforeNoShow;
  // BUG-004 (W4 (a)): no status write. `loadCurrent` re-read the seat under the row lock and returns it only while it is
  // still `confirmed` on an open shift, so a manager's decision committed meanwhile already cancelled the event above.
  // The completed worker_event below is the flag; the seat stays `confirmed`.
  // WORK-02 — was `staffProfile.createdBy ?? user.id`: the manager who
  // onboarded this staff member (an HR relationship), falling back to
  // notifying the STAFF MEMBER THEMSELVES as an "operational manager"
  // recipient if unowned. Replaced with the same canonical resolver
  // `late-clock-in.job.ts` already uses — see its own doc comment. No
  // staff-user fallback: if no valid responsible manager resolves, the
  // notification is simply skipped (never invented), while the status
  // transition, audit record and event completion all still happen.
  const resolvedManager = await resolveResponsibleManager(manager, candidate.organisation_id, noShowAssignment, noShowShift);
  if (resolvedManager) {
    await deps.notificationService.notify(manager, {
      organisationId: candidate.organisation_id,
      userId: resolvedManager.userId,
      type: NotificationType.SHIFT_ASSIGNMENT_NO_SHOW,
      title: 'Staff member did not clock in',
      message: `${noShowUser.firstName} ${noShowUser.lastName} has not clocked in for a shift that started at ${effectiveAssignmentTime(noShowAssignment, noShowShift).startsAt.toISOString()}. Record their attendance or confirm the no-show in the shift report. If they arrive late they can still check in and clock in, and their attendance is marked for your review.`,
      relatedEntityType: 'shift_assignment',
      relatedEntityId: noShowAssignment.id,
    });
  }
  await deps.auditService.record(manager, { organisationId: candidate.organisation_id, userId: '' }, AuditAction.SHIFT_ASSIGNMENT_NO_SHOW, {
    targetUserId: noShowUser.id,
    metadata: {
      assignmentId: noShowAssignment.id,
      // Provisional until a manager confirms it or records attendance (owner rule 2026-10-21).
      provisional: true,
      // BUG-004: a flag only — the seat was left `confirmed`.
      flagOnly: true,
      notifiedManagerUserId: resolvedManager?.userId ?? null,
      managerResolutionSource: resolvedManager?.source ?? 'none',
    },
    actorUserId: null,
  });
  await completeWorkerEvent(manager, noShowEventId);
  return true;
}

/** How far back an overdue, still-actionable provisional no-show keeps the shift monitor on its pre-B2 cadence. */
export const NO_SHOW_REPLAN_LOOKBACK_HOURS = 24;

/**
 * Idle-quiet B2 — shift monitor. Per branch, the scan's own eligibility:
 *  - reminders: a window is due at start - window while the shift has not started; it counts while still unclaimed
 *    (core.worker_event `<slug>:<assignment>`, the scan's claim authority) and, for a window that requires no attendance,
 *    while no attendance row exists — so a passed window whose send failed (claim rolled back) stays overdue and is retried
 *    at the pre-B2 interval, exactly as before;
 *  - provisional no-show: start + grace while not checked in, no attendance row and no `no-show:<assignment>` event
 *    (overdue ones looked back NO_SHOW_REPLAN_LOOKBACK_HOURS: an older one the scan still skips waits for the fallback);
 *  - post-shift lifecycle (PostShiftLifecycleService.discover): clock-out + 1 h / + 2 h while the milestone is unset.
 * Future thresholds only within BUSINESS_SCAN_FALLBACK_MAX_SECONDS (a later one is the fallback tick's).
 * Read by core/scheduler/next-due-queries.ts after each run. READ ONLY, on the caller's RLS-bound workspace manager: the
 * time in ms until this scan's discovery above could next return a row, on the database clock (≤ 0: already overdue; NULL:
 * nothing due). It only chooses WHEN the unchanged cycle runs next; it never decides an outcome.
 */
export function nextShiftMonitorDueInWorkspace(manager: EntityManager, clockInEarlyMinutes: number): Promise<Array<{ due_in_ms: string | number | null }>> {
  const t = businessTables(manager);
  const windows = buildReminderWindows(clockInEarlyMinutes);
  // Backend speed sweep SW-3 (2026-12-18): each ledger key is a column of its derived table (r, n); OFFSET 0 keeps the derived
  // table from being flattened, so the core.worker_event probe compares two plain text columns (texteq, leakproof) and uses
  // worker_event_event_key_key under RLS. Written inline (`we.event_key = w.slug || ':' || sa.id::text`) the qual holds the
  // non-leakproof textcat / uuid_out and PostgreSQL hashed the organisation's whole worker_event history instead. Same rows.
  return manager.query(
    // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
    `SELECT EXTRACT(EPOCH FROM (min(d.due_at) - clock_timestamp())) * 1000 AS due_in_ms
         FROM (
           SELECT r.due_at
             FROM (
               SELECT ${assignmentTimeSql().start} - make_interval(secs => w.lead_seconds) AS due_at,
                      w.slug || ':' || sa.id::text AS event_key, w.requires_no_attendance, sa.id AS assignment_id
                 FROM ${t.shift_assignment} sa
                 JOIN ${t.shift} s ON s.id = sa.shift_id
                CROSS JOIN unnest($1::int[], $2::text[], $3::boolean[]) AS w(lead_seconds, slug, requires_no_attendance)
                WHERE sa.status = 'confirmed'
                  AND s.status NOT IN ('cancelled', 'completed')
                  AND ${assignmentTimeSql().start} > now()
                  AND ${assignmentTimeSql().start} - make_interval(secs => w.lead_seconds) <= now() + make_interval(secs => $4::int)
               OFFSET 0
             ) r
            WHERE NOT EXISTS (SELECT 1 FROM core.worker_event we WHERE we.event_key = r.event_key)
              AND NOT (r.requires_no_attendance AND EXISTS (SELECT 1 FROM ${t.attendance} a WHERE a.shift_assignment_id = r.assignment_id))
           UNION ALL
           SELECT n.due_at
             FROM (
               SELECT ${assignmentTimeSql().start} + make_interval(secs => $5::int) AS due_at, 'no-show:' || sa.id::text AS event_key
                 FROM ${t.shift_assignment} sa
                 JOIN ${t.shift} s ON s.id = sa.shift_id
                WHERE sa.status = 'confirmed'
                  AND s.status NOT IN ('cancelled', 'completed')
                  AND sa.checked_in_at IS NULL
                  AND ${assignmentTimeSql().start} + make_interval(secs => $5::int) > now() - make_interval(hours => $6::int)
                  AND ${assignmentTimeSql().start} + make_interval(secs => $5::int) <= now() + make_interval(secs => $4::int)
                  AND NOT EXISTS (SELECT 1 FROM ${t.attendance} a WHERE a.shift_assignment_id = sa.id)
               OFFSET 0
             ) n
            WHERE NOT EXISTS (SELECT 1 FROM core.worker_event we WHERE we.event_key = n.event_key)
           UNION ALL
           SELECT clock_out_at + make_interval(hours => $7::int) AS due_at
             FROM ${t.attendance}
            WHERE workspace_id IS NOT NULL AND clock_out_at IS NOT NULL
              AND status IN ('clocked_out', 'under_review', 'approved', 'disputed')
              AND post_shift_completed_at IS NULL
           UNION ALL
           SELECT clock_out_at + make_interval(hours => $8::int) AS due_at
             FROM ${t.attendance}
            WHERE workspace_id IS NOT NULL AND clock_out_at IS NOT NULL
              AND status IN ('clocked_out', 'under_review', 'approved', 'disputed')
              AND post_shift_expired_at IS NULL
         ) d`,
    [
      windows.map((w) => Math.round(w.ms / 1000)),
      windows.map((w) => w.eventKeySlug),
      windows.map((w) => w.requiresNoAttendance),
      BUSINESS_SCAN_FALLBACK_MAX_SECONDS,
      NO_SHOW_GRACE_MINUTES * 60,
      NO_SHOW_REPLAN_LOOKBACK_HOURS,
      POST_SHIFT_COMPLETE_HOURS,
      POST_SHIFT_EXPIRED_HOURS,
    ],
  );
}
