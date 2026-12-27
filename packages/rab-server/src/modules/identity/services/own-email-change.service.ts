import { EmailOutboxJobType, normalizeEmail, UserStatus } from '@rab/shared';
import { ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { EntityManager } from 'typeorm';

import {
  OWN_EMAIL_CHANGE_INSERT_SQL,
  OWN_EMAIL_CHANGE_PENDING_SQL,
  OWN_EMAIL_CHANGE_RESEND_SQL,
  OWN_EMAIL_CHANGE_SUPERSEDE_SQL,
  OWN_WORKSPACE_MEMBERSHIP_COUNT_SQL,
  SELF_EMAIL_CHANGE_ROLES_READ_SQL,
  SelfEmailChangeRole,
} from '../../../database/typeorm/core/own-email-change-sql';
import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { AuthCacheRedisClientProvider } from '../../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { StepUpReauthService } from '../../../engine/core-modules/auth/services/step-up-reauth.service';
import { EmailOutboxService } from '../../../engine/core-modules/email/email-outbox.service';
import { EmailQueueService } from '../../../engine/core-modules/email/email-queue.service';
import { renderEmailChangeNoticeEmail, renderEmailChangeVerificationEmail } from '../../../engine/core-modules/email/templates';
import { EnvironmentService } from '../../../engine/core-modules/environment/environment.service';
import { TOKEN_BUCKET_SCRIPT } from '../../../engine/core-modules/rate-limit/token-bucket';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { EMAIL_UNAVAILABLE_CODE, isEmailUnavailableViolation } from '../../../engine/filters/email-unavailable';

/** Twenty EMAIL_VERIFICATION_TOKEN_EXPIRES_IN: the link to the new address is valid for 1 hour. */
export const OWN_EMAIL_CHANGE_TTL_HOURS = 1;
/** Twenty email-verification.service.ts:205: one minute between two sends of the verification email. */
export const OWN_EMAIL_CHANGE_RESEND_COOLDOWN_MS = 60_000;
/** Twenty verification-email-sending-throttle: 5 a day per user and 5 a day per recipient address. */
export const OWN_EMAIL_CHANGE_DAILY_LIMIT = Object.freeze({ capacity: 5, windowMs: 24 * 60 * 60 * 1000 });

export type EmailChangeBlockedReason = 'ORGANISATION_SETTING' | 'IMPERSONATING' | 'MULTIPLE_WORKSPACES' | 'PLATFORM_ADMIN';

export interface OwnEmailChangeState {
  canChangeEmail: boolean;
  emailChangeBlockedReason: EmailChangeBlockedReason | null;
  pendingEmailChange: { email: string; resendAvailableAt: string; expiresAt: string } | null;
}

/** Same answer for "already in use", "in use in another organisation" and "the same as now" (owner H103). */
const EMAIL_UNAVAILABLE = () => new ConflictException({ code: EMAIL_UNAVAILABLE_CODE, message: 'You can’t use that email address.' });
const MULTIPLE_WORKSPACES_MESSAGE = 'Email can only be updated when you belong to a single workspace.';

/**
 * Owner H103 / §R.7 (27 Dec 2026 04:15 and 04:30), like Twenty: a signed-in user changes THEIR OWN sign-in email.
 * Twenty: user.resolver.ts:785 `updateUserEmail` (step-up if enabled at :799-806, editableProfileFields at :790),
 * user.service.ts:662 `updateUserEmail` (different, single workspace, not in use) and :624
 * `updateEmailFromVerificationToken` (the change itself happens only when the link is used).
 *
 *  - refused while impersonating (Admin Inspect), and for an account that is not active;
 *  - the organisation's `self_email_change_roles` must name the caller's kind (`manager` / `staff`); default managers;
 *  - refused when the caller belongs to more than one workspace (Twenty countUserWorkspaces > 1);
 *  - a platform administrator's email is not changed this way (EmailChangeService.confirm refuses it too; owner Q1);
 *  - a fresh current code when the caller has two-factor on; no code and no password when it is off
 *    (`assertStepUpAuthenticationIfEnabledOrThrow` semantics);
 *  - the new address must differ and not be in use, with one answer for every case;
 *  - a 1-hour link goes to the new address and a notice to the old one; nothing changes until the link is used
 *    (EmailChangeService.confirm: ends every session, bumps the security version, audits, tells the old address);
 *  - limits: 1 minute between sends, 5 a day per user and per recipient (Redis; Redis failing refuses with 503).
 * Layer 2: every rule is checked here, in the service, not only by the route.
 */
@Injectable()
export class OwnEmailChangeService {
  private readonly logger = new Logger(OwnEmailChangeService.name);

  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly stepUp: StepUpReauthService,
    private readonly auditService: AuditService,
    private readonly emailOutbox: EmailOutboxService,
    private readonly emailQueue: EmailQueueService,
    private readonly env: EnvironmentService,
    private readonly redis: AuthCacheRedisClientProvider,
  ) {}

  /** For GET /profile: whether the caller may change their email now, and their own open request (never anyone else's). */
  async state(ctx: AuthContext): Promise<OwnEmailChangeState> {
    if (ctx.inspectedBy) return { canChangeEmail: false, emailChangeBlockedReason: 'IMPERSONATING', pendingEmailChange: null };
    const { blocked, pending } = await this.tenantContext.runInTenantContext(ctx, async (manager) => ({
      blocked: await this.blockedReasonTx(manager, ctx),
      pending: await this.pendingTx(manager, ctx.userId),
    }));
    const resendAvailableAt = pending ? await this.resendAvailableAt(ctx.userId) : null;
    return {
      canChangeEmail: blocked === null,
      emailChangeBlockedReason: blocked,
      pendingEmailChange: pending && resendAvailableAt ? { email: pending.new_email, resendAvailableAt, expiresAt: new Date(pending.expires_at).toISOString() } : null,
    };
  }

  async request(ctx: AuthContext, input: { newEmail: string; code?: string }): Promise<{ pendingEmail: string; resendAvailableAt: string; expiresAt: string }> {
    this.refuseImpersonation(ctx);
    const newEmail = normalizeEmail(typeof input?.newEmail === 'string' ? input.newEmail : '');
    // Eligibility first (nothing about the new address is looked at, and no code is spent, for a caller who may not).
    await this.tenantContext.runInTenantContext(ctx, async (manager) => this.assertAllowedTx(manager, ctx));
    // Twenty assertStepUpAuthenticationIfEnabledOrThrow: a fresh current code only when two-factor is on.
    await this.stepUp.assertCurrentCodeIfEnabled(ctx, input?.code, { requiredMessage: 'Enter your two-factor authentication code to change your email.' });
    await this.admitSend(ctx.userId, newEmail);

    const token = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const queued = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Re-checked inside the writing transaction, with the caller's row locked (a concurrent switch-off or delete wins).
      const [me] = await manager.query<Array<{ email: string; first_name: string; status: string }>>(
        `SELECT email, first_name, status FROM core."user" WHERE id = $1 AND organisation_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [ctx.userId, ctx.organisationId],
      );
      if (!me) throw new NotFoundException('User not found.');
      await this.assertAllowedTx(manager, ctx);
      if (normalizeEmail(me.email) === newEmail) throw EMAIL_UNAVAILABLE();
      await this.assertEmailAvailableTx(manager, ctx.organisationId!, newEmail);

      await manager.query(OWN_EMAIL_CHANGE_SUPERSEDE_SQL, [ctx.userId]);
      const [row] = await manager.query<Array<{ expires_at: Date }>>(OWN_EMAIL_CHANGE_INSERT_SQL, [ctx.organisationId, ctx.userId, newEmail, tokenHash]);
      const verification = await this.emailOutbox.enqueue(manager, {
        organisationId: ctx.organisationId!,
        jobType: EmailOutboxJobType.NOTIFICATION,
        recipientEmail: newEmail,
        targetUserId: ctx.userId,
        rendered: renderEmailChangeVerificationEmail({ confirmUrl: this.confirmUrl(token), expiresInHours: OWN_EMAIL_CHANGE_TTL_HOURS }),
      });
      const notice = await this.emailOutbox.enqueue(manager, {
        organisationId: ctx.organisationId!,
        jobType: EmailOutboxJobType.NOTIFICATION,
        recipientEmail: me.email,
        targetUserId: ctx.userId,
        rendered: renderEmailChangeNoticeEmail({ firstName: me.first_name, stage: 'requested' }),
      });
      await this.auditService.record(manager, ctx, AuditAction.EMAIL_CHANGE_REQUESTED, {
        targetUserId: ctx.userId,
        metadata: { from: me.email, to: newEmail, self: true },
      });
      return { rows: [verification, notice], expiresAt: new Date(row!.expires_at).toISOString() };
    });
    for (const row of queued.rows) void this.emailOutbox.tryFastPublish((id, orgId) => this.emailQueue.publish(id, orgId), row);
    const resendAvailableAt = await this.startCooldown(ctx.userId);
    return { pendingEmail: newEmail, resendAvailableAt, expiresAt: queued.expiresAt };
  }

  /** A new link for the caller's own open request (the previous link stops working). 1 minute between sends. */
  async resend(ctx: AuthContext): Promise<{ resendAvailableAt: string }> {
    this.refuseImpersonation(ctx);
    await this.assertCooldownOver(ctx.userId);
    const pending = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertAllowedTx(manager, ctx);
      return this.pendingTx(manager, ctx.userId);
    });
    if (!pending) throw new NotFoundException({ code: 'EMAIL_CHANGE_NOT_PENDING', message: 'There is no email change waiting to be confirmed.' });
    await this.admitSend(ctx.userId, pending.new_email);

    const token = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const row = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const [updated] = await manager.query<Array<{ new_email: string; expires_at: Date }>>(OWN_EMAIL_CHANGE_RESEND_SQL, [pending.id, tokenHash, ctx.userId]);
      if (!updated) return null;
      return this.emailOutbox.enqueue(manager, {
        organisationId: ctx.organisationId!,
        jobType: EmailOutboxJobType.NOTIFICATION,
        recipientEmail: updated.new_email,
        targetUserId: ctx.userId,
        rendered: renderEmailChangeVerificationEmail({ confirmUrl: this.confirmUrl(token), expiresInHours: OWN_EMAIL_CHANGE_TTL_HOURS }),
      });
    });
    if (!row) throw new NotFoundException({ code: 'EMAIL_CHANGE_NOT_PENDING', message: 'There is no email change waiting to be confirmed.' });
    void this.emailOutbox.tryFastPublish((id, orgId) => this.emailQueue.publish(id, orgId), row);
    return { resendAvailableAt: await this.startCooldown(ctx.userId) };
  }

  // ── rules ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  private refuseImpersonation(ctx: AuthContext): void {
    if (ctx.inspectedBy) throw new ForbiddenException({ code: 'IMPERSONATION_NOT_ALLOWED', message: 'You can’t change the email while viewing another account.' });
  }

  private async assertAllowedTx(manager: EntityManager, ctx: AuthContext): Promise<void> {
    const reason = await this.blockedReasonTx(manager, ctx);
    if (reason === null) return;
    if (reason === 'MULTIPLE_WORKSPACES') throw new ConflictException({ code: 'EMAIL_CHANGE_MULTIPLE_WORKSPACES', message: MULTIPLE_WORKSPACES_MESSAGE });
    if (reason === 'IMPERSONATING') this.refuseImpersonation(ctx);
    throw new ForbiddenException({ code: 'EMAIL_CHANGE_NOT_ALLOWED', reason, message: 'Your organisation doesn’t let you change your email here.' });
  }

  /** Fail closed: no organisation bound, an unknown setting, or an account that is not active all block. */
  private async blockedReasonTx(manager: EntityManager, ctx: AuthContext): Promise<EmailChangeBlockedReason | null> {
    if (ctx.inspectedBy) return 'IMPERSONATING';
    if (!ctx.organisationId) return 'ORGANISATION_SETTING';
    const [me] = await manager.query<Array<{ status: string }>>(`SELECT status FROM core."user" WHERE id = $1 AND deleted_at IS NULL`, [ctx.userId]);
    if (!me || me.status !== UserStatus.ACTIVE) return 'ORGANISATION_SETTING';
    const [admin] = await manager.query<Array<{ ok: boolean }>>(`SELECT core.is_active_platform_admin($1) AS ok`, [ctx.userId]);
    if (admin?.ok === true) return 'PLATFORM_ADMIN';
    const [setting] = await manager.query<Array<{ self_email_change_roles: SelfEmailChangeRole[] | null }>>(SELF_EMAIL_CHANGE_ROLES_READ_SQL);
    const roles = Array.isArray(setting?.self_email_change_roles) ? setting!.self_email_change_roles : [];
    if (!roles.includes(await this.kindOfTx(manager, ctx))) return 'ORGANISATION_SETTING';
    const [count] = await manager.query<Array<{ n: number }>>(OWN_WORKSPACE_MEMBERSHIP_COUNT_SQL, [ctx.userId]);
    if (Number(count?.n ?? 0) > 1) return 'MULTIPLE_WORKSPACES';
    return null;
  }

  /** `manager` for any Manager profile (CEO, Internal, Venue) of the bound organisation; otherwise `staff`. */
  private async kindOfTx(manager: EntityManager, ctx: AuthContext): Promise<SelfEmailChangeRole> {
    const [profile] = await manager.query<unknown[]>(`SELECT 1 FROM core.manager_profile WHERE user_id = $1 AND organisation_id = $2`, [ctx.userId, ctx.organisationId]);
    return profile ? 'manager' : 'staff';
  }

  private async pendingTx(manager: EntityManager, userId: string): Promise<{ id: string; new_email: string; expires_at: Date } | null> {
    const [row] = await manager.query<Array<{ id: string; new_email: string; expires_at: Date }>>(OWN_EMAIL_CHANGE_PENDING_SQL, [userId]);
    return row ?? null;
  }

  private async assertEmailAvailableTx(manager: EntityManager, organisationId: string, email: string): Promise<void> {
    const [local] = await manager.query<unknown[]>(`SELECT 1 FROM core."user" WHERE organisation_id = $1 AND email = $2`, [organisationId, email]);
    if (local) throw EMAIL_UNAVAILABLE();
    try {
      const [elsewhere] = await manager.query<Array<{ taken: boolean }>>(`SELECT core.email_registered_in_another_organisation($1) AS taken`, [email]);
      if (elsewhere?.taken) throw EMAIL_UNAVAILABLE();
    } catch (error) {
      if (isEmailUnavailableViolation(error)) throw EMAIL_UNAVAILABLE();
      throw error;
    }
  }

  private confirmUrl(token: string): string {
    return `${this.env.get('ACCOUNTS_URL')}/confirm-email-change?token=${token}`;
  }

  // ── limits (Redis; fail closed) ───────────────────────────────────────────────────────────────────────────────────

  private key(kind: string, value: string): string {
    return `crewflow:${this.env.get('NODE_ENV')}:login-rate:own-email-${kind}:${createHash('sha256').update(value).digest('hex')}`;
  }

  /** 5 a day per user AND per recipient address, both debited together or neither (TOKEN_BUCKET_SCRIPT). */
  private async admitSend(userId: string, recipient: string): Promise<void> {
    let reply: unknown;
    try {
      const spec = { capacity: OWN_EMAIL_CHANGE_DAILY_LIMIT.capacity, windowMs: OWN_EMAIL_CHANGE_DAILY_LIMIT.windowMs, cost: 1 };
      reply = await this.redis.client.eval(TOKEN_BUCKET_SCRIPT, 2, this.key('user', userId), this.key('recipient', recipient), JSON.stringify([spec, spec]));
    } catch (error) {
      throw this.unavailable(error);
    }
    if (!Array.isArray(reply) || reply.length !== 3) throw this.unavailable(new Error('unexpected token-bucket reply'));
    if (Number(reply[0]) === 1) return;
    const retryAfter = Math.max(1, Math.ceil(Number(reply[2]) / 1000));
    throw new HttpException({ statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'RATE_LIMITED', message: 'Too many email change requests. Please try again later.', retryAfter }, HttpStatus.TOO_MANY_REQUESTS);
  }

  private async startCooldown(userId: string): Promise<string> {
    try {
      await this.redis.client.set(this.key('cooldown', userId), '1', 'PX', OWN_EMAIL_CHANGE_RESEND_COOLDOWN_MS);
    } catch (error) {
      // The email is already queued: a missing cool-down only allows an earlier resend, which the daily limit still caps.
      this.logger.warn(`own-email cool-down not recorded: ${(error as Error).name}`);
    }
    return new Date(Date.now() + OWN_EMAIL_CHANGE_RESEND_COOLDOWN_MS).toISOString();
  }

  private async assertCooldownOver(userId: string): Promise<void> {
    let ttl: number;
    try {
      ttl = Number(await this.redis.client.pttl(this.key('cooldown', userId)));
    } catch (error) {
      throw this.unavailable(error);
    }
    if (ttl > 0) {
      throw new HttpException(
        { statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'EMAIL_CHANGE_RESEND_TOO_SOON', message: 'Please wait a minute before sending the link again.', retryAfter: Math.max(1, Math.ceil(ttl / 1000)) },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async resendAvailableAt(userId: string): Promise<string | null> {
    try {
      const ttl = Number(await this.redis.client.pttl(this.key('cooldown', userId)));
      return new Date(Date.now() + Math.max(0, ttl)).toISOString();
    } catch {
      return null; // shown as "no pending state" rather than a wrong time; the resend itself fails closed
    }
  }

  private unavailable(error: unknown): ServiceUnavailableException {
    this.logger.error(`own-email limit unavailable: ${(error as Error)?.name ?? 'error'}`);
    return new ServiceUnavailableException('Email change is temporarily unavailable. Please try again shortly.');
  }
}
