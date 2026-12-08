import {
  ATTENDANCE_GUARD_MESSAGE_PREFIX,
  ATTENDANCE_STAFF_PUNCH_WINDOW,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-punch-guard';
import { AttendancePunchWindowException, AttendanceWriteRefusedException } from '../exceptions/attendance.exceptions';

/** Postgres SQLSTATEs the attendance guard raises. */
const CHECK_VIOLATION = '23514';
const INSUFFICIENT_PRIVILEGE = '42501';

/**
 * ATT-GUARD (#368 review): the HTTP response for a refusal by core.attendance_staff_punch_guard, so a user never sees a 500.
 *   23514 `attendance_staff_punch_window` (a staff stamp outside ±120 s of the server time)  -> 409 ATTENDANCE_PUNCH_WINDOW
 *   42501 with a message starting `attendance: ` (any other guard refusal)                  -> 409 ATTENDANCE_WRITE_REFUSED
 * Anything else (including an RLS 42501 that is not the guard's) is returned unchanged for the caller to rethrow.
 */
export function mapAttendanceGuardError(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return error;
  const { code, constraint, message } = error as { code?: unknown; constraint?: unknown; message?: unknown };
  if (code === CHECK_VIOLATION && constraint === ATTENDANCE_STAFF_PUNCH_WINDOW) return new AttendancePunchWindowException();
  if (code === INSUFFICIENT_PRIVILEGE && typeof message === 'string' && message.startsWith(ATTENDANCE_GUARD_MESSAGE_PREFIX)) {
    return new AttendanceWriteRefusedException();
  }
  return error;
}
