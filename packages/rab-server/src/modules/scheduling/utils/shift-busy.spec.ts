import { ConflictException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';

import { isStatementTimeout, lockOrShiftBusy, SHIFT_BUSY_MESSAGE } from './shift-busy';

/** H154 A0 (owner 2026-12-29 13:30): a cancel / QR rotation that waits out the statement timeout is 409 SHIFT_BUSY. */
describe('shift-busy (H154 A0)', () => {
  const pgError = (code: string, message: string) => Object.assign(new Error(message), { code, severity: 'ERROR' });
  const wrapped = (driverError: Error) => new QueryFailedError('SELECT status FROM x WHERE id = $1 AND organisation_id = $2 FOR UPDATE', ['a', 'b'], driverError);

  it('recognises the server statement_timeout (57014), raw and wrapped by TypeORM', () => {
    expect(isStatementTimeout(pgError('57014', 'canceling statement due to statement timeout'))).toBe(true);
    expect(isStatementTimeout(wrapped(pgError('57014', 'canceling statement due to statement timeout')))).toBe(true);
  });

  it("recognises node-postgres's client query_timeout (no SQLSTATE), raw and wrapped", () => {
    expect(isStatementTimeout(new Error('Query read timeout'))).toBe(true);
    expect(isStatementTimeout(wrapped(new Error('Query read timeout')))).toBe(true);
  });

  it('does not treat any other failure as busy: deadlock, lock_not_available, unique violation, a coded error with the same text, non-errors', () => {
    for (const code of ['40P01', '55P03', '23505', '40001']) expect(isStatementTimeout(wrapped(pgError(code, 'x')))).toBe(false);
    expect(isStatementTimeout(pgError('08006', 'Query read timeout'))).toBe(false);
    expect(isStatementTimeout(new Error('Connection terminated'))).toBe(false);
    for (const value of [null, undefined, '57014', 57014, {}]) expect(isStatementTimeout(value)).toBe(false);
  });

  it('lockOrShiftBusy: a timeout becomes 409 SHIFT_BUSY with the exact owner text; any other error is rethrown unchanged; success passes through', async () => {
    const busy = await lockOrShiftBusy(() => Promise.reject(wrapped(pgError('57014', 'canceling statement due to statement timeout')))).catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(ConflictException);
    expect((busy as ConflictException).getStatus()).toBe(409);
    expect((busy as ConflictException).getResponse()).toEqual({ code: 'SHIFT_BUSY', message: 'Staff are clocking in on this shift right now. Try again in a few seconds.' });
    expect(SHIFT_BUSY_MESSAGE).toBe('Staff are clocking in on this shift right now. Try again in a few seconds.');
    const other = wrapped(pgError('40P01', 'deadlock detected'));
    await expect(lockOrShiftBusy(() => Promise.reject(other))).rejects.toBe(other);
    await expect(lockOrShiftBusy(() => Promise.resolve('in_progress'))).resolves.toBe('in_progress');
  });
});
