import { ApplicationTarget } from '../../application-access';
import { absoluteSessionTtlMsFor, idleOverrideMsFor, idleSessionTimeoutMsFor } from '../../session-policy';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EntityManager, IsNull } from 'typeorm';

import { WEB_SESSION_TOKEN_PREFIX } from '../../constants/web-session-cookie.constants';
import { RefreshToken, UserSession } from '../../../identity/entities';
import { PlatformAdminService } from '../../../platform-admin/platform-admin.service';
import { deactivateAllPushDevicesForOrganisation, deactivateAllPushDevicesForUser, deactivatePushDevicesIfNoLiveSession } from '../../../push/push-device-deactivation';
import { invalidateUserSessionCacheAfterCommit } from '../../services/user-session-cache-invalidation';

export interface IssueRefreshTokenParams {
  applicationTarget?: ApplicationTarget;
  organisationId: string;
  userId: string;
  familyId?: string;
  /** P1B — a session SNAPSHOT only (never authority); threaded through to `core.user_session.workspace_id` for a genuinely new family. Unused on rotation (no new session row is created then). */
  workspaceId?: string | null;
  deviceId?: string;
  userAgent?: string;
  ip?: string;
  /** Omit for a new family (every caller since A10, 2026-12-26: refresh no longer issues a successor row). Passing it marks the call as a continuation of an existing family, which then creates no new `core.user_session` row. */
  familyExpiresAt?: Date;
  /** Required alongside `applicationTarget` for a genuinely new family — `absoluteSessionTtlMsFor` needs both to resolve the session's SECURITY CLASS independently of which target was merely ALLOWED. Unused (and safely omittable) on a rotation, which always inherits `familyExpiresAt` unchanged. */
  roles?: readonly string[];
  /**
   * P1C.1B — which credential authenticated this login: 'password' | 'google' | 'microsoft'.
   * Only meaningful (and only ever written) for a genuinely new family; a rotation never
   * supplies it (the column is immutable after creation — see
   * WebSessionCredentialAndAuthProvider1786680000000 — so passing a value on rotation would be a
   * silent no-op at best). Deliberately NOT optional-with-a-default: every call site that creates
   * a new session must say which provider authenticated it, rather than leaving the column NULL
   * by omission.
   */
  authProvider?: 'password' | 'google' | 'microsoft';
  /**
   * P0.3 (FULL-ARCHITECTURE-UPGRADE-PLAN.md §8.2): passed through to
   * `absoluteSessionTtlMsFor` alongside `roles` for a genuinely new family. A
   * platform admin is always capped at the 24h policy regardless of target —
   * see that function's own doc comment. Unused on a rotation, same as `roles`.
   */
  isPlatformAdmin?: boolean;
}

export interface IssuedRefreshToken {
  id: string;
  token: string;
  familyId: string;
  expiresAt: Date;
  familyExpiresAt: Date;
  /**
   * P1C.1C — the RAW Twenty-style opaque web session credential, returned exactly once (never
   * stored) so the caller can set it as the `crewflow_session` HttpOnly cookie. Only ever present
   * for a genuinely NEW `manager_web` family (never on rotation — the column is immutable after
   * creation, WebSessionCredentialAndAuthProvider1786680000000 — and never for mobile targets,
   * which stay NULL by design). `undefined` for every other case; callers must not set a cookie
   * when this is absent.
   */
  webSessionToken?: string;
}

/**
 * Opaque, hashed at rest — the raw token is returned to the caller once and never stored. One login = one family = one
 * refresh-token row = one `core.user_session` row (id = familyId = the access JWT's `sid`).
 *
 * Owner decision 2026-12-26 (A10, "same as Twenty"): a refresh RENEWS, it does not rotate. The presented token stays the
 * same for the whole session and is valid until the session's absolute deadline (`familyExpiresAt`), its idle deadline,
 * or a revocation, whichever comes first — Twenty's `RenewTokenService` / `RefreshTokenService`
 * (auth/token/services/renew-token.service.ts:28-63, refresh-token.service.ts:43-113), which return a new access token
 * only. There is therefore no reuse detection any more: SECURITY TRADE-OFF "No refresh rotation" in THREAT-MODEL.md.
 * Rows created before this change keep their `replaced_by` value; nothing writes it now (tw-be-SQL-DRAFT.md TW-1).
 */
