import {
  ATTENDANCE_GUARD_MESSAGE_PREFIX,
  ATTENDANCE_STAFF_CLOCK_IN_COLUMNS,
  ATTENDANCE_STAFF_CLOCK_IN_EARLY_MINUTES,
  ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS,
  ATTENDANCE_STAFF_CLOCK_OUT_GRACE_MINUTES,
  ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION,
  ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL,
  ATTENDANCE_STAFF_PUNCH_TOLERANCE_SECONDS,
  ATTENDANCE_STAFF_PUNCH_WINDOW,
} from '../0-7/attendance-staff-punch-guard';

/**
 * Decision 106 (2026-12-08): the staff punch guard (finding ATT-GUARD, #368: AttendanceStaffPunchGuard1786723220000) extended
 * to the offline provenance columns #353 adds to `attendance` (AttendanceBreaksReceipts1786723520000: offline_recorded,
 * clock_in/out_time_source, clock_in/out_claimed_at). DRAFT — NEW SQL, owner SQL review FIRST; never edited after merge once
 * approved.
 *
 * Without it every staff live clock-in is refused once both migrations have run: `offline_recorded` is NOT NULL DEFAULT false,
 * so the clock-in allow-list (every column outside it must be NULL) sees a non-NULL column it does not know.
 *
 * Same function, same trigger, same callers: `CREATE OR REPLACE` of core.attendance_staff_punch_guard() (owner, ACL and the
 * core.attendance trigger are kept). Owner roles, the Worker, managers and Venue Managers are unchanged. For the staff member
 * the row is about:
 *   - LIVE punch (an INSERT with offline_recorded false; an UPDATE whose clock_out_time_source is NULL or 'server'): exactly
 *     today's rule (the ±120 s server-time window, the live clock-in / clock-out windows), and no claimed time: the time source
 *     is NULL or 'server', the claimed time NULL, offline_recorded unchanged.
 *   - OFFLINE punch (an INSERT with offline_recorded true; an UPDATE whose clock_out_time_source is an offline source), owner
 *     decisions 47 and 58, design D1-D4 and D12 (docs/plans/m4-offline/DESIGN.md), Decision 106 rulings and its review:
 *       (0) D1 / D12: only at a venue with offline attendance enabled (venue.offline_attendance_enabled, as #353's break guard).
 *           While the venue_offline_attendance_disabled CHECK holds, every offline staff punch is refused;
 *       (a) never in the future: the applied time at or before the server time + 120 s;
 *       (b) D3, the schedule clamp: clock-in at or after the booking's effective start (no early allowance), at or before its
 *           effective end; clock-out at or before the effective end (no grace), for every row with offline_recorded set
 *           (an offline clock-in closed by a live clock-out included);
 *       (c) the applied time is the one the design derives (D2-D4, decision 47); a claimed time (`C`) is required:
 *           - trusted clock-in ('offline_anchored'): exactly greatest(claimed, effective start), the claim at or before the
 *             server time + 120 s;
 *           - untrusted clock-in ('offline_untrusted', D4: applied at sync arrival): within ±120 s of the server time and at
 *             or after the effective start;
 *           - clock-out: trusted only ('offline_untrusted' on a staff clock-out is refused, D4), exactly
 *             least(claimed, effective end), the claim at or before the server time + 120 s;
 *       (d) the sync time (created_at for the clock-in, updated_at for the clock-out) within ±120 s of the server time;
 *       (e) the existing review gate, in the database: only on a seat not yet reviewed (shift_assignment.attendance_reviewed_at
 *           IS NULL) whose shift report is not finalised, read under the caller's own RLS. Every seat must be reviewed before
 *           finalise and payroll counts only approved attendance, so an offline row always passes a person first;
 *       (f) offline_recorded never goes from true to false; a live clock-in closed by an offline clock-out sets it true.
 *     The review gate (e) is only as strong as ATT-REF-01: until it lands, a staff session can still rewrite
 *     attendance_reviewed_at and shift_report's status (THREAT-MODEL).
 *     The ticket (decision 58), its validity and the sync delay limits (D5) stay service-enforced (THREAT-MODEL residual).
 *   - BREAK toggle (design §6: break start / end move the attendance between clocked_in and on_break; #368's THREAT-MODEL
 *     requires #353 to admit it): an open row (no clock-out) going clocked_in <-> on_break, nothing else changing but
 *     updated_at, at server time ±120 s. Whether a break was written offline lives in attendance_break.start_source /
 *     end_source, whose guard (core.attendance_break_write_guard) already requires the venue's offline flag for offline_sync.
 *   - The clock-out booking lookup is the staff member's own confirmed booking (the service closes the attendance before it
 *     completes the booking).
 *   - 'manager' is never the time source of a staff member's own write.
 * A refusal is 42501; a sync or server time outside ±120 s is 23514 with constraint attendance_staff_punch_window (as before).
 */
