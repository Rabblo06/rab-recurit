import { EmailOutboxJobType, ManagerType, normalizeEmail, PermissionFlag, PermissionFlagType, UserStatus } from '@rab/shared';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { SecurityVersionService } from '../../../engine/core-modules/auth/services/security-version.service';
import { StepUpReauthService } from '../../../engine/core-modules/auth/services/step-up-reauth.service';
import { RefreshTokenService } from '../../../engine/core-modules/auth/token/services/refresh-token.service';
import { EmailOutboxService } from '../../../engine/core-modules/email/email-outbox.service';
import { EmailQueueService } from '../../../engine/core-modules/email/email-queue.service';
import { renderEmailChangeNoticeEmail, renderEmailChangeVerificationEmail } from '../../../engine/core-modules/email/templates';
import { CoreEntityCacheService } from '../../../engine/core-modules/entity-cache/core-entity-cache.service';
import { EnvironmentService } from '../../../engine/core-modules/environment/environment.service';
import { PermissionsService } from '../../../engine/core-modules/permissions/permissions.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { businessTables } from '../../../engine/core-modules/tenant/business-tables';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { EMAIL_UNAVAILABLE_CODE, EMAIL_UNAVAILABLE_MESSAGE, isEmailUnavailableViolation } from '../../../engine/filters/email-unavailable';

const REQUEST_TTL_HOURS = 24;
const INVALID_LINK = 'This confirmation link is invalid or has expired.';

/**
 * Which accounts the caller's route may start a verified email change for (SF-2 review, PR #248). The route also fixes the
 * permission re-checked in `request`, so a caller cannot pair one route's flag with another route's reach:
 *  - `manager` (`/managers`, `manager.manage`): a Manager or CEO profile of the organisation; a CEO only for an active
 *    platform administrator (403 otherwise), the rule `ManagerService` applies to every CEO mutation;
 *  - `venue_manager` (`/venue-managers`, `venue_manager.create`): a `type: venue` Manager profile of the caller's own
 *    workspace (`ctx.workspaceId`), the scope `VenueManagerService` and `ManagerService.assertVenueRouteTargetTx` enforce;
 *  - `staff` (`/staff`, `staff.edit`): a staff profile of the caller's workspace that the caller created, the scope
 *    `StaffService.changeEmail` enforces (`assertOwned`).
 * Out of scope (or no workspace for the two workspace scopes) is 404. The check runs against the target row locked with
 * FOR UPDATE, in the same transaction that writes the request.
 */
export type EmailChangeTargetScope = 'manager' | 'venue_manager' | 'staff';

const TARGET_SCOPE_FLAG: Readonly<Record<EmailChangeTargetScope, PermissionFlagType>> = {
  manager: PermissionFlag.MANAGER_MANAGE,
  venue_manager: PermissionFlag.VENUE_MANAGER_CREATE,
  staff: PermissionFlag.STAFF_EDIT,
};

/**
 * #525 review / H99 proposal: what `assertActorProof` hands back after the actor's password (and current code) passed in
 * THIS request. Opaque, minted only here, bound to the actor and single use; `request` accepts it in place of checking the
 * proof again, so a caller that already proved (for the INVITED direct correction or before choosing the path) never burns
 * the one-time code twice. Anything else in `proof` is ignored and the proof is checked.
 */
export interface EmailChangeProof {
  readonly __emailChangeProof: unique symbol;
}

export interface EmailChangeRequestResult {
  status: 'pending_verification';
  /** The current (still authoritative) email. The new address is never echoed back. */
  email: string;
}

/**
 * CF-04 (October 15 audit): an email change on an ACTIVE account is a credential change, not a data edit.
 *
 * request():  authorised actor (layer-2 permission re-check here, not only the route guard) + step-up with the actor's own
 *             current password; refused for a platform-admin target; uniqueness checked; one open request per user (a newer
 *             request cancels the older one); a single-use token (only its SHA-256 is stored) mailed to the NEW address and a
 *             notice to the OLD one. `user.email` does not change.
 * confirm():  pre-auth, by token. Locks the request and the user, re-checks eligibility and uniqueness, then in one
 *             transaction: changes the email, ends every session, bumps the security version, removes Google/Microsoft
 *             links (they re-link only with a provider-verified match of the new address — a subject never silently
 *             follows the old email), voids outstanding password-reset tokens, audits and notifies the old address.
 *
 * Pending (never activated) accounts keep the existing direct correction path in StaffService/ManagerService: they hold no
 * credential and no data, and correcting a typo before the invitation is (re)sent is the point of that path.
 */
@Injectable()
export class EmailChangeService {
  /**
   * Phase X SC-01: the confirmed change rewrites `user.email`, which CoreEntityCacheService's `user` display projection
   * holds. Cleared after commit (that cache's own contract). Property-injected so the constructor is unchanged.
   */
  @Inject(CoreEntityCacheService)
  private readonly entityCache!: CoreEntityCacheService;

  /** Proofs minted by `assertActorProof` and not used yet, with the actor they belong to. */
  private readonly liveProofs = new WeakMap<object, string>();

