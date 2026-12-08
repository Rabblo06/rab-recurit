import type { WorkspaceUpgradeCommand } from '../workspace-upgrade-command';

/**
 * Security finding ATT-REF-01 (MEDIUM; the #368 re-review, scope widened by the #353 guard review F2; architecture §5.7 layers
 * 4 and 5). NEW SQL, owner SQL review FIRST; never edited after merge once approved.
 *
 * THE statements, in one place, for every copy of the four reference tables the attendance staff-punch guard (#368 / Decision
 * 106) and payroll read:
 *   - `core.shift_assignment`, `core.shift`, `core.venue`, `core.shift_report` (HWS off: production today): migration
 *     StaffWriteGuard1786723610000;
 *   - every `workspace_<hex>` copy (HWS on): the 0.8.0 workspace command at the end of this file (structure level 29), folded
 *     into core.provision_workspace by WorkspaceStaffWriteGuard1786723620000.
 *
 * The gap: shift_assignment_tenant, shift_tenant, venue_tenant and shift_report_tenant are FOR ALL and their WITH CHECK binds
 * organisation and workspace only (1786677200000-ManagerVenueWorkspaceBinding.ts), and no trigger limits what a write may
 * change. A staff member's own database session (the runtime login with their tenant context: the bypass-the-API case the
 * database layers exist for) could therefore widen their own seat's `period`, set `break_minutes = 0`, raise
 * `pay_rate_snapshot_pence`, clear `attendance_reviewed_at`, revive a no-show or cancelled seat, turn a venue's
 * `enforce_geofence` / `offline_attendance_enabled` / geofence off or on, or set a finalised shift_report back to pending and
 * restore it afterwards. #368's punch guard reads exactly these rows to bound a staff clock-out, and payroll re-derives
 * earnings from the seat's rate snapshot. Insert and delete were open the same way (a staff session could insert a confirmed
 * seat of its own with any rate, or delete a finalised report), so the guard covers them too.
 *
 * What it does: one ROW-level BEFORE INSERT OR UPDATE OR DELETE trigger, `staff_write_guard`, on each of the four tables,
 * calling core.staff_write_guard() (SECURITY INVOKER, owner crewflow, no EXECUTE for PUBLIC or crewflow_app: a trigger
 * function needs none at fire time). The function names no schema for the rows it reads (TG_TABLE_SCHEMA), so the same
 * function serves core and every workspace copy. Decision order (the staff session is identified as #368's guard identifies
 * its subject: the user who owns a staff_profile, read under their own RLS):
 *   1. Owner roles (crewflow, rab_secure_owner) and superusers pass: definers, migrations, the HWS cutover copy and
 *      foreign-key actions, which run as the table owner.
 *   2. The Worker passes: rab.actor_type 'worker' with NO user bound (the shift monitor's no-show and roll-ups, the report
 *      jobs, the deadline withdrawal, the cancellation follow-up).
 *   3. A non-venue manager of THIS workspace passes (manager_profile.type <> 'venue'; #368's / payroll_record_select's rule).
 *   4. A Venue Manager of the row's venue passes, before AND after the change (manager_venue of this workspace): the seat's
 *      and the report's venue through their shift, the shift's venue_id, the venue itself. Never on a shift_assignment whose
 *      OLD or NEW staff_profile_id is the caller's own (review F2): a Venue Manager who is also staff falls to step 6 on
 *      their own seat, so they cannot reprice, unbreak or un-review it. A non-venue manager on their own seat is unchanged.
 *   5. A user who is neither a staff member (no staff_profile of theirs visible in this workspace) nor a Venue Manager of this
 *      workspace passes, unchanged: a custom-role workspace member (member invitations create "no staff/manager profile",
 *      member-invitation.service.ts) whose role may carry scheduling or venue permissions; the service and RLS govern them
 *      as before. Unlike attendance (whose RLS already admits only the subject, managers, Venue Managers and the Worker),
 *      these four tables have such writers today.
 *   6. Everyone else (a staff member's session, a Venue Manager outside their venue, or a session with no user bound that
 *      is not the Worker) may make only the writes the service's staff paths make, and nothing else (42501):
 *      - never an INSERT or a DELETE, and never any UPDATE of a venue or a shift_report;
 *      - shift_assignment: only their OWN seat (staff_profile_id is theirs, read under their own RLS), only the columns
 *        STAFF_WRITE_GUARD_ASSIGNMENT_COLUMNS (status and the check-in columns; never period, break_minutes,
 *        pay_rate_snapshot_pence, attendance_reviewed_at / _by, staff_profile_id, shift_id, assigned_by, confirmed_at, ...):
 *          - status only offered -> staff_accepted (OfferService.staffAccept), offered -> declined (OfferService.decline)
 *            and confirmed -> completed (AttendanceService.performClockOut). The first two only once the seat's job_offer
 *            already carries that status (both methods update the offer first); the last only once their attendance on
 *            that seat is clocked out (the service closes the attendance first). No no_show / cancelled / rejected seat
 *            is revived, nothing is confirmed;
 *          - the check-in columns only once, on a confirmed seat not yet checked in (AttendanceService.checkIn's
 *            compare-and-set), with check_in_source 'staff' or 'qr' and checked_in_at within 120 seconds of now() (checkIn
 *            writes now() in the same statement), never a rewrite of a recorded check-in;
 *      - shift: only status (and updated_at), along the two roll-ups a staff path performs:
 *          - partially_filled / fully_filled / confirmed -> in_progress (AttendanceService.markShiftInProgress on a
 *            clock-in), only by a caller with a confirmed seat on that shift whose attendance is clocked in (clockIn saves
 *            the attendance first);
 *          - in_progress -> completed (completeShiftIfSettled on a clock-out, a decline or the lazy offer expiry), only by a
 *            caller holding a seat (any status) on that shift, and only when no seat of the shift is still open
 *            (openSeatSql's rule, read under the caller's RLS as the service reads it).
 * Managers, Venue Managers of the venue, the Worker, definers and foreign-key actions are unchanged. A refusal is 42501 and
 * aborts the statement, so the row is unchanged. Every message starts with `staff write guard: `.
 *
 * Reads run under the caller's own RLS (SECURITY INVOKER), as #368's guard: a row the caller cannot see makes a decision false
 * (fail closed). Residual (THREAT-MODEL): the identification of the Worker relies on rab.actor_type, a GUC the runtime role can
 * set (BC-01, as for #368's guard and the holiday-pay policies).
 */
