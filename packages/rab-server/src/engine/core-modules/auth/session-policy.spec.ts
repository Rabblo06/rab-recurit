import {
  ACCESS_TOKEN_TTL_MS,
  absoluteSessionTtlMsFor,
  idleOverrideMsFor,
  idleSessionTimeoutMsByTarget,
  idleSessionTimeoutMsFor,
  isPrivilegedIdleClass,
  maxAbsoluteSessionTtlMsAcrossAllTargets,
} from './session-policy';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// OWNER DECISION 2026-12-26 (ADMIN-SIGNIN-LIKE-TWENTY.md row 7): 180 days absolute / 30 days idle for every target and
// every caller, platform administrators included (Twenty SESSION_ABSOLUTE_LIFETIME / SESSION_IDLE_TIMEOUT). Before:
// manager web 180 d / 30 d, phones 90 d / 7 d, platform administrators 24 h / 30 min.
describe('session policy — one policy for everyone (Twenty parity)', () => {
  it.each([
    [['manager'], 'manager_web' as const, false],
    [['manager'], 'staff_app' as const, false],
    [['ceo'], 'venue_manager_app' as const, false],
    // Was 90 days.
    [['staff'], 'staff_app' as const, false],
    [['venue_manager'], 'venue_manager_app' as const, false],
    // Was 24 hours on every target.
    [['manager'], 'manager_web' as const, true],
    [['staff'], 'staff_app' as const, true],
    [[], 'venue_manager_app' as const, true],
  ] as const)('%s + %s (platform admin %s) -> 180 days absolute', (roles, target, isPlatformAdmin) => {
    expect(absoluteSessionTtlMsFor(roles, target, isPlatformAdmin)).toBe(180 * ONE_DAY_MS);
  });

  it('fails closed for an unrecognised application target, admin or not', () => {
    expect(() => absoluteSessionTtlMsFor(['staff'], 'not_a_real_target' as never)).toThrow(/No session policy defined/);
    expect(() => absoluteSessionTtlMsFor([], 'not_a_real_target' as never, true)).toThrow(/No session policy defined/);
    expect(() => idleSessionTimeoutMsFor('not_a_real_target' as never)).toThrow(/No idle-session policy defined/);
  });

  it('idle timeout is 30 days on every target (phones were 7 days), with no admin override (was 30 minutes)', () => {
    expect(idleSessionTimeoutMsByTarget()).toEqual({ manager_web: 30 * ONE_DAY_MS, staff_app: 30 * ONE_DAY_MS, venue_manager_app: 30 * ONE_DAY_MS });
    for (const admin of [true, false]) {
      for (const roles of [['staff'], ['manager'], ['ceo'], []]) {
        expect(idleOverrideMsFor(roles, admin)).toBeNull();
        expect(isPrivilegedIdleClass(roles, admin)).toBe(false);
      }
    }
    expect(idleSessionTimeoutMsFor('staff_app', idleOverrideMsFor(['staff'], true))).toBe(30 * ONE_DAY_MS);
    expect(idleSessionTimeoutMsFor('manager_web', idleOverrideMsFor(['manager'], true))).toBe(30 * ONE_DAY_MS);
  });

  it('a caller-supplied override still wins (the SessionValidityService bump keeps one code path)', () => {
    expect(idleSessionTimeoutMsFor('staff_app', 1234)).toBe(1234);
  });

  it('idle is shorter than absolute; the access token is 30 minutes (Twenty ACCESS_TOKEN_EXPIRES_IN, was 15)', () => {
    for (const ms of Object.values(idleSessionTimeoutMsByTarget())) expect(ms).toBeLessThan(180 * ONE_DAY_MS);
    expect(ACCESS_TOKEN_TTL_MS).toBe(30 * 60 * 1000);
    expect(maxAbsoluteSessionTtlMsAcrossAllTargets()).toBe(180 * ONE_DAY_MS);
  });
});
