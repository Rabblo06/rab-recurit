import { APPLICATION_TARGETS, ApplicationTarget } from './application-access';

/**
 * ONE canonical resolver for "how long may an authenticated session live, absolutely, however often it is refreshed",
 * and how long it may sit idle. This is the ONLY place these durations are defined: `RefreshTokenService.issue()` calls
 * it once, when a session is created; a refresh never recomputes it (the session's `familyExpiresAt` is fixed at creation
 * and never slides), and nothing else should hardcode a session duration.
 *
 * Since 2026-12-26 there is one policy for every application target and every caller, platform administrators included
 * (see the decision comment below). The role and platform-admin inputs are still accepted, so a future per-class policy
 * needs no caller change, but they no longer change the result.
 *
 * Fails closed: an unrecognised application target gets no policy at all (throws) rather than silently defaulting.
 */
const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

/**
 * OWNER DECISION 2026-12-26 ("sessions exactly like Twenty", ADMIN-SIGNIN-LIKE-TWENTY.md row 7): every session lasts
 * 180 days at most and ends after 30 days idle, FOR EVERYONE, admins included — Twenty's `SESSION_ABSOLUTE_LIFETIME`
 * 180d / `SESSION_IDLE_TIMEOUT` 30d (twenty-config/config-variables.ts:392, :402), one value for every client.
 *
 * Before: manager web 180 d / 30 d (owner 2026-10-14); staff and venue-manager phones 90 d / 7 d; platform administrators
 * 24 h / 30 min on every target. The longer exposure is SECURITY TRADE-OFF "Long sessions" in THREAT-MODEL.md.
 *
 * The functions below keep their shape (and their fail-closed refusal of an unknown target) so every caller and the SQL
 * `CASE` in `SessionValidityService` stay unchanged; they now return the same value whatever the role or admin flag.
 * A session's absolute deadline is still fixed once, at creation, and never slides.
 */
const SESSION_ABSOLUTE_TTL_MS = 180 * ONE_DAY_MS;
const SESSION_IDLE_TIMEOUT_MS = 30 * ONE_DAY_MS;

const ABSOLUTE_SESSION_TTL_MS: Record<ApplicationTarget, number> = {
  manager_web: SESSION_ABSOLUTE_TTL_MS,
  staff_app: SESSION_ABSOLUTE_TTL_MS,
  venue_manager_app: SESSION_ABSOLUTE_TTL_MS,
};

const IDLE_SESSION_TIMEOUT_MS: Record<ApplicationTarget, number> = {
  manager_web: SESSION_IDLE_TIMEOUT_MS,
  staff_app: SESSION_IDLE_TIMEOUT_MS,
  venue_manager_app: SESSION_IDLE_TIMEOUT_MS,
};

export function absoluteSessionTtlMsFor(
  roles: readonly string[],
  applicationTarget: ApplicationTarget,
  isPlatformAdmin = false,
): number {
  if (!APPLICATION_TARGETS.includes(applicationTarget)) {
    // Fail closed — an unrecognised target must never fall through to a default duration.
    throw new Error(`No session policy defined for application target "${applicationTarget}".`);
  }
  void roles;
  void isPlatformAdmin;
  return ABSOLUTE_SESSION_TTL_MS[applicationTarget];
}

/**
 * The access JWT's own TTL — Twenty's `ACCESS_TOKEN_EXPIRES_IN` 30m (config-variables.ts:373), owner 2026-12-26 (was
 * 15 min). Always clamped to the session's absolute deadline (AccessTokenService.sign). A revoked session's access token
 * is still refused on its next request: every request re-checks the session (JwtAuthGuard → SessionValidityService).
 */
export const ACCESS_TOKEN_TTL_MS = 30 * 60 * 1000;

/**
 * The longest absolute session lifetime this codebase defines — the true upper bound any live `refresh_token` family can
 * reach. `token/retention-policy.ts` asserts the auth-token cleanup retention window (181 days, in a Postgres function
 * body) always exceeds it, so reuse/revocation evidence is never deleted while its family can still be live.
 */
export function maxAbsoluteSessionTtlMsAcrossAllTargets(): number {
  return Math.max(...Object.values(ABSOLUTE_SESSION_TTL_MS));
}

/**
 * The idle timeout that overrides the session row's own `application_target`. Since 2026-12-26 every target has the same
 * 30-day value, so there is no override: `null` (the row's own per-target value applies, which is the same 30 days). Kept
 * so `AuthSecuritySnapshotService` and the bump SQL keep one code path.
 */
export function idleOverrideMsFor(roles: readonly string[], isPlatformAdmin = false): number | null {
  void roles;
  void isPlatformAdmin;
  return null;
}

/** Since 2026-12-26 there is no stricter platform-administrator session class (it was 24 h / 30 min). */
export function isPrivilegedIdleClass(roles: readonly string[], isPlatformAdmin = false): boolean {
  void roles;
  void isPlatformAdmin;
  return false;
}

export function idleSessionTimeoutMsFor(applicationTarget: ApplicationTarget, overrideMs: number | null = null): number {
  if (!APPLICATION_TARGETS.includes(applicationTarget)) {
    throw new Error(`No idle-session policy defined for application target "${applicationTarget}".`);
  }
  return overrideMs ?? IDLE_SESSION_TIMEOUT_MS[applicationTarget];
}

/** Raw per-target idle durations, in milliseconds — for the SQL `CASE` in `SessionValidityService`'s bump. */
export function idleSessionTimeoutMsByTarget(): Record<ApplicationTarget, number> {
  return { ...IDLE_SESSION_TIMEOUT_MS };
}
