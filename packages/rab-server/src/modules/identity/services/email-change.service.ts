import { EmailOutboxJobType, UserStatus } from '@rab/shared';
import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { SecurityVersionService } from '../../../engine/core-modules/auth/services/security-version.service';
import { RefreshTokenService } from '../../../engine/core-modules/auth/token/services/refresh-token.service';
import { EmailOutboxService } from '../../../engine/core-modules/email/email-outbox.service';
import { EmailQueueService } from '../../../engine/core-modules/email/email-queue.service';
import { renderEmailChangeNoticeEmail } from '../../../engine/core-modules/email/templates';
import { CoreEntityCacheService } from '../../../engine/core-modules/entity-cache/core-entity-cache.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { EMAIL_UNAVAILABLE_CODE, EMAIL_UNAVAILABLE_MESSAGE, isEmailUnavailableViolation } from '../../../engine/filters/email-unavailable';

const INVALID_LINK = 'This confirmation link is invalid or has expired.';

/**
 * CF-04 (October 15 audit): an email change on an ACTIVE account is a credential change, not a data edit.
 *
 * H103 (owner, 27 Dec 04:15, like Twenty): no one changes another person's email. The manager, Venue Manager and staff
 * routes that started a change for someone else (and their `request()` here) are gone; a mistyped invitation is fixed by
 * deleting the never-activated invite and inviting again. Changing your OWN email (Twenty user.resolver.ts:785
 * updateUserEmail) arrives in its own PR and reuses `confirm()`.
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
      const [user] = await manager.query<Array<{ id: string; email: string; first_name: string; status: string }>>(
        `SELECT id, email, first_name, status FROM core."user" WHERE id = $1 FOR UPDATE`,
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
    void this.emailOutbox.tryFastPublish((id, orgId) => this.emailQueue.publish(id, orgId), notice.row);
    return { confirmed: true };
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