export const ATTENDANCE_TIME_SOURCE_LIVE = 'server';
export const ATTENDANCE_TIME_SOURCE_ANCHORED = 'offline_anchored';
export const ATTENDANCE_TIME_SOURCE_UNANCHORED = 'offline_untrusted';
export const ATTENDANCE_TIME_SOURCE_MANAGER = 'manager';

/** The columns a staff member's own clock-in may set: the live clock-in columns plus #353's clock-in provenance. */
export const ATTENDANCE_STAFF_CLOCK_IN_COLUMNS_OFFLINE = [
  ...ATTENDANCE_STAFF_CLOCK_IN_COLUMNS,
  'offline_recorded',
  'clock_in_time_source',
  'clock_in_claimed_at',
] as const;
/** The columns a staff member's own clock-out may change: the live clock-out columns plus #353's clock-out provenance. */
export const ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS_OFFLINE = [
  ...ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS,
  'offline_recorded',
  'clock_out_time_source',
  'clock_out_claimed_at',
] as const;

const list = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');
const T = ATTENDANCE_STAFF_PUNCH_TOLERANCE_SECONDS;
const E = ATTENDANCE_STAFF_CLOCK_IN_EARLY_MINUTES;
const G = ATTENDANCE_STAFF_CLOCK_OUT_GRACE_MINUTES;
const P = ATTENDANCE_GUARD_MESSAGE_PREFIX;
const LIVE = ATTENDANCE_TIME_SOURCE_LIVE;
const ANCHORED = ATTENDANCE_TIME_SOURCE_ANCHORED;
const UNANCHORED = ATTENDANCE_TIME_SOURCE_UNANCHORED;
const MANAGER = ATTENDANCE_TIME_SOURCE_MANAGER;
/** A Venue Manager of the given shift's venue (manager_venue of this workspace), read under the caller's RLS. $1 = shift id. */
const VENUE_MANAGER_OF_SHIFT = `'SELECT EXISTS (SELECT 1 FROM %I.shift s JOIN %I.manager_venue mv ON mv.venue_id = s.venue_id JOIN core.manager_profile mp ON mp.id = mv.manager_profile_id WHERE s.id = $1 AND mp.user_id = core.current_uid() AND mp.type = ''venue'' AND mp.organisation_id = core.current_org() AND mp.workspace_id = core.current_workspace() AND mv.organisation_id = core.current_org() AND mv.workspace_id = core.current_workspace())', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA`;

