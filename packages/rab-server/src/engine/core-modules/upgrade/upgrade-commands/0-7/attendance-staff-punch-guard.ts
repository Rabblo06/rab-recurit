/**
 * Security finding ATT-GUARD (review of #353, LOW / defence in depth; architecture §5.7 layers 4 and 5), with the #368 review
 * follow-ups (2026-12-07). DRAFT — NEW SQL, owner SQL review FIRST; never edited after merge once approved.
 *
 * THE statements, in one place, for every copy of `attendance`:
 *   - `core.attendance` (HWS off: production today): migration AttendanceStaffPunchGuard1786722160000;
 *   - every `workspace_<hex>.attendance` (HWS on): a later workspace command (a structure level of its own, after the levels
 *     the open 0.7.0 PRs hold), importing this sibling file. No command object lives here yet (nothing registered). The
 *     function already resolves its lookups through TG_TABLE_SCHEMA, so that command only has to create the trigger.
 *
 * The gap: `attendance_tenant` (FOR ALL) binds only organisation + workspace, and no trigger or column grant limits what a
 * write may change. Any session of the workspace (the runtime login, a tenant context bound) could therefore UPDATE, INSERT
 * or DELETE any attendance row: a staff member rewriting their own clock_in_at / worked_minutes / earned_pence, or a
 * colleague's row. The API never does this (the service writes only server timestamps and scopes every write), but the
 * database itself did not refuse it.
 *
 * What it does: one ROW-level BEFORE INSERT OR UPDATE OR DELETE trigger calling core.attendance_staff_punch_guard().
 *   1. Owner roles (crewflow, rab_secure_owner) and superusers pass: definers, migrations and foreign-key actions, which run
 *      as the table owner.
 *   2. The caller IS the staff member the row is about (before or after the change): exactly the two punches the service
 *      performs are admitted, nothing else (DELETE refused):
 *      - INSERT = their own live clock-in (AttendanceService.clockIn): their own `confirmed` booking for that shift; status
 *        `clocked_in`, method `staff`; clock_in_at no earlier than the booking's effective start minus
 *        ATTENDANCE_STAFF_CLOCK_IN_EARLY_MINUTES (assertClockWindow's opening); location_verified only with clock-in
 *        coordinates at a venue that enforces its geofence (verifyLocation never verifies otherwise); only the columns
 *        clockIn writes may be set (an allow-list: every other column must be NULL, so a column added later is empty for a
 *        staff insert by default); clock_in_at and created_at within ±120 s of the statement's server time;
 *      - UPDATE = their own live clock-out of an OPEN row (AttendanceService.performClockOut, manual or automatic geofence):
 *        `clocked_in` / `on_break` -> `clocked_out`, clock_out_at within ±120 s of the statement's server time and not
 *        before clock_in_at nor later than the booking's effective end plus ATTENDANCE_STAFF_CLOCK_OUT_GRACE_MINUTES
 *        (assertClockWindow's closing), worked_minutes no more than @rab/shared computeWorkedMinutes gives for these two stamps and
 *        the effective scheduled break (the same rule, see below), location_verified never turned off and turned on only
 *        with clock-out coordinates at a venue that enforces its geofence, and only the columns that UPDATE writes may change (an allow-list).
 *   3. Anyone else must positively be one of: the Worker (rab.actor_type 'worker' with NO user bound: the attendance
 *      monitor, the post-shift lifecycle); a non-venue manager of THIS workspace (manager_profile.type <> 'venue',
 *      payroll_record_select's payrollManager); a Venue Manager of the row's shift's venue (before and after the change:
 *      manager_venue of this workspace). Everyone else is refused (42501), so Staff C can no longer write Staff A's row.
 *      The three clauses are #305's attendance_tenant predicate (the row scope that PR adds as RLS), applied here to writes.
 * A refusal is 42501; a staff stamp outside the window is 23514 with constraint attendance_staff_punch_window (as #353's
 * break window). Every message starts with `attendance: ` so AttendanceService can map them to 409 (never a 500).
 *
 * worked_minutes: the bound is computeWorkedMinutes exactly as performClockOut calls it: gross = round(elapsed ms / 60000)
 * (elapsed from millisecond-truncated stamps, as the JavaScript Dates the service holds), unpaid break =
 * attendance.break_minutes ?? shift_assignment.break_minutes ?? shift.break_minutes (no recorded breaks exist before #353,
 * breaksPaidByDefault is not passed), worked = max(0, gross - break). The guard does not recompute the stored value; it only
 * refuses more than that. earned_pence is not recomputed either: payroll finalisation re-derives it from worked_minutes and
 * the booking's rate snapshot and refuses a mismatch (PayrollService), and payroll_record's INSERT policy requires the
 * figures to mirror the attendance exactly.
 *
 * Reads run under the caller's own RLS (SECURITY INVOKER), as core.payroll_record_guard() and #353's break guard: the rows
 * looked up (their own staff_profile, booking, shift, venue; a manager's own manager_profile and manager_venue rows) are
 * the ones the service itself reads on the same path. A row the caller cannot see makes the decision false (fail closed).
 */
