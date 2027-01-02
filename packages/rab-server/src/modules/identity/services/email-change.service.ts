import { EmailOutboxJobType, UserStatus } from '@rab/shared';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { LoginSecondFactorPolicyService } from '../../../engine/core-modules/auth/services/login-second-factor-policy.service';
import { SecurityVersionService } from '../../../engine/core-modules/auth/services/security-version.service';
import { RefreshTokenService } from '../../../engine/core-modules/auth/token/services/refresh-token.service';
import { OrganisationTwoFactorRequirementStore } from '../../../engine/core-modules/auth/two-factor/two-factor-stores';
import { EmailOutboxService } from '../../../engine/core-modules/email/email-outbox.service';
import { EmailQueueService, URGENT_EMAIL_NOTICE } from '../../../engine/core-modules/email/email-queue.service';
import { renderEmailChangeNoticeEmail } from '../../../engine/core-modules/email/templates';
import { CoreEntityCacheService } from '../../../engine/core-modules/entity-cache/core-entity-cache.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { EMAIL_UNAVAILABLE_CODE, EMAIL_UNAVAILABLE_MESSAGE, isEmailUnavailableViolation } from '../../../engine/filters/email-unavailable';

const INVALID_LINK = 'This confirmation link is invalid or has expired.';
/**
 * Owner H123 (27 Dec 22:40): while the organisation's "Require two-factor" switch is on and the member has not enrolled,
 * the change is refused until they enrol, at confirm too (a link opened before the switch went on must not complete).
 * The same status and code as the request-time refusal (OwnEmailChangeService); a plain, user-safe message (no address,
 * token or internal detail), shown as-is by the confirm page.
 */
export const CONFIRM_ENROLMENT_REQUIRED_CODE = 'STEP_UP_MFA_ENROLMENT_REQUIRED';
export const CONFIRM_ENROLMENT_REQUIRED_REASON = 'ORGANISATION_REQUIRES_TWO_FACTOR';
export const CONFIRM_ENROLMENT_REQUIRED_MESSAGE =
  'Your organisation requires two-factor authentication. Set it up in Settings → Security, then request the email change again.';

/**
 * Own-email change (owner H103 / §R.7, SQL draft TW-12 addendum 1 R2 and R10): the request writes, kept in this service
 * because it owns `core.email_change_request` (tools/check-protected-table-writes.cjs). One open request per user: the
 * older one is superseded, then a new one lives 1 hour (Twenty EMAIL_VERIFICATION_TOKEN_EXPIRES_IN). Only the token's
 * SHA-256 is stored.
 */
const OWN_REQUEST_SUPERSEDE_SQL = `UPDATE core.email_change_request SET cancelled_at = now(), cancel_reason = 'superseded'
 WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL`;
const OWN_REQUEST_INSERT_SQL = `INSERT INTO core.email_change_request (organisation_id, user_id, new_email, token_hash, requested_by, expires_at)
VALUES ($1, $2, $3, $4, $2, now() + interval '1 hour')
RETURNING expires_at`;
/** Resend: a fresh token on the same open request, one more hour (the old link stops working). */
const OWN_REQUEST_REFRESH_SQL = `UPDATE core.email_change_request SET token_hash = $2, expires_at = now() + interval '1 hour'
 WHERE id = $1 AND user_id = $3 AND confirmed_at IS NULL AND cancelled_at IS NULL AND expires_at > now()
RETURNING new_email, expires_at`;

/**
 * CF-04 (October 15 audit): an email change on an ACTIVE account is a credential change, not a data edit.
 *
 * H103 (owner, 27 Dec 04:15, like Twenty): no one changes another person's email. The manager, Venue Manager and staff
 * routes that started a change for someone else (and their `request()` here) are gone; a mistyped invitation is fixed by
 * deleting the never-activated invite and inviting again. Changing your OWN email (Twenty user.resolver.ts:785
 * updateUserEmail) is OwnEmailChangeService: it checks every rule, then calls `openOwnRequestTx` / `refreshOwnRequestTx`
 * here (the only writers of a request) and reuses `confirm()`.
 *
 * confirm():  pre-auth, by token. Applies only a request the person made for their own email (`requested_by` is the user
 *             whose email changes); any other is refused like an invalid link (#525 review F2). Locks the request and the
 *             user, re-checks eligibility and uniqueness, then in one
 *             transaction: changes the email, ends every session, bumps the security version, removes Google/Microsoft
 *             links (they re-link only with a provider-verified match of the new address — a subject never silently
 *             follows the old email), voids outstanding password-reset tokens, audits and notifies the old address.
 */
@Injectable()
export class EmailChangeService {
  /**
   * Phase X SC-01: the confirmed change rewrites `user.email`, which CoreEntityCacheService's `user` display projection
   * holds. Cleared after commit (that cache's own contract). Property-injected so the constructor is unchanged.
   */
  @Inject(CoreEntityCacheService)
  private readonly entityCache!: CoreEntityCacheService;