export const STAFF_WRITE_GUARD_FUNCTION = 'core.staff_write_guard';
export const STAFF_WRITE_GUARD_TRIGGER = 'staff_write_guard';
/** The four guarded tables (core and every workspace copy). */
export const STAFF_WRITE_GUARD_TABLES = ['shift_assignment', 'shift', 'venue', 'shift_report'] as const;
/** ROW (1) + BEFORE (2) + INSERT (4) + DELETE (8) + UPDATE (16), as #368's attendance guard. */
export const STAFF_WRITE_GUARD_TGTYPE = 31;
/** Every guard message starts with this. */
export const STAFF_WRITE_GUARD_MESSAGE_PREFIX = 'staff write guard: ';
/** The check-in columns AttendanceService.checkIn writes (once, on a confirmed seat). */
export const STAFF_WRITE_GUARD_CHECK_IN_COLUMNS = [
  'checked_in_at',
  'check_in_source',
  'check_in_location_verified',
  'check_in_distance_m',
  'check_in_accuracy_m',
  'check_in_captured_at',
] as const;
/** The only shift_assignment columns a staff member's write on their own seat may change (status and the check-in). */
export const STAFF_WRITE_GUARD_ASSIGNMENT_COLUMNS = ['status', ...STAFF_WRITE_GUARD_CHECK_IN_COLUMNS] as const;
/** The only shift columns a staff path may change (the two status roll-ups; TypeORM's @UpdateDateColumn sets updated_at). */
export const STAFF_WRITE_GUARD_SHIFT_COLUMNS = ['status', 'updated_at'] as const;

