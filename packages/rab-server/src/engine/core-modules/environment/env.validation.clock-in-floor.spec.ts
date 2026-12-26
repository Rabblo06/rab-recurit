import { validate } from './env.validation';

/**
 * Owner decision 2026-11-15: CLOCK_IN_CONFIRM_FLOOR_HOURS is the hard floor for a manager-entered clock-in (always
 * refused earlier than own start minus this many hours, even with the confirmation). Whole hours 1..48, default 12;
 * anything else refuses to boot.
 */
const base = { PG_DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };

describe('CLOCK_IN_CONFIRM_FLOOR_HOURS', () => {
  it('defaults to 12 hours', () => {
    expect(validate({ ...base }).CLOCK_IN_CONFIRM_FLOOR_HOURS).toBe(12);
  });

  it('accepts the boundaries 1 and 48', () => {
    expect(validate({ ...base, CLOCK_IN_CONFIRM_FLOOR_HOURS: '1' }).CLOCK_IN_CONFIRM_FLOOR_HOURS).toBe(1);
    expect(validate({ ...base, CLOCK_IN_CONFIRM_FLOOR_HOURS: '48' }).CLOCK_IN_CONFIRM_FLOOR_HOURS).toBe(48);
  });

  it.each(['0', '49', '-1', '1.5', 'abc'])('refuses CLOCK_IN_CONFIRM_FLOOR_HOURS=%p', (value) => {
    expect(() => validate({ ...base, CLOCK_IN_CONFIRM_FLOOR_HOURS: value })).toThrow(/CLOCK_IN_CONFIRM_FLOOR_HOURS/);
  });

  it('refuses a floor at or inside the normal clock-in allowance; inside the floor is fine', () => {
    expect(() => validate({ ...base, CLOCK_IN_CONFIRM_FLOOR_HOURS: '1', CLOCK_IN_EARLY_MINUTES: '60' })).toThrow(
      /CLOCK_IN_CONFIRM_FLOOR_HOURS x 60 must be greater than CLOCK_IN_EARLY_MINUTES/,
    );
    expect(() => validate({ ...base, CLOCK_IN_CONFIRM_FLOOR_HOURS: '2', CLOCK_IN_EARLY_MINUTES: '180' })).toThrow(/CLOCK_IN_CONFIRM_FLOOR_HOURS/);
    // ATT-GUARD (#368): the allowance itself is capped at 15 minutes (below), so the largest allowance is well inside a 1 h floor.
    expect(validate({ ...base, CLOCK_IN_CONFIRM_FLOOR_HOURS: '1', CLOCK_IN_EARLY_MINUTES: '15' }).CLOCK_IN_EARLY_MINUTES).toBe(15);
  });
});

/**
 * ATT-GUARD (#368 review): core.attendance_staff_punch_guard refuses a staff clock-in earlier than the booking's start minus
 * 15 minutes, so a larger CLOCK_IN_EARLY_MINUTES (which the API would honour) refuses to boot instead.
 */
describe('CLOCK_IN_EARLY_MINUTES ceiling (the database staff clock-in guard)', () => {
  it('defaults to the ceiling and accepts anything up to it', () => {
    expect(validate({ ...base }).CLOCK_IN_EARLY_MINUTES).toBe(15);
    expect(validate({ ...base, CLOCK_IN_EARLY_MINUTES: '0' }).CLOCK_IN_EARLY_MINUTES).toBe(0);
    expect(validate({ ...base, CLOCK_IN_EARLY_MINUTES: '15' }).CLOCK_IN_EARLY_MINUTES).toBe(15);
  });

  it.each(['16', '59', '120'])('refuses CLOCK_IN_EARLY_MINUTES=%p', (value) => {
    expect(() => validate({ ...base, CLOCK_IN_EARLY_MINUTES: value })).toThrow(/CLOCK_IN_EARLY_MINUTES must be at most 15/);
  });
});