/** The replacement trigger function (core-only; every copy's trigger calls it). Owner crewflow and the ACL are kept by REPLACE. */
// sql-injection-reviewed: the function name, column lists, time-source values, constraint name, message prefix, lookup text and numeric limits are constants of this repository; no input reaches this DDL.
export const ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION ${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $guard$
DECLARE
  v_ts timestamptz := pg_catalog.statement_timestamp();
  v_own boolean;
  v_ok boolean;
  v_vm boolean;
  v_start timestamptz;
  v_geofence boolean;
  v_end timestamptz;
  v_break integer;
  v_reviewed boolean;
  v_finalised boolean;
  v_offline boolean;
  c text;
BEGIN
  IF current_user IN ('crewflow'::name, 'rab_secure_owner'::name)
     OR coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  -- Is the caller the staff member this row is about (before or after the change)? Read under the caller's own RLS.
  IF TG_OP = 'INSERT' THEN
    EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM %I.staff_profile sp WHERE sp.id = $1 AND sp.user_id = core.current_uid())', TG_TABLE_SCHEMA)
      INTO v_own USING NEW.staff_profile_id;
  ELSIF TG_OP = 'DELETE' THEN
    EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM %I.staff_profile sp WHERE sp.id = $1 AND sp.user_id = core.current_uid())', TG_TABLE_SCHEMA)
      INTO v_own USING OLD.staff_profile_id;
  ELSE
    EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM %I.staff_profile sp WHERE sp.id IN ($1, $2) AND sp.user_id = core.current_uid())', TG_TABLE_SCHEMA)
      INTO v_own USING OLD.staff_profile_id, NEW.staff_profile_id;
  END IF;

  IF v_own IS NOT TRUE THEN
    -- Not the row's staff member: only the Worker (no user bound), a non-venue manager of this workspace, or a Venue
    -- Manager of the row's shift's venue (before and after the change). Anyone else is refused.
    IF pg_catalog.current_setting('rab.actor_type', true) = 'worker' AND core.current_uid() IS NULL THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;
    SELECT EXISTS (SELECT 1 FROM core.manager_profile mp
                    WHERE mp.user_id = core.current_uid() AND mp.organisation_id = core.current_org()
                      AND mp.workspace_id = core.current_workspace() AND mp.type <> 'venue')
      INTO v_ok;
    IF v_ok IS NOT TRUE THEN
      v_ok := true;
      IF TG_OP IN ('UPDATE', 'DELETE') THEN
        EXECUTE pg_catalog.format(${VENUE_MANAGER_OF_SHIFT}) INTO v_vm USING OLD.shift_id;
        v_ok := v_ok AND coalesce(v_vm, false);
      END IF;
      IF TG_OP IN ('INSERT', 'UPDATE') THEN
        EXECUTE pg_catalog.format(${VENUE_MANAGER_OF_SHIFT}) INTO v_vm USING NEW.shift_id;
        v_ok := v_ok AND coalesce(v_vm, false);
      END IF;
    END IF;
    IF v_ok IS NOT TRUE THEN
      RAISE EXCEPTION '${P}only the staff member it is about, a manager of this workspace, a Venue Manager of its venue or the Worker may write this attendance'
        USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '${P}a staff member cannot delete their own attendance' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Only the columns a clock-in writes may be set; every other column stays empty.
    FOR c IN SELECT k FROM pg_catalog.jsonb_object_keys(pg_catalog.to_jsonb(NEW)) AS j(k) LOOP
      IF NOT (c = ANY (ARRAY[${list(ATTENDANCE_STAFF_CLOCK_IN_COLUMNS_OFFLINE)}]))
         AND pg_catalog.jsonb_typeof(pg_catalog.to_jsonb(NEW) -> c) IS DISTINCT FROM 'null' THEN
        RAISE EXCEPTION '${P}column % must be empty on a staff member''s own clock-in', c USING ERRCODE = '42501';
      END IF;
    END LOOP;
    IF NEW.clock_in_time_source = '${MANAGER}' THEN
      RAISE EXCEPTION '${P}the manager time source is never a staff member''s own punch' USING ERRCODE = '42501';
    END IF;
    -- Their own confirmed booking for this shift: its effective start and end (assignment period, else the shift), the venue's
    -- geofence and offline flag, whether the seat's attendance is already reviewed and whether the shift report is finalised.
    EXECUTE pg_catalog.format('SELECT COALESCE(pg_catalog.lower(sa.period), s.starts_at), COALESCE(pg_catalog.upper(sa.period), s.ends_at), v.enforce_geofence, v.offline_attendance_enabled, sa.attendance_reviewed_at IS NOT NULL, EXISTS (SELECT 1 FROM %I.shift_report r WHERE r.shift_id = s.id AND r.status = ''finalised'') FROM %I.shift_assignment sa JOIN %I.shift s ON s.id = sa.shift_id JOIN %I.venue v ON v.id = s.venue_id WHERE sa.id = $1 AND sa.staff_profile_id = $2 AND sa.shift_id = $3 AND sa.status = ''confirmed''', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, TG_TABLE_SCHEMA)
      INTO v_start, v_end, v_geofence, v_offline, v_reviewed, v_finalised USING NEW.shift_assignment_id, NEW.staff_profile_id, NEW.shift_id;
    IF NOT coalesce(v_start IS NOT NULL AND NEW.status = 'clocked_in' AND NEW.clock_in_method = 'staff'
       AND NEW.clock_in_at >= v_start - pg_catalog.make_interval(mins => ${E})
       AND (NOT NEW.location_verified OR (NEW.clock_in_lat IS NOT NULL AND NEW.clock_in_lng IS NOT NULL AND v_geofence)), false) THEN
      RAISE EXCEPTION '${P}a staff member may insert only their own live clock-in on their confirmed booking, inside its clock-in window' USING ERRCODE = '42501';
    END IF;
    IF NEW.offline_recorded IS NOT TRUE THEN
      -- Live clock-in: no claimed time, the server's time source (or none), at server time.
      IF NOT coalesce(NEW.offline_recorded IS FALSE AND NEW.clock_in_claimed_at IS NULL
         AND (NEW.clock_in_time_source IS NULL OR NEW.clock_in_time_source = '${LIVE}'), false) THEN
        RAISE EXCEPTION '${P}a live staff clock-in carries no claimed time and only the server time source' USING ERRCODE = '42501';
      END IF;
      IF NOT coalesce(pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.clock_in_at - v_ts))) <= ${T}
         AND pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.created_at - v_ts))) <= ${T}, false) THEN
        RAISE EXCEPTION '${P}a staff clock-in must be within ${T} seconds of the server time'
          USING ERRCODE = '23514', CONSTRAINT = '${ATTENDANCE_STAFF_PUNCH_WINDOW}';
      END IF;
      RETURN NEW;
    END IF;
    -- Offline clock-in (Decision 106): only where offline attendance is enabled (D1, D12) ...
    IF NOT coalesce(v_offline, false) THEN
      RAISE EXCEPTION '${P}offline attendance is not enabled at this venue' USING ERRCODE = '42501';
    END IF;
    -- ... with a claimed time and an offline time source; the applied time inside the booking (D3: never before its effective
    -- start, never after its effective end) and never in the future, and exactly the time the design derives: trusted =
    -- greatest(claim, start) with the claim not in the future (D2, D3); untrusted = the sync arrival, never before the start
    -- (D4, decision 47). The start bound and the derived time compare at millisecond precision: the service writes JS Dates
    -- (milliseconds), so a clamp to a microsecond booking bound arrives truncated to the millisecond.
    IF NOT coalesce(NEW.clock_in_claimed_at IS NOT NULL AND NEW.clock_in_time_source IN ('${ANCHORED}', '${UNANCHORED}')
       AND NEW.clock_in_at >= pg_catalog.date_trunc('milliseconds', v_start) AND NEW.clock_in_at <= v_end
       AND NEW.clock_in_at <= v_ts + pg_catalog.make_interval(secs => ${T})
       AND CASE WHEN NEW.clock_in_time_source = '${ANCHORED}'
                THEN NEW.clock_in_claimed_at <= v_ts + pg_catalog.make_interval(secs => ${T})
                     AND pg_catalog.date_trunc('milliseconds', NEW.clock_in_at) = pg_catalog.date_trunc('milliseconds', GREATEST(NEW.clock_in_claimed_at, v_start))
                ELSE pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.clock_in_at - v_ts))) <= ${T} END, false) THEN
      RAISE EXCEPTION '${P}an offline clock-in needs a claimed time, an offline time source and the time its source derives, inside the booking, never in the future'
        USING ERRCODE = '42501';
    END IF;
    IF NOT coalesce(NOT v_reviewed AND NOT v_finalised, false) THEN
      RAISE EXCEPTION '${P}an offline punch is accepted only on a seat not yet reviewed, before the shift report is finalised'
        USING ERRCODE = '42501';
    END IF;
    IF NOT coalesce(pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.created_at - v_ts))) <= ${T}, false) THEN
      RAISE EXCEPTION '${P}an offline clock-in must be synced within ${T} seconds of the server time'
        USING ERRCODE = '23514', CONSTRAINT = '${ATTENDANCE_STAFF_PUNCH_WINDOW}';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE, a break start / end (design §6): an open row moving clocked_in <-> on_break, only status and updated_at changing,
  -- at server time.
  IF OLD.clock_out_at IS NULL AND NEW.clock_out_at IS NULL
     AND ((OLD.status = 'clocked_in' AND NEW.status = 'on_break') OR (OLD.status = 'on_break' AND NEW.status = 'clocked_in')) THEN
    FOR c IN SELECT k FROM pg_catalog.jsonb_object_keys(pg_catalog.to_jsonb(NEW)) AS j(k) LOOP
      IF NOT (c = ANY (ARRAY['status', 'updated_at']))
         AND (pg_catalog.to_jsonb(NEW) -> c) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) -> c) THEN
        RAISE EXCEPTION '${P}column % is not writable by the staff member the row is about', c USING ERRCODE = '42501';
      END IF;
    END LOOP;
    IF NOT coalesce(pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.updated_at - v_ts))) <= ${T}, false) THEN
      RAISE EXCEPTION '${P}a staff break start or end must be within ${T} seconds of the server time'
        USING ERRCODE = '23514', CONSTRAINT = '${ATTENDANCE_STAFF_PUNCH_WINDOW}';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE, a clock-out: only the columns a clock-out writes may change ...
  FOR c IN SELECT k FROM pg_catalog.jsonb_object_keys(pg_catalog.to_jsonb(NEW)) AS j(k) LOOP
    IF NOT (c = ANY (ARRAY[${list(ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS_OFFLINE)}]))
       AND (pg_catalog.to_jsonb(NEW) -> c) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) -> c) THEN
      RAISE EXCEPTION '${P}column % is not writable by the staff member the row is about', c USING ERRCODE = '42501';
    END IF;
  END LOOP;
  IF NEW.clock_out_time_source = '${MANAGER}' THEN
    RAISE EXCEPTION '${P}the manager time source is never a staff member''s own punch' USING ERRCODE = '42501';
  END IF;
  IF NEW.clock_out_time_source = '${UNANCHORED}' THEN
    RAISE EXCEPTION '${P}an offline clock-out without a trusted time is never applied' USING ERRCODE = '42501';
  END IF;
  IF OLD.offline_recorded IS TRUE AND NEW.offline_recorded IS NOT TRUE THEN
    RAISE EXCEPTION '${P}an offline-recorded attendance stays offline-recorded' USING ERRCODE = '42501';
  END IF;
  -- ... and only as that clock-out: an open row closed once, no later than the booking's effective end (assignment period,
  -- else the shift) plus the post-shift grace, with no more worked minutes than computeWorkedMinutes gives (gross rounded
  -- minutes minus the effective scheduled unpaid break, never below zero), and verified only at a venue that enforces its
  -- geofence. The booking is the staff member's own confirmed one (the service closes the attendance before it completes the
  -- booking).
  EXECUTE pg_catalog.format('SELECT COALESCE(sa.break_minutes, s.break_minutes), COALESCE(pg_catalog.upper(sa.period), s.ends_at), v.enforce_geofence, v.offline_attendance_enabled, sa.attendance_reviewed_at IS NOT NULL, EXISTS (SELECT 1 FROM %I.shift_report r WHERE r.shift_id = s.id AND r.status = ''finalised'') FROM %I.shift_assignment sa JOIN %I.shift s ON s.id = sa.shift_id JOIN %I.venue v ON v.id = s.venue_id WHERE sa.id = $1 AND sa.staff_profile_id = $2 AND sa.status = ''confirmed''', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, TG_TABLE_SCHEMA)
    INTO v_break, v_end, v_geofence, v_offline, v_reviewed, v_finalised USING OLD.shift_assignment_id, OLD.staff_profile_id;
  IF NOT coalesce(OLD.status IN ('clocked_in', 'on_break') AND OLD.clock_out_at IS NULL
       AND NEW.status = 'clocked_out' AND NEW.clock_out_method IN ('manual', 'auto_geofence')
       AND NEW.clock_out_at >= NEW.clock_in_at
       AND NEW.clock_out_at <= v_end + pg_catalog.make_interval(mins => ${G})
       AND NEW.worked_minutes >= 0
       AND NEW.worked_minutes <= GREATEST(0, pg_catalog.round(EXTRACT(EPOCH FROM (pg_catalog.date_trunc('milliseconds', NEW.clock_out_at)
             - pg_catalog.date_trunc('milliseconds', NEW.clock_in_at))) / 60) - COALESCE(OLD.break_minutes, v_break))
       AND NEW.earned_pence >= 0
       AND (NEW.location_verified OR NOT OLD.location_verified)
       AND (NOT NEW.location_verified OR OLD.location_verified OR (NEW.clock_out_lat IS NOT NULL AND NEW.clock_out_lng IS NOT NULL AND v_geofence)), false) THEN
    RAISE EXCEPTION '${P}a staff member may only clock out their own open attendance, inside its clock-out window' USING ERRCODE = '42501';
  END IF;
  -- D3: an offline-recorded attendance (its clock-in or this clock-out offline) is clamped to the booking's effective end.
  IF NEW.offline_recorded IS TRUE AND NOT coalesce(NEW.clock_out_at <= v_end, false) THEN
    RAISE EXCEPTION '${P}an offline-recorded clock-out is never later than the booking''s end' USING ERRCODE = '42501';
  END IF;
  IF NEW.clock_out_time_source IS NULL OR NEW.clock_out_time_source = '${LIVE}' THEN
    -- Live clock-out: no claimed time, offline_recorded unchanged, at server time.
    IF NOT coalesce(NEW.clock_out_claimed_at IS NULL AND NEW.offline_recorded = OLD.offline_recorded, false) THEN
      RAISE EXCEPTION '${P}a live staff clock-out carries no claimed time and leaves offline_recorded unchanged' USING ERRCODE = '42501';
    END IF;
    IF NOT coalesce(pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.clock_out_at - v_ts))) <= ${T}, false) THEN
      RAISE EXCEPTION '${P}a staff clock-out must be within ${T} seconds of the server time'
        USING ERRCODE = '23514', CONSTRAINT = '${ATTENDANCE_STAFF_PUNCH_WINDOW}';
    END IF;
    RETURN NEW;
  END IF;
  -- Offline clock-out (Decision 106): only where offline attendance is enabled (D1, D12); trusted time only (D4), a claimed
  -- time not in the future, applied exactly as least(claim, effective end) (D3; compared at millisecond precision, as the
  -- clock-in), offline_recorded set, on a seat not yet reviewed before the report is finalised, synced at server time.
  IF NOT coalesce(v_offline, false) THEN
    RAISE EXCEPTION '${P}offline attendance is not enabled at this venue' USING ERRCODE = '42501';
  END IF;
  IF NOT coalesce(NEW.clock_out_time_source = '${ANCHORED}' AND NEW.offline_recorded IS TRUE AND NEW.clock_out_claimed_at IS NOT NULL
     AND NEW.clock_out_claimed_at <= v_ts + pg_catalog.make_interval(secs => ${T})
     AND pg_catalog.date_trunc('milliseconds', NEW.clock_out_at) = pg_catalog.date_trunc('milliseconds', LEAST(NEW.clock_out_claimed_at, v_end))
     AND NEW.clock_out_at <= v_ts + pg_catalog.make_interval(secs => ${T}), false) THEN
    RAISE EXCEPTION '${P}an offline clock-out needs a trusted time, a claimed time not in the future, the time it derives and offline_recorded set'
      USING ERRCODE = '42501';
  END IF;
  IF NOT coalesce(NOT v_reviewed AND NOT v_finalised, false) THEN
    RAISE EXCEPTION '${P}an offline punch is accepted only on a seat not yet reviewed, before the shift report is finalised'
      USING ERRCODE = '42501';
  END IF;
  IF NOT coalesce(pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.updated_at - v_ts))) <= ${T}, false) THEN
    RAISE EXCEPTION '${P}an offline clock-out must be synced within ${T} seconds of the server time'
      USING ERRCODE = '23514', CONSTRAINT = '${ATTENDANCE_STAFF_PUNCH_WINDOW}';
  END IF;
  RETURN NEW;
END
$guard$`;

/** down(): the #368 function back, by REPLACE (owner, ACL and trigger kept). */
export const ATTENDANCE_STAFF_PUNCH_GUARD_BEFORE_OFFLINE_FUNCTION_SQL = ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL.replace(
  /^CREATE FUNCTION /,
  'CREATE OR REPLACE FUNCTION ',
);

function storedBody(sql: string): string {
  const parts = sql.split('$guard$');
  if (parts.length !== 3) throw new Error('attendance_staff_punch_guard: unexpected function text');
  return parts[1]!;
}

/** The exact function body PostgreSQL stores (pg_proc.prosrc) after this release. */
export function attendanceStaffPunchGuardOfflineBody(): string {
  return storedBody(ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_FUNCTION_SQL);
}
