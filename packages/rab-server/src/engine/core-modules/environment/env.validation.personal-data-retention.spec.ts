import { validate } from './env.validation';

/**
 * Phase D-1 retention N1-N4 (owner H15 / H49, SQL-REVIEW §93): every mode is off by default, the periods default to the
 * owner's numbers, and the floors equal them, so configuration can only keep rows longer. A value below a floor (or unread
 * shorter than read) refuses to boot. The one-day override (RETENTION_PURGE_OVERRIDE_*) is read raw by the Worker and is
 * deliberately not part of the validated class.
 */
const base = { DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };

describe('personal-data retention environment variables (N1-N4)', () => {
  it('defaults: every mode off, the owner periods 90 / 180 / 30 / 365 days', () => {
    expect(validate({ ...base })).toMatchObject({
      NOTIFICATION_RETENTION_MODE: 'off',
      NOTIFICATION_RETENTION_READ_DAYS: 90,
      NOTIFICATION_RETENTION_UNREAD_DAYS: 180,
      SESSION_RETENTION_MODE: 'off',
      SESSION_RETENTION_DAYS: 30,
      LOGIN_HISTORY_RETENTION_MODE: 'off',
      LOGIN_HISTORY_RETENTION_DAYS: 365,
    });
  });

  it.each(['NOTIFICATION_RETENTION_MODE', 'SESSION_RETENTION_MODE', 'LOGIN_HISTORY_RETENTION_MODE'])('%s accepts off / report / purge only', (key) => {
    for (const mode of ['off', 'report', 'purge']) expect(validate({ ...base, [key]: mode })[key as 'SESSION_RETENTION_MODE']).toBe(mode);
    for (const bad of ['on', 'PURGE', 'true', 'delete']) expect(() => validate({ ...base, [key]: bad })).toThrow(new RegExp(key));
  });

  it.each([
    ['NOTIFICATION_RETENTION_READ_DAYS', 90],
    ['NOTIFICATION_RETENTION_UNREAD_DAYS', 180],
    ['SESSION_RETENTION_DAYS', 30],
    ['LOGIN_HISTORY_RETENTION_DAYS', 365],
  ] as const)('%s: the floor %i is accepted, one day less refuses to boot, a fraction refuses', (key, floor) => {
    expect(validate({ ...base, [key]: String(floor) })[key]).toBe(floor);
    expect(() => validate({ ...base, [key]: String(floor - 1) })).toThrow(new RegExp(key));
    expect(() => validate({ ...base, [key]: `${floor}.5` })).toThrow(new RegExp(key));
    expect(validate({ ...base, [key]: '3650', ...(key === 'NOTIFICATION_RETENTION_READ_DAYS' ? { NOTIFICATION_RETENTION_UNREAD_DAYS: '3650' } : {}) })[key]).toBe(3650);
  });

  it('unread notifications are never kept for less time than read ones', () => {
    expect(validate({ ...base, NOTIFICATION_RETENTION_READ_DAYS: '200', NOTIFICATION_RETENTION_UNREAD_DAYS: '200' })).toMatchObject({
      NOTIFICATION_RETENTION_READ_DAYS: 200,
      NOTIFICATION_RETENTION_UNREAD_DAYS: 200,
    });
    expect(() => validate({ ...base, NOTIFICATION_RETENTION_READ_DAYS: '200' })).toThrow(/NOTIFICATION_RETENTION_UNREAD_DAYS must be at least NOTIFICATION_RETENTION_READ_DAYS/);
  });

  it('the one-day override keys are not validated settings: set or malformed, they never stop the process booting (the Worker reads them raw and fails closed)', () => {
    expect(() => validate({ ...base, RETENTION_PURGE_OVERRIDE_DATE: '2027-01-01', RETENTION_PURGE_OVERRIDE_STEPS: 'sessions' })).not.toThrow();
    expect(() => validate({ ...base, RETENTION_PURGE_OVERRIDE_DATE: 'soon', RETENTION_PURGE_OVERRIDE_STEPS: 'everything' })).not.toThrow();
  });
});