@Injectable()
export class RefreshTokenService {
  constructor(private readonly platformAdmin: PlatformAdminService) {}

  private hash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /** Exposed so `AuthService.refresh()` can resolve a presented token's owning org via `core.auth_find_refresh_token_org` before any tenant context exists — see PreAuthLookupFunctions1786667400000. */
  hashToken(token: string): string {
    return this.hash(token);
  }

  async issue(manager: EntityManager, params: IssueRefreshTokenParams): Promise<IssuedRefreshToken> {
    const token = randomBytes(32).toString('hex');
    const familyId = params.familyId ?? randomUUID();
    // P1B: this is the ONE authoritative "is this a genuinely new session" signal this method
    // has — never `!params.familyId` (AuthService.login() always pre-generates and passes an
    // explicit familyId even for a brand-new session, so familyId presence alone can't tell new
    // from rotated). A rotation always passes the existing row's own `familyExpiresAt` through
    // unchanged; only a first login omits it. `core.user_session` is created exactly once, here,
    // only in the new-family branch — never regenerated, never duplicated on rotation.
    const isNewFamily = !params.familyExpiresAt;
    // New family (first login): starts the per-application-target absolute
    // clock now (Phase 10 — 24h manager_web, 90d staff_app/venue_manager_app;
    // see session-policy.ts, the one place these durations are defined).
    // Rotation: the caller passes the EXISTING row's familyExpiresAt
    // through unchanged — this is what makes the ceiling absolute rather
    // than sliding. Every issued row's own expiresAt is then clamped to
    // whichever is sooner, so a row can never outlive its family.
    if (isNewFamily && (!params.applicationTarget || !params.roles)) {
      // Fail closed (Phase 10 §2): a new family with no known application
      // target AND roles has no defined session policy — never fall back to
      // a default (which could silently resolve to the most permissive one).
      throw new UnauthorizedException('Please sign in again.');
    }
    const familyExpiresAt =
      params.familyExpiresAt ?? new Date(Date.now() + absoluteSessionTtlMsFor(params.roles!, params.applicationTarget!, params.isPlatformAdmin));
    // A10 (no rotation): the one row lives as long as its session, so its own expiry IS the session's absolute deadline.
    const expiresAt = familyExpiresAt;

    const result = await manager.insert(RefreshToken, {
      organisationId: params.organisationId,
      userId: params.userId,
      tokenHash: this.hash(token),
      applicationTarget: params.applicationTarget,
      familyId,
      deviceId: params.deviceId,
      userAgent: params.userAgent,
      ip: params.ip,
      expiresAt,
      familyExpiresAt,
    });

    // P1C.1C: the opaque web session cookie credential — issued ONLY for a genuinely new
    // manager_web family. Never for a rotation (the column is immutable after creation) and never
    // for staff_app/venue_manager_app (mobile keeps its existing Bearer-JWT-only model unchanged;
    // their `core.user_session` rows stay NULL here, by construction, matching the exit gate's
    // own "mobile sessions have NULL web hash" requirement).
    const issueWebSessionCredential = isNewFamily && params.applicationTarget === 'manager_web';
    const webSessionToken = issueWebSessionCredential ? `${WEB_SESSION_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}` : undefined;
    const webSessionTokenHash = webSessionToken ? createHash('sha256').update(webSessionToken).digest('hex') : null;

    if (isNewFamily) {
      // id = familyId = the JWT sid this family's access tokens carry — see UserSession's own
      // doc comment for the full canonical-identity chain. `ON CONFLICT DO NOTHING` is pure
      // defense-in-depth (a UUID collision on a cryptographically random v4 id is not a
      // realistic concern); this INSERT is reached exactly once per family by construction.
      // The web credential hash is written in this SAME INSERT, the SAME transaction as the
      // RefreshToken row above — never a separate write, so a session can never exist with one
      // but not the other (FULL-ARCHITECTURE-UPGRADE-PLAN.md §33.9's own "never issue a browser
      // credential for a session that failed to persist" requirement, satisfied by construction:
      // if this INSERT doesn't commit, the caller never receives `webSessionToken` either, since
      // the whole call is already inside `completeLogin`'s own `runInTenantContext` transaction).
      // idle_expires_at: P2.2 — see session-policy.ts's idleSessionTimeoutMsFor doc comment. This
      // initial value is only the starting point; SessionValidityService re-evaluates the
      // privileged override (platform-admin/manager-tier -> always the strict manager_web policy,
      // regardless of target) from CURRENT role data on every later bump, not this snapshot — so a
      // role granted or revoked after login still takes effect on idle policy immediately, unlike
      // the absolute deadline below, which genuinely is frozen at creation by design. Clamped to
      // familyExpiresAt the same way expiresAt is above: an idle allowance must never let a
      // session outlive its own absolute ceiling.
      const idleExpiresAt = new Date(
        Math.min(Date.now() + idleSessionTimeoutMsFor(params.applicationTarget!, idleOverrideMsFor(params.roles ?? [], params.isPlatformAdmin)), familyExpiresAt.getTime()),
      );
      await manager.query(
        `INSERT INTO core.user_session
           (id, organisation_id, user_id, workspace_id, application_target, device_id, user_agent, ip_address, created_at, last_seen_at, absolute_expires_at, idle_expires_at, auth_provider, web_session_token_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::inet, now(), now(), $9, $10, $11, $12)
         ON CONFLICT (id) DO NOTHING`,
        [familyId, params.organisationId, params.userId, params.workspaceId ?? null, params.applicationTarget, params.deviceId ?? null, params.userAgent ?? null, params.ip ?? null, familyExpiresAt, idleExpiresAt, params.authProvider ?? null, webSessionTokenHash],
      );
    }

    return { id: result.identifiers[0]!.id as string, token, familyId, expiresAt, familyExpiresAt, webSessionToken };
  }

