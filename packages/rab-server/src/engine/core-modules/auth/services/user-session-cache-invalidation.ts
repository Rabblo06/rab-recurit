import type { EntityManager } from 'typeorm';

/**
 * C1 (owner decisions 2026-12-19 C1 (a) + C2 (b), 2026-12-22 H13): the ONE entry point every path that ends a session or
 * changes a user's or organisation's security state calls, so the user-session cache entries it affects are deleted right
 * after that change commits:
 *   - `RefreshTokenService.revokeFamily` / `revokeAllForUser` / `revokeAllForOrganisation` / `revokeAllForUserExcept`
 *     (and `revokeByToken` through `revokeFamily`): logout, reuse detection, password change/reset, MFA change, email change,
 *     suspension, deletion, sign-out everywhere, organisation suspension;
 *   - `SecurityVersionService.bumpUser` / `bumpOrganisation` / `bumpPlatformAdmin`: every security-version bump of a user,
 *     an organisation or a platform-admin row (admin MFA reset and admin sign-out-everywhere revoke with their own SQL, then
 *     bump the user, so they arrive here through `bumpUser`);
 *   - `revokeSessionsForPrivilegedGrant` (platform-admin grant: the service and both CLIs);
 *   - `PlatformAdminService.revoke` (its own raw UPDATE of `core.platform_admin`; owner H19: hooked as defence in depth).
 *
 * Process-wide, like audit-event-shipping.ts and business-scan-wake-hook.ts: the process's `UserSessionCacheService`
 * registers itself, so plain functions and CLI paths reach it without a new constructor dependency. With nothing
 * registered (a process without AuthModule) the call does nothing: such a process holds no cache entries itself, and every
 * entry another process wrote is still refused by the PostgreSQL liveness check on every request and gone within 60 s.
 *
 * NEVER throws, never awaits Redis and never runs before the commit: a cache problem can't block, slow or roll back the
 * security change it follows. A failed delete is logged by the invalidator, never silent.
 */
export type UserSessionCacheTarget =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'user'; readonly userId: string }
  | { readonly kind: 'organisation'; readonly organisationId: string };

export interface UserSessionCacheInvalidator {
  /** Deletes the target's entries after `manager`'s outermost commit (at once when no transaction is open). */
  afterCommit(manager: EntityManager, target: UserSessionCacheTarget, reason: string): void;
}

let current: UserSessionCacheInvalidator | null = null;

export function registerUserSessionCacheInvalidator(invalidator: UserSessionCacheInvalidator): void {
  current = invalidator;
}

export function unregisterUserSessionCacheInvalidator(invalidator: UserSessionCacheInvalidator): void {
  if (current === invalidator) current = null;
}

/** Test seam only. */
export function currentUserSessionCacheInvalidatorForTests(): UserSessionCacheInvalidator | null {
  return current;
}

/** Deletes `target`'s user-session cache entries after `manager`'s outermost commit. Never throws. */
export function invalidateUserSessionCacheAfterCommit(manager: EntityManager, target: UserSessionCacheTarget, reason: string): void {
  try {
    current?.afterCommit(manager, target, reason);
  } catch {
    // The invalidator logs its own failures; nothing here may turn a committed revoke into an error.
  }
}