const list = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');
const P = STAFF_WRITE_GUARD_MESSAGE_PREFIX;
const NEW_CHECK_IN = STAFF_WRITE_GUARD_CHECK_IN_COLUMNS.map((c) => `NEW.${c}`).join(', ');
const OLD_CHECK_IN = STAFF_WRITE_GUARD_CHECK_IN_COLUMNS.map((c) => `OLD.${c}`).join(', ');
/** A Venue Manager of the given shift's venue (manager_venue of this workspace), read under the caller's RLS. $1 = shift id. Same text as #368's. */
const VENUE_MANAGER_OF_SHIFT = `'SELECT EXISTS (SELECT 1 FROM %I.shift s JOIN %I.manager_venue mv ON mv.venue_id = s.venue_id JOIN core.manager_profile mp ON mp.id = mv.manager_profile_id WHERE s.id = $1 AND mp.user_id = core.current_uid() AND mp.type = ''venue'' AND mp.organisation_id = core.current_org() AND mp.workspace_id = core.current_workspace() AND mv.organisation_id = core.current_org() AND mv.workspace_id = core.current_workspace())', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA`;
/** A Venue Manager of the given venue (manager_venue of this workspace), read under the caller's RLS. $1 = venue id. */
const VENUE_MANAGER_OF_VENUE = `'SELECT EXISTS (SELECT 1 FROM %I.manager_venue mv JOIN core.manager_profile mp ON mp.id = mv.manager_profile_id WHERE mv.venue_id = $1 AND mp.user_id = core.current_uid() AND mp.type = ''venue'' AND mp.organisation_id = core.current_org() AND mp.workspace_id = core.current_workspace() AND mv.organisation_id = core.current_org() AND mv.workspace_id = core.current_workspace())', TG_TABLE_SCHEMA`;
/** The caller holds a confirmed seat on the given shift whose attendance is clocked in (clockIn saves the attendance first). $1 = shift id. */
const OWN_CLOCKED_IN_SEAT_ON_SHIFT = `'SELECT EXISTS (SELECT 1 FROM %I.shift_assignment sa JOIN %I.staff_profile sp ON sp.id = sa.staff_profile_id JOIN %I.attendance a ON a.shift_assignment_id = sa.id WHERE sa.shift_id = $1 AND sa.status = ''confirmed'' AND sp.user_id = core.current_uid() AND a.clock_in_at IS NOT NULL)', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, TG_TABLE_SCHEMA`;
/** The caller holds a seat (any status) on the given shift: every staff path to completeShiftIfSettled starts from their own seat. $1 = shift id. */
const OWN_SEAT_ON_SHIFT = `'SELECT EXISTS (SELECT 1 FROM %I.shift_assignment sa JOIN %I.staff_profile sp ON sp.id = sa.staff_profile_id WHERE sa.shift_id = $1 AND sp.user_id = core.current_uid())', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA`;
/** One of the given staff_profile ids is the caller's own (read under their RLS). $1 = uuid[]. */
const OWN_PROFILE_AMONG = `'SELECT EXISTS (SELECT 1 FROM %I.staff_profile sp WHERE sp.id = ANY ($1) AND sp.user_id = core.current_uid())', TG_TABLE_SCHEMA`;
/** The seat's offer already carries the status the seat moves to (staffAccept and decline update the offer first). $1 = seat id, $2 = status. */
const OFFER_IN_STATUS = `'SELECT EXISTS (SELECT 1 FROM %I.job_offer jo WHERE jo.shift_assignment_id = $1 AND jo.status = $2)', TG_TABLE_SCHEMA`;
/** The check-in sources AttendanceService.checkIn writes (the column's CHECK allows exactly these). */
export const STAFF_WRITE_GUARD_CHECK_IN_SOURCES = ['staff', 'qr'] as const;
/** checkIn writes checked_in_at = now() in the same statement; a staff check-in further than this from now() is refused. */
export const STAFF_WRITE_GUARD_CHECK_IN_SKEW_SECONDS = 120;
/**
 * No seat of the given shift is still open: completeShiftIfSettled's rule (openSeatSql in complete-shift-if-settled.ts: offered,
 * staff_accepted or confirmed, an offered seat whose every offer expired counting as closed). $1 = shift id.
 */