  /**
   * Checks the presented token and its session, and returns who it belongs to. Nothing is written: the caller signs a new
   * access token and hands the SAME refresh token back (owner A10, Twenty parity). Throws `UnauthorizedException` for an
   * unknown, revoked, expired, idle-expired or past-its-absolute-deadline token, for a missing session row once
   * `requireSessionRow` is set (the `USER_SESSION_ENFORCEMENT_CUTOVER` rule `SessionValidityService` applies), and for a
   * suspended organisation. Every expiry is decided by the database clock (`now()`), never the API's.
   *
   * Locking (tw-be-SQL-DRAFT.md TW-1a/1b, revision 2): the token row, then its session row, both `FOR SHARE`. EVERY revoke
   * path writes in the same order — `refresh_token` first, then `user_session` (`revokeFamily`, the `revokeAll*` methods,
   * `revokeSessionsForPrivilegedGrant`, admin "sign out everywhere", admin MFA reset, and the password-sign-in-disabled
   * revocation, which no longer locks the session rows first; `session-revoke-lock-order.arch.spec.ts` pins it). With one
   * order there is no lock cycle: a revoke's first write waits for an in-flight renewal's share lock on the token row
   * while holding nothing the renewal needs, the renewal takes the session lock and commits, then the revoke proceeds.
   * A renewal that starts after a revoke's first write waits for it and re-reads the committed row (PostgreSQL re-checks
   * a locked row's latest version), so it sees `revoked_at` and refuses. Two renewals of the same token share the locks
   * and both succeed. Twenty serialises the same race with a per-user advisory lock taken before the row read
   * (renew-token.service.ts:30-107, lock at :68-85); one row-lock order gives the same guarantee here without an extra
   * lock per renewal or one advisory lock per user on organisation-wide revokes.
   *
   * PostgreSQL is the authoritative concurrency boundary — no in-process mutex or Redis lock would be safe across API
   * instances. Rule kept from load-test §4.3: a method handed a `manager` never opens its own transaction.
   */
  async renew(
    manager: EntityManager,
    presentedToken: string,
    options: { requireSessionRow?: boolean } = {},
  ): Promise<{ userId: string; organisationId: string; familyId: string; applicationTarget?: ApplicationTarget; expiresAt: Date; familyExpiresAt: Date }> {
    // Fail closed by default: only a caller that knows the cutover is off may accept a token with no session row.
    const requireSessionRow = options.requireSessionRow ?? true;
    const tokenHash = this.hash(presentedToken);
    const [existing] = await manager.query<
      Array<{
        id: string;
        family_id: string;
        user_id: string;
        organisation_id: string;
        application_target: ApplicationTarget | null;
        revoked_at: Date | null;
        replaced_by: string | null;
        expires_at: Date;
        family_expires_at: Date;
        expired: boolean;
      }>
    >(
      `SELECT id, family_id, user_id, organisation_id, application_target, revoked_at, replaced_by, expires_at, family_expires_at,
              (expires_at <= now() OR family_expires_at <= now()) AS expired
         FROM core.refresh_token WHERE token_hash = $1 FOR SHARE`,
      [tokenHash],
    );

    if (!existing) {
      throw new UnauthorizedException('Invalid refresh token');
    }
    // A revoked token (signed out, password changed, admin revoke, or a pre-A10 row that was rotated away) is refused
    // plainly. No family revoke: without rotation a second presentation is normal, not a theft signal.
    if (existing.revoked_at || existing.replaced_by) {
      throw new UnauthorizedException('Please sign in again.');
    }

    // The session aggregate: revoked, idle past its deadline, past its absolute deadline, or (after the cutover) missing →
    // refused. Taken after the token row, the one order every revoke path uses (see above).
    const [session] = await manager.query<Array<{ revoked_at: string | null; idle_expired: boolean; absolute_expired: boolean }>>(
      `SELECT revoked_at,
              (idle_expires_at IS NOT NULL AND idle_expires_at <= now()) AS idle_expired,
              (absolute_expires_at IS NOT NULL AND absolute_expires_at <= now()) AS absolute_expired
         FROM core.user_session WHERE id = $1 FOR SHARE`,
      [existing.family_id],
    );
    if (session ? session.revoked_at || session.idle_expired || session.absolute_expired : requireSessionRow) {
      throw new UnauthorizedException('Please sign in again.');
    }

    // P2.8 — the same organisation-suspension gate `AuthService.completeLogin()` applies at sign-in. Platform admin exempt,
    // same reasoning as sign-in. Asked on THIS transaction's connection (load-test §4.3 pool deadlock: never a second
    // connection while this one holds a row lock).
    if (!(await this.platformAdmin.isPlatformAdminTx(manager, { userId: existing.user_id }))) {
      const [org] = await manager.query<Array<{ suspended_at: string | null }>>(
        `SELECT suspended_at FROM core.organisation WHERE id = $1`,
        [existing.organisation_id],
      );
      if (org?.suspended_at) {
        throw new UnauthorizedException('This organisation has been suspended. Contact your administrator.');
      }
    }

    // The row's own expiry (equal to the family deadline for rows issued since A10; possibly sooner for an older row,
    // which is then simply signed in again) and the family's absolute deadline — both decided in SQL above.
    if (existing.expired) {
      throw new UnauthorizedException('Refresh token expired');
    }

    return {
      userId: existing.user_id,
      organisationId: existing.organisation_id,
      familyId: existing.family_id,
      applicationTarget: existing.application_target ?? undefined,
      expiresAt: new Date(existing.expires_at),
      familyExpiresAt: new Date(existing.family_expires_at),
    };
  }