export const ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION = 'core.attendance_staff_punch_guard';
export const ATTENDANCE_STAFF_PUNCH_GUARD_TRIGGER = 'attendance_staff_punch_guard';
/** ROW (1) + BEFORE (2) + INSERT (4) + DELETE (8) + UPDATE (16). */
export const ATTENDANCE_STAFF_PUNCH_GUARD_TGTYPE = 31;
/** A staff punch must be this close to the statement's server time (owner, 2026-11-21: ±2 minutes; #353 uses the same value). */
export const ATTENDANCE_STAFF_PUNCH_TOLERANCE_SECONDS = 120;
/**
 * The earliest a staff member may clock in, in minutes before their booking's effective start: CLOCK_IN_EARLY_MINUTES'
 * default, which assertClockWindow uses. The environment refuses to boot with a larger CLOCK_IN_EARLY_MINUTES
 * (env.validation.ts), so the API never admits a clock-in this guard refuses; raising it needs a migration replacing the guard.
 */
export const ATTENDANCE_STAFF_CLOCK_IN_EARLY_MINUTES = 15;
/**
 * The latest a staff member may clock themselves out, in minutes after their booking's effective end:
 * QR_POST_SHIFT_GRACE_MINUTES' default, with which assertClockWindow closes the clock window. The environment refuses to boot
 * with a larger QR_POST_SHIFT_GRACE_MINUTES (env.validation.ts); raising it needs a migration replacing the guard.
 */
export const ATTENDANCE_STAFF_CLOCK_OUT_GRACE_MINUTES = 120;
/** The constraint name a time outside the window reports (23514), so a service can map it like #353's break window. */
export const ATTENDANCE_STAFF_PUNCH_WINDOW = 'attendance_staff_punch_window';
/** Every guard message starts with this, so the service can tell the guard's 42501 from any other. */
export const ATTENDANCE_GUARD_MESSAGE_PREFIX = 'attendance: ';
/** The only columns the staff member's own clock-in may set (exactly what clockIn's INSERT writes, plus the defaults). */
export const ATTENDANCE_STAFF_CLOCK_IN_COLUMNS = [
  'id',
  'organisation_id',
  'workspace_id',
  'shift_assignment_id',
  'shift_id',
  'staff_profile_id',
  'clock_in_at',
  'status',
  'clock_in_lat',
  'clock_in_lng',
  'clock_in_accuracy_m',
  'location_verified',
  'clock_in_method',
  'clock_in_captured_at',
  'created_at',
  'updated_at',
] as const;
/** The only columns the staff member's own clock-out may change (exactly what performClockOut's UPDATE writes). */
export const ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS = [
  'status',
  'clock_out_at',
  'worked_minutes',
  'earned_pence',
  'clock_out_lat',
  'clock_out_lng',
  'clock_out_accuracy_m',
  'location_verified',
  'clock_out_method',
  'updated_at',
] as const;

const list = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');
const T = ATTENDANCE_STAFF_PUNCH_TOLERANCE_SECONDS;
const E = ATTENDANCE_STAFF_CLOCK_IN_EARLY_MINUTES;
const G = ATTENDANCE_STAFF_CLOCK_OUT_GRACE_MINUTES;
const P = ATTENDANCE_GUARD_MESSAGE_PREFIX;
/** A Venue Manager of the given shift's venue (manager_venue of this workspace), read under the caller's RLS. $1 = shift id. */
const VENUE_MANAGER_OF_SHIFT = `'SELECT EXISTS (SELECT 1 FROM %I.shift s JOIN %I.manager_venue mv ON mv.venue_id = s.venue_id JOIN core.manager_profile mp ON mp.id = mv.manager_profile_id WHERE s.id = $1 AND mp.user_id = core.current_uid() AND mp.type = ''venue'' AND mp.organisation_id = core.current_org() AND mp.workspace_id = core.current_workspace() AND mv.organisation_id = core.current_org() AND mv.workspace_id = core.current_workspace())', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA`;