const NO_OPEN_SEAT_ON_SHIFT = `'SELECT NOT EXISTS (SELECT 1 FROM %I.shift_assignment sa WHERE sa.shift_id = $1 AND sa.status IN (''offered'', ''staff_accepted'', ''confirmed'') AND NOT (sa.status = ''offered'' AND EXISTS (SELECT 1 FROM %I.job_offer eo WHERE eo.shift_assignment_id = sa.id AND eo.status = ''expired'') AND NOT EXISTS (SELECT 1 FROM %I.job_offer lo WHERE lo.shift_assignment_id = sa.id AND lo.status <> ''expired'')))', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, TG_TABLE_SCHEMA`;

/** The core-only trigger function (every copy's trigger calls it). Owner crewflow, EXECUTE revoked from PUBLIC. */
// sql-injection-reviewed: the function name, column lists, message prefix and lookup texts are constants of this file; no input reaches this DDL.
export const STAFF_WRITE_GUARD_FUNCTION_SQL = `CREATE FUNCTION ${STAFF_WRITE_GUARD_FUNCTION}()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $guard$
DECLARE
  v_ok boolean := false;
  v_vm boolean;
  v_col text;
  v_key uuid;
  v_keys uuid[] := ARRAY[]::uuid[];
  v_subjects uuid[] := ARRAY[]::uuid[];
  c text;
BEGIN
  -- The four reference tables only; on any other table every write is refused (fail closed).
  IF TG_TABLE_NAME IN ('shift_assignment', 'shift_report') THEN
    v_col := 'shift_id';
  ELSIF TG_TABLE_NAME = 'shift' THEN
    v_col := 'venue_id';
  ELSIF TG_TABLE_NAME = 'venue' THEN
    v_col := 'id';
  ELSE
    RAISE EXCEPTION '${P}% is not a guarded table', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  -- 1. Owner roles and superusers: definers, migrations, the HWS cutover copy and foreign-key actions.
  IF current_user IN ('crewflow'::name, 'rab_secure_owner'::name)
     OR coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  -- 2. The Worker (no user bound).
  IF pg_catalog.current_setting('rab.actor_type', true) = 'worker' AND core.current_uid() IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF core.current_uid() IS NOT NULL THEN
    -- 3. A non-venue manager of this workspace.
    SELECT EXISTS (SELECT 1 FROM core.manager_profile mp
                    WHERE mp.user_id = core.current_uid() AND mp.organisation_id = core.current_org()
                      AND mp.workspace_id = core.current_workspace() AND mp.type <> 'venue')
      INTO v_ok;
    -- 4. A Venue Manager of the row's venue, before and after the change.
    IF v_ok IS NOT TRUE THEN
      IF TG_OP IN ('UPDATE', 'DELETE') THEN
        v_keys := v_keys || (pg_catalog.to_jsonb(OLD) ->> v_col)::uuid;
      END IF;
      IF TG_OP IN ('INSERT', 'UPDATE') THEN
        v_keys := v_keys || (pg_catalog.to_jsonb(NEW) ->> v_col)::uuid;
      END IF;
      v_ok := true;
      FOREACH v_key IN ARRAY v_keys LOOP
        IF v_col = 'shift_id' THEN
          EXECUTE pg_catalog.format(${VENUE_MANAGER_OF_SHIFT}) INTO v_vm USING v_key;
        ELSE
          EXECUTE pg_catalog.format(${VENUE_MANAGER_OF_VENUE}) INTO v_vm USING v_key;
        END IF;
        v_ok := v_ok AND coalesce(v_vm, false);
      END LOOP;
      -- ... but never on a seat that is, or becomes, their own: a Venue Manager who is also staff falls to step 6 there.
      IF v_ok IS TRUE AND TG_TABLE_NAME = 'shift_assignment' THEN
        IF TG_OP IN ('UPDATE', 'DELETE') THEN
          v_subjects := v_subjects || (pg_catalog.to_jsonb(OLD) ->> 'staff_profile_id')::uuid;
        END IF;
        IF TG_OP IN ('INSERT', 'UPDATE') THEN
          v_subjects := v_subjects || (pg_catalog.to_jsonb(NEW) ->> 'staff_profile_id')::uuid;
        END IF;
        EXECUTE pg_catalog.format(${OWN_PROFILE_AMONG}) INTO v_vm USING v_subjects;
        IF v_vm IS NOT FALSE THEN
          v_ok := false;
        END IF;
      END IF;
    END IF;
    -- 5. A user who is neither a staff member (no staff_profile of theirs visible) nor a Venue Manager of this workspace
    --    (a custom-role workspace member): unchanged; the service and RLS govern their writes.
    IF v_ok IS NOT TRUE THEN
      EXECUTE pg_catalog.format('SELECT NOT EXISTS (SELECT 1 FROM %I.staff_profile sp WHERE sp.user_id = core.current_uid()) AND NOT EXISTS (SELECT 1 FROM core.manager_profile mp WHERE mp.user_id = core.current_uid() AND mp.organisation_id = core.current_org() AND mp.workspace_id = core.current_workspace() AND mp.type = ''venue'')', TG_TABLE_SCHEMA)
        INTO v_ok;
    END IF;
  END IF;
  IF v_ok IS TRUE THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  -- 6. Anyone else (a staff member's session, a Venue Manager outside their venue, or no user bound and not the Worker):
  --    only the writes the service's staff paths make.
  IF TG_OP <> 'UPDATE' OR TG_TABLE_NAME IN ('venue', 'shift_report') THEN
    RAISE EXCEPTION '${P}only a manager of this workspace, a Venue Manager of its venue or the Worker may % a %', pg_catalog.lower(TG_OP), TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;

  IF TG_TABLE_NAME = 'shift_assignment' THEN
    -- Their own seat (read under their own RLS) ...
    EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM %I.staff_profile sp WHERE sp.id = $1 AND sp.user_id = core.current_uid())', TG_TABLE_SCHEMA)
      INTO v_ok USING OLD.staff_profile_id;
    IF v_ok IS NOT TRUE THEN
      RAISE EXCEPTION '${P}a staff member may write only their own shift_assignment' USING ERRCODE = '42501';
    END IF;
    -- ... only status and the check-in columns (a STORED generated column reads NULL in NEW in a BEFORE trigger and is
    --     derived from the columns checked here, so it is skipped) ...
    FOR c IN SELECT k FROM pg_catalog.jsonb_object_keys(pg_catalog.to_jsonb(NEW)) AS j(k)
             WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = TG_RELID AND a.attname = j.k AND a.attgenerated <> '') LOOP
      IF NOT (c = ANY (ARRAY[${list(STAFF_WRITE_GUARD_ASSIGNMENT_COLUMNS)}]))
         AND (pg_catalog.to_jsonb(NEW) -> c) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) -> c) THEN
        RAISE EXCEPTION '${P}column % of a shift_assignment is not writable by its staff member', c USING ERRCODE = '42501';
      END IF;
    END LOOP;
    -- ... the check-in once, on a confirmed seat not yet checked in ...
    IF (${NEW_CHECK_IN}) IS DISTINCT FROM (${OLD_CHECK_IN})
       AND NOT coalesce(OLD.checked_in_at IS NULL AND OLD.status = 'confirmed' AND NEW.checked_in_at IS NOT NULL
                        AND NEW.check_in_source IN (${list(STAFF_WRITE_GUARD_CHECK_IN_SOURCES)})
                        AND pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.checked_in_at - pg_catalog.now()))) <= ${STAFF_WRITE_GUARD_CHECK_IN_SKEW_SECONDS}, false) THEN
      RAISE EXCEPTION '${P}a staff member may check in only once, on their confirmed seat' USING ERRCODE = '42501';
    END IF;
    -- ... and status only along accept, decline and the clock-out's completion.
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NOT ((OLD.status = 'offered' AND NEW.status IN ('staff_accepted', 'declined')) OR (OLD.status = 'confirmed' AND NEW.status = 'completed')) THEN
      RAISE EXCEPTION '${P}a staff member cannot move their shift_assignment from % to %', OLD.status, NEW.status USING ERRCODE = '42501';
    END IF;
    IF OLD.status = 'offered' AND NEW.status IS DISTINCT FROM OLD.status THEN
      EXECUTE pg_catalog.format(${OFFER_IN_STATUS}) INTO v_ok USING OLD.id, NEW.status;
      IF v_ok IS NOT TRUE THEN
        RAISE EXCEPTION '${P}a staff member answers their seat only through its offer' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF OLD.status = 'confirmed' AND NEW.status = 'completed' THEN
      EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM %I.attendance a WHERE a.shift_assignment_id = $1 AND a.clock_out_at IS NOT NULL)', TG_TABLE_SCHEMA)
        INTO v_ok USING OLD.id;
      IF v_ok IS NOT TRUE THEN
        RAISE EXCEPTION '${P}a staff member completes their seat only by clocking out' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- shift: only status (and updated_at), along the clock-in and completion roll-ups (generated columns such as
  -- search_vector skipped, as above).
  FOR c IN SELECT k FROM pg_catalog.jsonb_object_keys(pg_catalog.to_jsonb(NEW)) AS j(k)
             WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = TG_RELID AND a.attname = j.k AND a.attgenerated <> '') LOOP
    IF NOT (c = ANY (ARRAY[${list(STAFF_WRITE_GUARD_SHIFT_COLUMNS)}]))
       AND (pg_catalog.to_jsonb(NEW) -> c) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) -> c) THEN
      RAISE EXCEPTION '${P}column % of a shift is not writable by a staff member', c USING ERRCODE = '42501';
    END IF;
  END LOOP;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_ok := false;
    IF OLD.status IN ('partially_filled', 'fully_filled', 'confirmed') AND NEW.status = 'in_progress' THEN
      EXECUTE pg_catalog.format(${OWN_CLOCKED_IN_SEAT_ON_SHIFT}) INTO v_ok USING OLD.id;
    ELSIF OLD.status = 'in_progress' AND NEW.status = 'completed' THEN
      EXECUTE pg_catalog.format(${OWN_SEAT_ON_SHIFT}) INTO v_ok USING OLD.id;
      IF v_ok IS TRUE THEN
        EXECUTE pg_catalog.format(${NO_OPEN_SEAT_ON_SHIFT}) INTO v_ok USING OLD.id;
      END IF;
    END IF;
    IF v_ok IS NOT TRUE THEN
      RAISE EXCEPTION '${P}a staff member cannot move a shift from % to %', OLD.status, NEW.status USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$guard$`;