  constructor(
    private readonly dataSource: DataSource,
    private readonly tenantContext: TenantContextService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly securityVersion: SecurityVersionService,
    private readonly auditService: AuditService,
    private readonly emailOutbox: EmailOutboxService,
    private readonly emailQueue: EmailQueueService,
    private readonly secondFactor: LoginSecondFactorPolicyService,
    private readonly organisationRequirement: OrganisationTwoFactorRequirementStore,
  ) {}

  async confirm(token: string): Promise<{ confirmed: true }> {
    if (!/^[0-9a-f]{64}$/.test(token)) throw new BadRequestException(INVALID_LINK);
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const [found] = await this.dataSource.query<Array<{ requestId: string; organisationId: string; userId: string }>>(
      'SELECT * FROM core.auth_find_email_change_request($1)',
      [tokenHash],
    );
    if (!found) throw new BadRequestException(INVALID_LINK);
    const ctx: AuthContext = { organisationId: found.organisationId, workspaceId: null, userId: found.userId, role: '' };
    // Owner H123: read before the transaction (the policy runs its own tenant-context read; no new SQL), enforced inside it
    // only once the request is known to be open, so a used or expired link still answers INVALID_LINK. A database error
    // propagates: no change (fail closed).
    const enrolmentRequired = await this.enrolmentRequiredAtConfirm(found.userId, found.organisationId);

    const notice = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Lock order: request, then user.
      const [request] = await manager.query<Array<{ id: string; new_email: string; requested_by: string | null }>>(
        `SELECT id, new_email, requested_by FROM core.email_change_request
          WHERE id = $1 AND token_hash = $2 AND confirmed_at IS NULL AND cancelled_at IS NULL AND expires_at > now()
          FOR UPDATE`,
        [found.requestId, tokenHash],
      );
      if (!request) throw new BadRequestException(INVALID_LINK);
      // H103 (#525 separate review F2): only a change the person asked for themselves is ever applied. A request someone
      // else started before H103 removed those routes (a manager or CEO; or one whose requester was deleted, so
      // `requested_by` is NULL) is refused with the same uniform answer. Nothing is written: the transaction rolls back,
      // the request is left as it is and simply expires (no new cancel reason).
      if (request.requested_by !== found.userId) throw new BadRequestException(INVALID_LINK);
      // #557 delta review I1 (owner first): the "Require two-factor" switch read again INSIDE this transaction with the
      // share lock (H98 E's statement), between the request and the user lock, the order the factor-disable transaction
      // uses. A switch-on (FOR NO KEY UPDATE on the same row) either waits for this commit, or is seen here and refuses.
      // An invisible organisation throws (fail closed).
      const switchOn = await this.organisationRequirement.readForShare(manager, found.organisationId);
      const [user] = await manager.query<Array<{ id: string; email: string; first_name: string; status: string; totp_enabled: boolean }>>(
        `SELECT id, email, first_name, status, totp_enabled FROM core."user" WHERE id = $1 FOR UPDATE`,
        [found.userId],
      );
      if (!user || user.status !== UserStatus.ACTIVE) {
        await this.cancelTx(manager, request.id, 'account_not_active');
        return { cancelled: true as const };
      }
      if (await this.isProtectedTx(manager, user.id)) {
        await this.cancelTx(manager, request.id, 'protected_account');
        return { cancelled: true as const };
      }
      // Owner H123: thrown inside the transaction, so it rolls back with nothing written (the email, sessions and
      // request are unchanged).
      if (enrolmentRequired || (switchOn && user.totp_enabled !== true)) {
        throw new ForbiddenException({
          code: CONFIRM_ENROLMENT_REQUIRED_CODE,
          reason: CONFIRM_ENROLMENT_REQUIRED_REASON,
          message: CONFIRM_ENROLMENT_REQUIRED_MESSAGE,
        });
      }
      // Savepoint: the cross-organisation uniqueness trigger raises inside this transaction, and the request must still be
      // cancelled (committed) when the new address turned out to be taken in the meantime.
      await manager.query('SAVEPOINT email_change_apply');
      try {
        await this.assertEmailAvailableTx(manager, found.organisationId, request.new_email);
        await manager.query(`UPDATE core."user" SET email = $2 WHERE id = $1`, [user.id, request.new_email]);
        await manager.query('RELEASE SAVEPOINT email_change_apply');
      } catch (error) {
        if (error instanceof ConflictException || isEmailUnavailableViolation(error)) {
          await manager.query('ROLLBACK TO SAVEPOINT email_change_apply');
          await this.cancelTx(manager, request.id, 'email_unavailable');
          return { cancelled: true as const };
        }
        throw error;
      }
      await manager.query(`UPDATE core.email_change_request SET confirmed_at = now() WHERE id = $1`, [request.id]);
      await this.securityVersion.bumpUser(manager, user.id);
      await this.refreshTokens.revokeAllForUser(manager, user.id, 'email_changed');
      await manager.query(`SELECT core.unlink_provider_identities_for_user($1)`, [user.id]);
      await manager.query(`UPDATE core.password_reset_token SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`, [user.id]);
      await this.auditService.record(manager, ctx, AuditAction.EMAIL_CHANGE_CONFIRMED, {
        targetUserId: user.id,
        actorUserId: null,
        metadata: { from: user.email, to: request.new_email, requestedBy: request.requested_by },
      });
      const row = await this.emailOutbox.enqueue(manager, {
        organisationId: found.organisationId,
        jobType: EmailOutboxJobType.NOTIFICATION,
        recipientEmail: user.email,
        targetUserId: user.id,
        rendered: renderEmailChangeNoticeEmail({ firstName: user.first_name, stage: 'completed' }),
      });
      return { cancelled: false as const, row };
    });
    // A request that can no longer be honoured is cancelled (committed above) and reported exactly like an invalid link.
    if (notice.cancelled) throw new BadRequestException(INVALID_LINK);
    // SC-01: after commit, never inside the transaction (a rolled-back change must not drop a still-valid entry).
    await this.entityCache.invalidate('user', found.userId);
    void this.emailOutbox.tryFastPublish((id, orgId) => this.emailQueue.publish(id, orgId, URGENT_EMAIL_NOTICE.EMAIL_CHANGE_SECURITY), notice.row);
    return { confirmed: true };
  }

  /**
   * Opens the caller's own request inside the caller's transaction (OwnEmailChangeService has already checked every rule
   * with the user row locked). The user is always the requester: there is no other-person path (H103).
   */
  async openOwnRequestTx(manager: EntityManager, p: { organisationId: string; userId: string; newEmail: string; tokenHash: string }): Promise<{ expiresAt: Date }> {
    await manager.query(OWN_REQUEST_SUPERSEDE_SQL, [p.userId]);
    const [row] = await manager.query<Array<{ expires_at: Date }>>(OWN_REQUEST_INSERT_SQL, [p.organisationId, p.userId, p.newEmail, p.tokenHash]);
    return { expiresAt: row!.expires_at };
  }

  /** A fresh token for the caller's own open request; null when it is no longer open (confirmed, cancelled or expired). */
  async refreshOwnRequestTx(manager: EntityManager, p: { requestId: string; userId: string; tokenHash: string }): Promise<{ newEmail: string; expiresAt: Date } | null> {
    // TypeORM's manager.query() returns [rows, rowCount] for an UPDATE (RETURNING included), not the rows themselves.
    const [rows] = await manager.query<[Array<{ new_email: string; expires_at: Date }>, number]>(OWN_REQUEST_REFRESH_SQL, [p.requestId, p.tokenHash, p.userId]);
    const row = rows?.[0];
    return row ? { newEmail: row.new_email, expiresAt: row.expires_at } : null;
  }

  /**
   * Owner H123 at confirm. The confirm is pre-auth, so the session's roles are not known: the subject is the account
   * alone (no roles, not a platform admin, the web target). The organisation switch covers every member whatever their
   * roles, so the owner's rule is fully checked; the role-based AUTH_MFA_ENFORCE_* env classes (all off, retiring) are
   * checked at request and resend, where the session's roles are known.
   */
  private async enrolmentRequiredAtConfirm(userId: string, organisationId: string): Promise<boolean> {
    const requirement = await this.secondFactor.requirementFor({
      userId,
      organisationId,
      workspaceId: null,
      roles: [],
      isPlatformAdmin: false,
      applicationTarget: 'manager_web',
    });
    return requirement === 'enroll';
  }

  private async isProtectedTx(manager: EntityManager, userId: string): Promise<boolean> {
    const [row] = await manager.query<Array<{ ok: boolean }>>(`SELECT core.is_active_platform_admin($1) AS ok`, [userId]);
    return row?.ok === true;
  }

  private async assertEmailAvailableTx(manager: EntityManager, organisationId: string, email: string): Promise<void> {
    const [local] = await manager.query<unknown[]>(`SELECT 1 FROM core."user" WHERE organisation_id = $1 AND email = $2`, [organisationId, email]);
    if (local) throw new ConflictException('A user with this email already exists.');
    const [elsewhere] = await manager.query<Array<{ taken: boolean }>>(`SELECT core.email_registered_in_another_organisation($1) AS taken`, [email]);
    if (elsewhere?.taken) throw new ConflictException({ code: EMAIL_UNAVAILABLE_CODE, message: EMAIL_UNAVAILABLE_MESSAGE });
  }

  private async cancelTx(manager: EntityManager, requestId: string, reason: string): Promise<void> {
    await manager.query(`UPDATE core.email_change_request SET cancelled_at = now(), cancel_reason = $2 WHERE id = $1`, [requestId, reason]);
  }
}