/** The core-only trigger function (every copy's trigger calls it). Owner crewflow, EXECUTE revoked from PUBLIC. */
// sql-injection-reviewed: the function name, column lists, constraint name, message prefix, lookup text and numeric limits are constants of this file; no input reaches this DDL.
export const ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL = `CREATE FUNCTION ${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}()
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
    -- Only the columns the live clock-in writes may be set; every other column stays empty.
    FOR c IN SELECT k FROM pg_catalog.jsonb_object_keys(pg_catalog.to_jsonb(NEW)) AS j(k) LOOP
      IF NOT (c = ANY (ARRAY[${list(ATTENDANCE_STAFF_CLOCK_IN_COLUMNS)}]))
         AND pg_catalog.jsonb_typeof(pg_catalog.to_jsonb(NEW) -> c) IS DISTINCT FROM 'null' THEN
        RAISE EXCEPTION '${P}column % must be empty on a staff member''s own clock-in', c USING ERRCODE = '42501';
      END IF;
    END LOOP;
    -- Their own confirmed booking for this shift: its effective start (assignment period, else the shift) and the venue's geofence.
    EXECUTE pg_catalog.format('SELECT COALESCE(pg_catalog.lower(sa.period), s.starts_at), v.enforce_geofence FROM %I.shift_assignment sa JOIN %I.shift s ON s.id = sa.shift_id JOIN %I.venue v ON v.id = s.venue_id WHERE sa.id = $1 AND sa.staff_profile_id = $2 AND sa.shift_id = $3 AND sa.status = ''confirmed''', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, TG_TABLE_SCHEMA)
      INTO v_start, v_geofence USING NEW.shift_assignment_id, NEW.staff_profile_id, NEW.shift_id;
    IF NOT coalesce(v_start IS NOT NULL AND NEW.status = 'clocked_in' AND NEW.clock_in_method = 'staff'
       AND NEW.clock_in_at >= v_start - pg_catalog.make_interval(mins => ${E})
       AND (NOT NEW.location_verified OR (NEW.clock_in_lat IS NOT NULL AND NEW.clock_in_lng IS NOT NULL AND v_geofence)), false) THEN
      RAISE EXCEPTION '${P}a staff member may insert only their own live clock-in on their confirmed booking, inside its clock-in window' USING ERRCODE = '42501';
    END IF;
    IF NOT coalesce(pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.clock_in_at - v_ts))) <= ${T}
       AND pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.created_at - v_ts))) <= ${T}, false) THEN
      RAISE EXCEPTION '${P}a staff clock-in must be within ${T} seconds of the server time'
        USING ERRCODE = '23514', CONSTRAINT = '${ATTENDANCE_STAFF_PUNCH_WINDOW}';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: only the columns the live clock-out writes may change ...
  FOR c IN SELECT k FROM pg_catalog.jsonb_object_keys(pg_catalog.to_jsonb(NEW)) AS j(k) LOOP
    IF NOT (c = ANY (ARRAY[${list(ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS)}]))
       AND (pg_catalog.to_jsonb(NEW) -> c) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) -> c) THEN
      RAISE EXCEPTION '${P}column % is not writable by the staff member the row is about', c USING ERRCODE = '42501';
    END IF;
  END LOOP;
  -- ... and only as that clock-out: an open row closed once, at server time, no later than the booking's effective end
  -- (assignment period, else the shift) plus the post-shift grace, with no more worked minutes than computeWorkedMinutes
  -- gives (gross rounded minutes minus the effective scheduled unpaid break, never below zero), and verified only at a
  -- venue that enforces its geofence.
  EXECUTE pg_catalog.format('SELECT COALESCE(sa.break_minutes, s.break_minutes), COALESCE(pg_catalog.upper(sa.period), s.ends_at), v.enforce_geofence FROM %I.shift_assignment sa JOIN %I.shift s ON s.id = sa.shift_id JOIN %I.venue v ON v.id = s.venue_id WHERE sa.id = $1', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, TG_TABLE_SCHEMA)
    INTO v_break, v_end, v_geofence USING OLD.shift_assignment_id;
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
  IF NOT coalesce(pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.clock_out_at - v_ts))) <= ${T}, false) THEN
    RAISE EXCEPTION '${P}a staff clock-out must be within ${T} seconds of the server time'
      USING ERRCODE = '23514', CONSTRAINT = '${ATTENDANCE_STAFF_PUNCH_WINDOW}';
  END IF;
  RETURN NEW;
END
$guard$`;

/** The exact function body PostgreSQL stores (pg_proc.prosrc): the text between the two $guard$ markers. */
export function attendanceStaffPunchGuardBody(): string {
  const parts = ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL.split('$guard$');
  if (parts.length !== 3) throw new Error('attendance_staff_punch_guard: unexpected function text');
  return parts[1]!;
}

function checkedSchema(schema: string): string {
  if (schema !== 'core' && !/^workspace_[0-9a-f]{32}$/.test(schema)) throw new Error('Invalid workspace schema');
  return schema;
}

/** The guard trigger for one schema ('core' or a validated workspace schema), created only when missing. */
export function attendanceStaffPunchGuardTriggerSql(schema: string): string {
  const t = `"${checkedSchema(schema)}".attendance`;
  // sql-injection-reviewed: t is built from the validated schema above; the trigger and function names are constants of this file.
  return `DO $staff_punch_guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = '${t}'::pg_catalog.regclass AND t.tgname = '${ATTENDANCE_STAFF_PUNCH_GUARD_TRIGGER}') THEN
    CREATE TRIGGER ${ATTENDANCE_STAFF_PUNCH_GUARD_TRIGGER} BEFORE INSERT OR UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION ${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}();
  END IF;
END
$staff_punch_guard$`;
}

/** down() only: the trigger dropped (the state before). */
export function attendanceStaffPunchGuardTriggerDownSql(schema: string): string {
  // sql-injection-reviewed: the schema is validated; the trigger name is a constant of this file.
  return `DROP TRIGGER IF EXISTS ${ATTENDANCE_STAFF_PUNCH_GUARD_TRIGGER} ON "${checkedSchema(schema)}".attendance`;
}