  /**
   * P1B: revokes the refresh-token family AND its stable `core.user_session` aggregate
   * together, in the same transaction — the one place either is revoked, so the two can never
   * observably disagree ("UserSession active, RefreshToken revoked" or vice versa, both
   * forbidden by the P1B brief). `WHERE revoked_at IS NULL` on the session update is a CAS: the
   * FIRST revocation's reason/timestamp wins and is never overwritten by a later, redundant
   * revoke call (e.g. logout racing reuse-detection).
   *
   * XP-09 Q6 (owner decision 2026-11-13): the token rows follow the same rule — only rows with no `revoked_at` yet are
   * stamped; a row already revoked (rotated, or revoked earlier) keeps its FIRST revocation time. Rewriting it would restart
   * the 181-day retention clock (core.worker_cleanup_auth_tokens) and erase when the token actually stopped being valid.
   */
  async revokeFamily(manager: EntityManager, familyId: string, reason = 'unspecified'): Promise<boolean> {
    // Lock order (TW-1b rev 2): refresh_token first, then user_session — the order `renew()` locks them in.
    await manager.update(RefreshToken, { familyId, revokedAt: IsNull() }, { revokedAt: new Date() });
    const sessionUpdate = await manager.query<[unknown[], number] | unknown[]>(
      `UPDATE core.user_session
          SET revoked_at = now(), revoked_reason = $2, security_version = security_version + 1
        WHERE id = $1 AND revoked_at IS NULL`,
      [familyId, reason],
    );
    // TypeORM's postgres driver returns [rows, affectedCount] for an UPDATE; true = THIS call ended the session.
    const revokedSession = Array.isArray(sessionUpdate) && typeof sessionUpdate[1] === 'number' && sessionUpdate[1] > 0;
    // C1b push (D5): same transaction. No session → device link yet, so a device goes only once no live session is left.
    const [session] = await manager.query<Array<{ user_id: string }>>(`SELECT user_id FROM core.user_session WHERE id = $1`, [familyId]);
    if (session) await deactivatePushDevicesIfNoLiveSession(manager, session.user_id, `session_revoked:${reason}`);
    // C1 (C2 (b)): the session's cached cookie lookups go right after this transaction commits (by session id, no SQL).
    invalidateUserSessionCacheAfterCommit(manager, { kind: 'session', sessionId: familyId }, reason);
    return revokedSession;
  }

