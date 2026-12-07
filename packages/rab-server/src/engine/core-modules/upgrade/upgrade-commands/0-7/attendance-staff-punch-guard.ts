/**
 * Security finding ATT-GUARD (review of #353, LOW / defence in depth; architecture §5.7 layers 4 and 5). DRAFT — NEW SQL, owner
 * SQL review FIRST; never edited after merge once approved.
 *
 * THE statements, in one place, for every copy of `attendance`:
 *   - `core.attendance` (HWS off: production today): migration AttendanceStaffPunchGuard1786722160000;
 *   - every `workspace_<hex>.attendance` (HWS on): a later workspace command (a structure level of its own, after the levels
 *     the open 0.7.0 PRs hold), importing this sibling file. No command object lives here yet (nothing registered). The
 *     function already resolves its lookups through TG_TABLE_SCHEMA, so that command only has to create the trigger.
 *
 * The gap: `attendance_tenant` (FOR ALL) binds only organisation + workspace, and no trigger or column grant limits what a
 * write may change. A staff member's own database session (the runtime login, their tenant context bound, rab.user_id = their
 * user) could therefore UPDATE their own clock_in_at / clock_out_at / worked_minutes / earned_pence / break_minutes, INSERT a
 * finished attendance with invented times, or DELETE their record and insert a new one. The API never does this (the service
 * writes only server timestamps), but the database itself did not refuse it.
 *
 * What it does: one ROW-level BEFORE INSERT OR UPDATE OR DELETE trigger calling core.attendance_staff_punch_guard(). The guard
 * applies only when the caller IS the staff member the row is about (before or after the change). For that caller exactly the
 * two punches the service performs are admitted, and nothing else:
 *   - INSERT = their own live clock-in (AttendanceService.clockIn): status `clocked_in`, method `staff`, on their own
 *     `confirmed` booking for that shift, clock_in_at within ±120 s of the database's now() (the owner's ±2 minute rule for
 *     staff times, the same constant as #353's break guard), and every clock-out, pay, break, on-behalf and post-shift column
 *     empty;
 *   - UPDATE = their own live clock-out of an OPEN row (AttendanceService.performClockOut, manual or automatic geofence):
 *     `clocked_in` / `on_break` -> `clocked_out`, clock_out_at within ±120 s of now() and not before clock_in_at,
 *     worked_minutes no more than the elapsed whole minutes (rounded up), location_verified never turned off, and only the
 *     columns that UPDATE writes may change (an allow-list: a column added later is frozen for the staff member by default);
 *   - DELETE: refused.
 * Everything else by that caller is refused with 42501 (a time outside the window with 23514, constraint
 * attendance_staff_punch_window, as #353 does). Owner roles (crewflow, rab_secure_owner) and superusers pass: definers,
 * migrations and foreign-key actions, which run as the table owner. Everyone who is NOT the row's staff member passes
 * unchanged: managers' corrections, on-behalf punches, recorded attendance and finalisation, and the Worker (it binds no
 * user, so it is never the subject). Who may touch which ROW is the RLS policy's job (#305 narrows attendance_tenant to
 * staff-own-or-manager); this guard limits WHAT the row's own staff member may write.
 *
 * worked_minutes is bounded, not recomputed: the one calculation stays in @rab/shared duration.ts (CLAUDE.md). earned_pence is
 * not recomputed either: payroll finalisation re-derives it from worked_minutes and the booking's rate snapshot and refuses a
 * mismatch (PayrollService), and payroll_record's INSERT policy requires the figures to mirror the attendance exactly.
 *
 * Reads run under the caller's own RLS (SECURITY INVOKER), as core.payroll_record_guard() and #353's break guard: the
 * caller's own staff_profile row is the one the service itself reads to clock in, so it is visible to them.
 */
