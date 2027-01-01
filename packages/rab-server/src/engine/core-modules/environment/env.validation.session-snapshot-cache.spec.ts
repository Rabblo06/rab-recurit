import { validate } from './env.validation';

/**
 * Recruit prompt §7 (owner H47): USER_SESSION_SNAPSHOT_CACHE_ENABLED defaults off, and on requires the C1 session cache
 * (its index sets are what every revoke path deletes). True without C1 refuses to boot.
 */
const base = { DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };

describe('USER_SESSION_SNAPSHOT_CACHE_ENABLED', () => {
  it('defaults to false', () => {
    expect(validate({ ...base }).USER_SESSION_SNAPSHOT_CACHE_ENABLED).toBe(false);
  });

  it('true requires USER_SESSION_CACHE_ENABLED=true (C1 is on by default since 1 Jan 2027; C1 switched off refuses)', () => {
    expect(() => validate({ ...base, USER_SESSION_SNAPSHOT_CACHE_ENABLED: 'true', USER_SESSION_CACHE_ENABLED: 'false' })).toThrow(
      /USER_SESSION_SNAPSHOT_CACHE_ENABLED=true requires USER_SESSION_CACHE_ENABLED=true/,
    );
    // C1 unset = its default (on), so the combination is valid.
    expect(validate({ ...base, USER_SESSION_SNAPSHOT_CACHE_ENABLED: 'true' }).USER_SESSION_SNAPSHOT_CACHE_ENABLED).toBe(true);
    expect(validate({ ...base, USER_SESSION_SNAPSHOT_CACHE_ENABLED: 'true', USER_SESSION_CACHE_ENABLED: 'true' }).USER_SESSION_SNAPSHOT_CACHE_ENABLED).toBe(true);
  });

  it('C1 alone does not turn it on (C1 is on by default; the snapshot cache stays off)', () => {
    expect(validate({ ...base }).USER_SESSION_CACHE_ENABLED).toBe(true);
    expect(validate({ ...base, USER_SESSION_CACHE_ENABLED: 'true' }).USER_SESSION_SNAPSHOT_CACHE_ENABLED).toBe(false);
  });

  it.each(['yes', '1', 'TRUE '])('refuses a non-strict boolean %p', (value) => {
    expect(() => validate({ ...base, USER_SESSION_CACHE_ENABLED: 'true', USER_SESSION_SNAPSHOT_CACHE_ENABLED: value })).toThrow();
  });
});