  /**
   * Every active session for a user, across every device/family — used
   * when a password changes (self-service or admin-triggered): the old
   * password shouldn't keep a session alive anywhere once it's no longer
   * valid. P1B: the matching `core.user_session` rows are revoked in the same transaction,
   * same CAS-on-revoked_at-IS-NULL idiom as `revokeFamily`, and (XP-09 Q6) the token rows too: first revocation wins.
   */
  async revokeAllForUser(manager: EntityManager, userId: string, reason = 'unspecified'): Promise<void> {
    await manager.update(RefreshToken, { userId, revokedAt: IsNull() }, { revokedAt: new Date() });
    await manager.query(
      `UPDATE core.user_session
          SET revoked_at = now(), revoked_reason = $2, security_version = security_version + 1
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId, reason],
    );
    // C1b push (D5): every session ended (password change/reset, suspension, sign-out-everywhere, deletion) → every device.
    await deactivateAllPushDevicesForUser(manager, userId, `sessions_revoked:${reason}`);
    // C1 (H13): every cached cookie lookup of this user goes right after this transaction commits (the user index).
    invalidateUserSessionCacheAfterCommit(manager, { kind: 'user', userId }, reason);
  }

  /**
   * P2.8 — every active session for every user in an organisation, in one go. The ONE place
   * "invalidate existing CEO, Manager, Staff and Venue Manager sessions" (owner's requirement 3)
   * actually revokes rather than merely blocks: `OrganisationSuspendedGuard`/the login/refresh
   * checks elsewhere in this file already stop a session from being USED while `suspended_at` is
   * set, but revocation here is what makes requirement 8 ("reactivation must restore account
   * eligibility without restoring revoked sessions") true — without this, a refresh token issued
   * before suspension would silently start working again the moment `suspended_at` is cleared,
   * since nothing else ever marked it `revoked_at`. `revoked_at` is permanent; reactivation never
   * clears it, only the suspension check that blocked it in the meantime.
   */
  async revokeAllForOrganisation(manager: EntityManager, organisationId: string, reason = 'organisation_suspended'): Promise<void> {
    await manager.query(`UPDATE core.refresh_token SET revoked_at = now() WHERE organisation_id = $1 AND revoked_at IS NULL`, [organisationId]);
    await manager.query(
      `UPDATE core.user_session
          SET revoked_at = now(), revoked_reason = $2, security_version = security_version + 1
        WHERE organisation_id = $1 AND revoked_at IS NULL`,
      [organisationId, reason],
    );
    // C1b push (D5): organisation suspension → every device of the organisation, same transaction.
    await deactivateAllPushDevicesForOrganisation(manager, organisationId, `sessions_revoked:${reason}`);
    // C1 (H13): every cached cookie lookup of this organisation goes right after this transaction commits (the org index).
    invalidateUserSessionCacheAfterCommit(manager, { kind: 'organisation', organisationId }, reason);
  }

  /**
   * P2.2 — self-service "log out of all other devices," without ending the caller's own current
   * session. Same CAS-on-revoked_at-IS-NULL idiom as `revokeAllForUser`/`revokeFamily`, just with
   * one family excluded. Deliberately a separate, narrow method rather than an optional parameter
   * on `revokeAllForUser` — that method's every existing caller (password change/reset, account
   * suspension, account deletion) is an admin/system-driven path that WANTS every session gone,
   * including whichever one the actor is using to trigger it; conflating the two would risk a
   * future caller passing the wrong exclusion by mistake in a security-sensitive path.
   * XP-09 Q6: the token rows are stamped only WHERE revoked_at IS NULL too (first revocation wins).
   */
  async revokeAllForUserExcept(manager: EntityManager, userId: string, exceptFamilyId: string, reason = 'revoked_by_user'): Promise<void> {
    await manager.query(`UPDATE core.refresh_token SET revoked_at = now() WHERE user_id = $1 AND family_id != $2 AND revoked_at IS NULL`, [userId, exceptFamilyId]);
    await manager.query(
      `UPDATE core.user_session
          SET revoked_at = now(), revoked_reason = $3, security_version = security_version + 1
        WHERE user_id = $1 AND id != $2 AND revoked_at IS NULL`,
      [userId, exceptFamilyId, reason],
    );
    // C1b push (D5): deliberately NO push deactivation — the surviving session keeps the account alive and nothing
    // links a session to a device, so the revoked sessions' devices cannot be told apart from the survivor's (never
    // guess). Exact per-session deactivation: docs/plans/C1-PUSH-SESSION-LINK-MIGRATION.md.
    // C1 (H13): the user's cached cookie lookups go right after commit — ALL of them, the kept session's too (its next
    // request simply reads PostgreSQL once and caches again); stricter than sorting entries, and needs no SQL.
    invalidateUserSessionCacheAfterCommit(manager, { kind: 'user', userId }, reason);
  }

  /**
   * Logout: revoke the presented token's whole family. Idempotent — an already-invalid token is
   * a no-op, not an error.
   *
   * P0.2 (FULL-ARCHITECTURE-UPGRADE-PLAN.md §8A.2): `callerUserId` is the Bearer-authenticated
   * caller's own `ctx.userId` (`JwtAuthGuard` already verified this is a real, live identity
   * before the controller ever runs). The presented token's resolved `userId` MUST match it —
   * without this check, any authenticated user who obtained (by any means) a DIFFERENT user's
   * raw refresh token could revoke that other user's entire session family by presenting it to
   * their OWN authenticated logout call. `refresh_token`'s RLS is organisation-scoped, not
   * user-scoped, so RLS alone does not close this; the ownership check must happen here, in the
   * one place that actually knows both identities. Returns 'revoked' | 'mismatch' | 'not-found' so
   * the caller can audit a mismatch as a security event rather than a normal logout — a mismatch
   * is itself a signal, not merely a failed no-op.
   */
  async revokeByToken(manager: EntityManager, presentedToken: string, callerUserId: string, reason = 'logout'): Promise<'revoked' | 'mismatch' | 'not-found'> {
    const existing = await manager.findOne(RefreshToken, { where: { tokenHash: this.hash(presentedToken) } });
    if (!existing) return 'not-found';
    if (existing.userId !== callerUserId) return 'mismatch';
    await this.revokeFamily(manager, existing.familyId, reason);
    return 'revoked';
  }
}