  constructor(
    private readonly dataSource: DataSource,
    private readonly tenantContext: TenantContextService,
    private readonly permissions: PermissionsService,
    private readonly stepUp: StepUpReauthService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly securityVersion: SecurityVersionService,
    private readonly auditService: AuditService,
    private readonly emailOutbox: EmailOutboxService,
    private readonly emailQueue: EmailQueueService,
    private readonly env: EnvironmentService,
  ) {}

  async request(
    ctx: AuthContext,
    params: { targetUserId: string; newEmail: string; currentPassword: string | undefined; code?: string | undefined; proof?: EmailChangeProof; targetScope: EmailChangeTargetScope },
  ): Promise<EmailChangeRequestResult> {
    // Fail closed on anything but the three scopes (e.g. through an `as never` cast): no flag, no reach.
    const requiredPermission = Object.prototype.hasOwnProperty.call(TARGET_SCOPE_FLAG, params?.targetScope) ? TARGET_SCOPE_FLAG[params.targetScope] : null;
    if (!requiredPermission) throw new ForbiddenException('You do not have access to this. Ask an administrator if you need it.');
    if (!this.consumeProof(ctx, params.proof)) await this.assertStepUp(ctx, params.currentPassword, params.code);
    const newEmail = normalizeEmail(params.newEmail);
    const token = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(token).digest('hex');

    const queued = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, requiredPermission))) {
        throw new ForbiddenException('You do not have access to this. Ask an administrator if you need it.');
      }
      const [target] = await manager.query<Array<{ id: string; email: string; first_name: string; status: string }>>(
        // Owner 0g (security review L3): a soft-deleted account is not found (404), whatever its status.
        `SELECT id, email, first_name, status FROM core."user" WHERE id = $1 AND organisation_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [params.targetUserId, ctx.organisationId],
      );
      if (!target) throw new NotFoundException('User not found.');
      await this.assertTargetInScopeTx(manager, ctx, target.id, params.targetScope);
      if (target.status !== UserStatus.ACTIVE) throw new BadRequestException('Only an active account needs a confirmed email change.');
      await this.assertNotProtectedTx(manager, target.id);
      if (normalizeEmail(target.email) === newEmail) throw new BadRequestException("This is already this account's email.");
      await this.assertEmailAvailableTx(manager, ctx.organisationId!, newEmail);

      await manager.query(
        `UPDATE core.email_change_request SET cancelled_at = now(), cancel_reason = 'superseded'
          WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL`,
        [target.id],
      );
      await manager.query(
        `INSERT INTO core.email_change_request (organisation_id, user_id, new_email, token_hash, requested_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6))`,
        [ctx.organisationId, target.id, newEmail, tokenHash, ctx.inspectedBy ?? ctx.userId, REQUEST_TTL_HOURS],
      );
      const confirmUrl = `${this.env.get('ACCOUNTS_URL')}/confirm-email-change?token=${token}`;
      const verification = await this.emailOutbox.enqueue(manager, {
        organisationId: ctx.organisationId!,
        jobType: EmailOutboxJobType.NOTIFICATION,
        recipientEmail: newEmail,
        targetUserId: target.id,
        rendered: renderEmailChangeVerificationEmail({ confirmUrl, expiresInHours: REQUEST_TTL_HOURS }),
      });
      const notice = await this.emailOutbox.enqueue(manager, {
        organisationId: ctx.organisationId!,
        jobType: EmailOutboxJobType.NOTIFICATION,
        recipientEmail: target.email,
        targetUserId: target.id,
        rendered: renderEmailChangeNoticeEmail({ firstName: target.first_name, stage: 'requested' }),
      });
      await this.auditService.record(manager, ctx, AuditAction.EMAIL_CHANGE_REQUESTED, {
        targetUserId: target.id,
        metadata: { from: target.email, to: newEmail },
      });
      return { rows: [verification, notice], email: target.email };
    });
    for (const row of queued.rows) void this.emailOutbox.tryFastPublish((id, orgId) => this.emailQueue.publish(id, orgId), row);
    return { status: 'pending_verification', email: queued.email };
  }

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
      // Lock order: request, then user (the same order request() uses user-then-request only inside its own row set).
      const [request] = await manager.query<Array<{ id: string; new_email: string; requested_by: string | null }>>(
        `SELECT id, new_email, requested_by FROM core.email_change_request
          WHERE id = $1 AND token_hash = $2 AND confirmed_at IS NULL AND cancelled_at IS NULL AND expires_at > now()
          FOR UPDATE`,
        [found.requestId, tokenHash],
      );
      if (!request) throw new BadRequestException(INVALID_LINK);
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

  /**
   * Step-up with the ACTOR's own current password and, when the actor has two-factor on, the actor's current authenticator
   * code in the same request (owner decision H64: changing an email is the one action that keeps the per-action code, like
   * Twenty). A password-less (Google/Microsoft-only) actor cannot pass it.
   */
  /**
   * The actor's proof for any email change of another account (the verified change and the INVITED direct correction,
   * H99 proposal): the actor's own current password AND, when the actor has two-factor on, the current authenticator code
   * in this request (H64, like Twenty). No session grant, no recovery code; the code is replay-protected. 403
   * STEP_UP_REQUIRED without a password, STEP_UP_UNAVAILABLE for an actor without a password, STEP_UP_MFA_REQUIRED /
   * STEP_UP_MFA_INVALID for the code; a wrong password is 403 too. Call it BEFORE any write.
   */
  async assertActorProof(ctx: AuthContext, currentPassword: string | undefined, code: string | undefined): Promise<EmailChangeProof> {
    await this.assertStepUp(ctx, currentPassword, code);
    const proof = Object.freeze({}) as unknown as EmailChangeProof;
    this.liveProofs.set(proof, ctx.userId);
    return proof;
  }

  /** True only for a proof minted by `assertActorProof` for this same actor and not used before; it is used up here. */
  private consumeProof(ctx: AuthContext, proof: EmailChangeProof | undefined): boolean {
    if (!proof || typeof proof !== 'object') return false;
    const owner = this.liveProofs.get(proof);
    this.liveProofs.delete(proof);
    return owner !== undefined && owner === ctx.userId && !ctx.inspectedBy;
  }

  private async assertStepUp(ctx: AuthContext, currentPassword: string | undefined, code: string | undefined): Promise<void> {
    if (ctx.inspectedBy) throw new ForbiddenException('Admin Inspect is read-only.');
    if (!currentPassword) {
      throw new ForbiddenException({ code: 'STEP_UP_REQUIRED', message: 'Confirm your own current password to change this email.' });
    }
    const [row] = await this.tenantContext.runInTenantContext({ ...ctx, workspaceId: null }, (manager) =>
      manager.query<Array<{ passwordHash: string | null }>>('SELECT "passwordHash" FROM core.auth_find_password_hash_by_user_id($1)', [ctx.userId]),
    );
    if (!row?.passwordHash) {
      throw new ForbiddenException({
        code: 'STEP_UP_UNAVAILABLE',
        message: 'Your account signs in without a password, so it cannot confirm this change. Ask an administrator who signs in with a password.',
      });
    }
    await this.stepUp.assertPasswordAndCurrentCode(ctx, currentPassword, code);
  }

  private async isProtectedTx(manager: EntityManager, userId: string): Promise<boolean> {
    const [row] = await manager.query<Array<{ ok: boolean }>>(`SELECT core.is_active_platform_admin($1) AS ok`, [userId]);
    return row?.ok === true;
  }

  /**
   * The route's reach (see `EmailChangeTargetScope`), checked after the target's `core.user` row is locked and before
   * anything else about it is read or written. 404 out of scope.
   *
   * Relies on two invariants of `manager_profile`: `type` never changes after creation, and `workspace_id` only ever goes
   * from NULL to a value. A future feature that moves a Venue Manager between workspaces or changes a profile's type must
   * revisit this check and `ManagerService.assertVenueRouteTargetTx` (a request started in one scope must not survive a move).
   */
  private async assertTargetInScopeTx(manager: EntityManager, ctx: AuthContext, targetUserId: string, scope: EmailChangeTargetScope): Promise<void> {
    const notFound = () => new NotFoundException('User not found.');
    if (scope === 'manager') {
      const profiles = await manager.query<Array<{ type: string }>>(
        `SELECT type FROM core.manager_profile WHERE user_id = $1 AND organisation_id = $2`,
        [targetUserId, ctx.organisationId],
      );
      if (profiles.length === 0) throw notFound();
      if (profiles.some((p) => p.type === ManagerType.CEO)) {
        const [admin] = await manager.query<Array<{ active: boolean }>>(`SELECT core.is_active_platform_admin($1) AS active`, [ctx.userId]);
        if (!admin?.active) throw new ForbiddenException('Only the platform administrator can manage a CEO account.');
      }
      return;
    }
    if (!ctx.workspaceId) throw notFound();
    if (scope === 'venue_manager') {
      const [own] = await manager.query<unknown[]>(
        `SELECT 1 FROM core.manager_profile WHERE user_id = $1 AND organisation_id = $2 AND workspace_id = $3 AND type = $4`,
        [targetUserId, ctx.organisationId, ctx.workspaceId, ManagerType.VENUE],
      );
      if (!own) throw notFound();
      return;
    }
    if (scope === 'staff') {
      const t = businessTables(manager);
      const [own] = await manager.query<unknown[]>(
        `SELECT 1 FROM ${t.staff_profile} WHERE user_id = $1 AND organisation_id = $2 AND created_by = $3`,
        [targetUserId, ctx.organisationId, ctx.userId],
      );
      if (!own) throw notFound();
      return;
    }
    throw notFound();
  }

  private async assertNotProtectedTx(manager: EntityManager, userId: string): Promise<void> {
    if (await this.isProtectedTx(manager, userId)) {
      throw new ForbiddenException({ code: 'PROTECTED_ACCOUNT', message: "A platform administrator's sign-in email can't be changed here." });
    }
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