/** The exact function body PostgreSQL stores (pg_proc.prosrc): the text between the two $guard$ markers. */
export function staffWriteGuardBody(): string {
  const parts = STAFF_WRITE_GUARD_FUNCTION_SQL.split('$guard$');
  if (parts.length !== 3) throw new Error('staff_write_guard: unexpected function text');
  return parts[1]!;
}

function checkedSchema(schema: string): string {
  if (schema !== 'core' && !/^workspace_[0-9a-f]{32}$/.test(schema)) throw new Error('Invalid workspace schema');
  return schema;
}

/** The guard trigger on the four tables of one schema ('core' or a validated workspace schema), each created only when missing. */
export function staffWriteGuardTriggerSql(schema: string): string {
  const s = checkedSchema(schema);
  const body = STAFF_WRITE_GUARD_TABLES.map((table) => {
    const t = `"${s}".${table}`;
    // sql-injection-reviewed: t is built from the validated schema above and a table name constant of this file; the trigger and function names are constants of this file.
    return `  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = '${t}'::pg_catalog.regclass AND t.tgname = '${STAFF_WRITE_GUARD_TRIGGER}') THEN
    CREATE TRIGGER ${STAFF_WRITE_GUARD_TRIGGER} BEFORE INSERT OR UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION ${STAFF_WRITE_GUARD_FUNCTION}();
  END IF;`;
  }).join('\n');
  return `DO $staff_write_guard$
BEGIN
${body}
END
$staff_write_guard$`;
}

