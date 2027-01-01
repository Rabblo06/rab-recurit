import { validate } from './env.validation';

/**
 * C1 session cache, owner decision H19 (2026-12-23): "the Redis cache lasts at most 60 s". USER_SESSION_CACHE_TTL_SECONDS
 * may only shorten the entry TTL: whole seconds 1–60, default 60; anything above 60 (or not a whole number >= 1) refuses
 * to boot, with no override. The service also clamps to its hard-coded 60 s (user-session-cache.service.spec.ts).
 * The cache flag itself is ON by default since the owner decision of 1 Jan 2027 12:30 (false is the emergency off).
 */
const base = { DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };

describe('USER_SESSION_CACHE_TTL_SECONDS (owner H19: at most 60 s)', () => {
  it('defaults: 60 s, and the cache flag is on (owner 1 Jan 2027 12:30); false still turns it off', () => {
    expect(validate({ ...base })).toMatchObject({ USER_SESSION_CACHE_TTL_SECONDS: 60, USER_SESSION_CACHE_ENABLED: true });
    expect(validate({ ...base, USER_SESSION_CACHE_ENABLED: 'false' }).USER_SESSION_CACHE_ENABLED).toBe(false);
  });

  it('an empty value keeps the default', () => {
    expect(validate({ ...base, USER_SESSION_CACHE_TTL_SECONDS: '' }).USER_SESSION_CACHE_TTL_SECONDS).toBe(60);
  });

  it.each([
    ['1', 1],
    ['30', 30],
    ['60', 60],
  ])('accepts %p (only ever shorter than or equal to the 60 s cap)', (value, expected) => {
    expect(validate({ ...base, USER_SESSION_CACHE_TTL_SECONDS: value }).USER_SESSION_CACHE_TTL_SECONDS).toBe(expected);
  });

  it.each(['61', '120', '3600', '86400'])('refuses to boot above 60 s: %p (no override)', (value) => {
    expect(() => validate({ ...base, USER_SESSION_CACHE_TTL_SECONDS: value })).toThrow(/USER_SESSION_CACHE_TTL_SECONDS must be at most 60/);
    expect(() => validate({ ...base, USER_SESSION_CACHE_ENABLED: 'true', USER_SESSION_CACHE_TTL_SECONDS: value })).toThrow(/at most 60/);
  });

  it.each(['0', '-1', '30.5', '60.1', 'abc', '1e3'])('refuses to boot on %p (not a whole number of seconds from 1 to 60)', (value) => {
    expect(() => validate({ ...base, USER_SESSION_CACHE_TTL_SECONDS: value })).toThrow(/USER_SESSION_CACHE_TTL_SECONDS/);
  });
});