export const ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION = 'core.attendance_staff_punch_guard';
export const ATTENDANCE_STAFF_PUNCH_GUARD_TRIGGER = 'attendance_staff_punch_guard';
/** ROW (1) + BEFORE (2) + INSERT (4) + DELETE (8) + UPDATE (16). */
export const ATTENDANCE_STAFF_PUNCH_GUARD_TGTYPE = 31;
/** A staff punch must be this close to the database's now() (owner, 2026-11-21: ±2 minutes; #353 uses the same value). */
export const ATTENDANCE_STAFF_PUNCH_TOLERANCE_SECONDS = 120;
/** The constraint name a time outside the window reports (23514), so a service can map it like #353's break window. */
export const ATTENDANCE_STAFF_PUNCH_WINDOW = 'attendance_staff_punch_window';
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

/** The core-only trigger function (every copy's trigger calls it). Owner crewflow, EXECUTE revoked from PUBLIC. */
// sql-injection-reviewed: the function name, column list, constraint name and tolerance are constants of this file; no input reaches this DDL.
export const ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL = `CREATE FUNCTION ${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $guard$
DECLARE
  v_own boolean;
  v_seat boolean;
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
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'attendance: a staff member cannot delete their own attendance' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM %I.shift_assignment sa WHERE sa.id = $1 AND sa.staff_profile_id = $2 AND sa.shift_id = $3 AND sa.status = ''confirmed'')', TG_TABLE_SCHEMA)
      INTO v_seat USING NEW.shift_assignment_id, NEW.staff_profile_id, NEW.shift_id;
    IF NOT coalesce(v_seat AND NEW.status = 'clocked_in' AND NEW.clock_in_method = 'staff'
       AND NEW.clock_in_by IS NULL AND NEW.clock_in_reason IS NULL
       AND NEW.clock_out_at IS NULL AND NEW.clock_out_lat IS NULL AND NEW.clock_out_lng IS NULL
       AND NEW.clock_out_accuracy_m IS NULL AND NEW.clock_out_method IS NULL AND NEW.clock_out_by IS NULL
       AND NEW.clock_out_reason IS NULL AND NEW.worked_minutes IS NULL AND NEW.earned_pence IS NULL
       AND NEW.break_minutes IS NULL AND NEW.post_shift_completed_at IS NULL AND NEW.post_shift_expired_at IS NULL, false) THEN
      RAISE EXCEPTION 'attendance: a staff member may insert only their own live clock-in on their confirmed booking' USING ERRCODE = '42501';
    END IF;
    IF NOT coalesce(pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.clock_in_at - pg_catalog.now()))) <= ${T}, false) THEN
      RAISE EXCEPTION 'attendance: a staff clock-in must be within ${T} seconds of the server time'
        USING ERRCODE = '23514', CONSTRAINT = '${ATTENDANCE_STAFF_PUNCH_WINDOW}';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: only the columns the live clock-out writes may change ...
  FOR c IN SELECT k FROM pg_catalog.jsonb_object_keys(pg_catalog.to_jsonb(NEW)) AS j(k) LOOP
    IF NOT (c = ANY (ARRAY[${list(ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS)}]))
       AND (pg_catalog.to_jsonb(NEW) -> c) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) -> c) THEN
      RAISE EXCEPTION 'attendance: column % is not writable by the staff member the row is about', c USING ERRCODE = '42501';
    END IF;
  END LOOP;
  -- ... and only as that clock-out: an open row closed once, at server time.
  IF NOT coalesce(OLD.status IN ('clocked_in', 'on_break') AND OLD.clock_out_at IS NULL
       AND NEW.status = 'clocked_out' AND NEW.clock_out_method IN ('manual', 'auto_geofence')
       AND NEW.clock_out_at >= NEW.clock_in_at
       AND NEW.worked_minutes >= 0
       AND NEW.worked_minutes <= pg_catalog.ceil(EXTRACT(EPOCH FROM (NEW.clock_out_at - NEW.clock_in_at)) / 60)
       AND NEW.earned_pence >= 0
       AND (NEW.location_verified OR NOT OLD.location_verified), false) THEN
    RAISE EXCEPTION 'attendance: a staff member may only clock out their own open attendance' USING ERRCODE = '42501';
  END IF;
  IF NOT coalesce(pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.clock_out_at - pg_catalog.now()))) <= ${T}, false) THEN
    RAISE EXCEPTION 'attendance: a staff clock-out must be within ${T} seconds of the server time'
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
