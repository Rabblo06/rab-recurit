import { HttpException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';

import { AttendancePunchWindowException, AttendanceWriteRefusedException } from '../exceptions/attendance.exceptions';
import { mapAttendanceGuardError } from './attendance-guard-errors';

/** A TypeORM QueryFailedError carrying a pg driver error, as `manager.query` / `manager.save` throw it. */
const dbError = (fields: { code: string; message: string; constraint?: string }) =>
  new QueryFailedError('UPDATE attendance ...', [], Object.assign(new Error(fields.message), fields));

const response = (e: unknown) => {
  expect(e).toBeInstanceOf(HttpException);
  return { status: (e as HttpException).getStatus(), body: (e as HttpException).getResponse() };
};

/** ATT-GUARD (#368 review): the database guard's refusals reach the user as 409s, never as a 500. */
describe('mapAttendanceGuardError', () => {
  it('maps the punch window (23514 attendance_staff_punch_window) to 409 ATTENDANCE_PUNCH_WINDOW', () => {
    const mapped = mapAttendanceGuardError(
      dbError({ code: '23514', constraint: 'attendance_staff_punch_window', message: 'attendance: a staff clock-out must be within 120 seconds of the server time' }),
    );
    expect(mapped).toBeInstanceOf(AttendancePunchWindowException);
    expect(response(mapped)).toEqual({ status: 409, body: expect.objectContaining({ code: 'ATTENDANCE_PUNCH_WINDOW' }) });
  });

  it("maps the guard's 42501 (message `attendance: ...`) to 409 ATTENDANCE_WRITE_REFUSED without echoing the database text", () => {
    const mapped = mapAttendanceGuardError(dbError({ code: '42501', message: 'attendance: column clock_in_at is not writable by the staff member the row is about' }));
    expect(mapped).toBeInstanceOf(AttendanceWriteRefusedException);
    const { status, body } = response(mapped);
    expect(status).toBe(409);
    expect(body).toMatchObject({ code: 'ATTENDANCE_WRITE_REFUSED' });
    expect(JSON.stringify(body)).not.toContain('clock_in_at');
  });

  it('leaves every other error unchanged (an RLS 42501 that is not the guard, another check constraint, a non-database error)', () => {
    const rls = dbError({ code: '42501', message: 'new row violates row-level security policy for table "attendance"' });
    const otherCheck = dbError({ code: '23514', constraint: 'attendance_post_shift_order', message: 'new row violates check constraint' });
    const plain = new Error('boom');
    expect(mapAttendanceGuardError(rls)).toBe(rls);
    expect(mapAttendanceGuardError(otherCheck)).toBe(otherCheck);
    expect(mapAttendanceGuardError(plain)).toBe(plain);
    expect(mapAttendanceGuardError(null)).toBeNull();
    expect(mapAttendanceGuardError('text')).toBe('text');
  });
});