/** down() only: the four triggers dropped (the state before). */
export function staffWriteGuardTriggerDownSql(schema: string): string {
  const s = checkedSchema(schema);
  // sql-injection-reviewed: the schema is validated; the trigger and table names are constants of this file.
  return STAFF_WRITE_GUARD_TABLES.map((table) => `DROP TRIGGER IF EXISTS ${STAFF_WRITE_GUARD_TRIGGER} ON "${s}".${table}`).join(';\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// Release 0.8.0, workspace structure level 29 (ATT-REF-01: the core guard alone leaves every HWS-on copy of the four tables
// unguarded). NEW SQL, owner SQL review FIRST. The core copies got the function and their triggers (StaffWriteGuard1786723610000).
// This command applies to every existing READY workspace schema exactly the trigger statement the core copies got
// (staffWriteGuardTriggerSql, each trigger created only when missing), calling the SAME core function (it names no schema).
// Additive: nothing is dropped (no mayDrop), no grant / table / index / key / CHECK / policy change, so
// core.verify_workspace_schema_v1 is unchanged. WorkspaceStaffWriteGuard1786723620000 folds the same statement into
// core.provision_workspace so new workspaces are built at level 29.
// 0.8.0 is not published yet (CREWFLOW_PREVIOUS_VERSIONS ends at 0.7.0; published-steps.ts "being prepared"), so the level joins
// the 0.8.0 bucket instead of a new release: a patch (0.8.1) can carry no command, and 0.9.0 would add an upgrade hop for a
// release nobody runs yet. It runs after 0.8.0's SyncStandardObjects (1786723550000): it changes no column, so that sync's
// catalog check is the same at level 28 and 29.

export const STAFF_WRITE_GUARD_TIMESTAMP = 1786723620000;

/** The level-29 statements for one workspace schema (a validated `workspace_<32 hex>` name; 'core' is refused here). */
export function workspaceStaffWriteGuardSql(schema: string): string {
  if (!/^workspace_[0-9a-f]{32}$/.test(schema)) throw new Error('Invalid workspace schema');
  return staffWriteGuardTriggerSql(schema);
}

/**
 * Expected `core.workspace_schema_fingerprint_v2` of a level-29 workspace per PostgreSQL major. Measured, never derived
 * (the CI owner-login fingerprints job, generate-workspace-fingerprints.ts, on PR #381 at 93b83bb6b, 2026-12-08; also printed
 * by ws-staff-write-guard.integration.spec.ts `[l29-fp]`).
 */
export const STAFF_WRITE_GUARD_FINGERPRINTS_V2: Readonly<Partial<Record<16 | 17 | 18, string>>> = Object.freeze({
  16: 'a103002f15e593fb17715a641deb9ebdf98f5f70064ade2262345d65d963c366',
  17: '135a202ad2f62119f50a7bde121302f690838b204a7a96966c0f5cd3be7618b8',
  18: '9d88b916215dc09af558865a938546d1bd3032aff54208ae74e98e9b920bc69c',
});

export const STAFF_WRITE_GUARD_PROVISION_LITERAL = 'db:provision_workspace@WorkspaceStaffWriteGuard1786723620000';

export const STAFF_WRITE_GUARD: WorkspaceUpgradeCommand = Object.freeze({
  kind: 'workspace',
  name: 'StaffWriteGuard',
  timestamp: STAFF_WRITE_GUARD_TIMESTAMP,
  sql: workspaceStaffWriteGuardSql,
  structure: Object.freeze({
    level: 29,
    fingerprints: STAFF_WRITE_GUARD_FINGERPRINTS_V2,
    provisionFunctionLiteral: STAFF_WRITE_GUARD_PROVISION_LITERAL,
  }),
});
