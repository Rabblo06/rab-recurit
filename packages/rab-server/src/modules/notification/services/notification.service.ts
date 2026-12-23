import { EmailOutboxJobType, NotificationTypeType } from '@rab/shared';
import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { EmailOutboxService } from '../../../engine/core-modules/email/email-outbox.service';
import { EnvironmentService } from '../../../engine/core-modules/environment/environment.service';
import { PushDeliveryService } from '../../../engine/core-modules/push/push-delivery.service';
import { RealtimeEventService, RealtimeEventType } from '../../../engine/core-modules/realtime/realtime-event.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { escapeHtml } from '../../../engine/utils/escape-html';
import { NotificationPreference, User } from '../../identity/entities';
import { Notification } from '../entities/notification.entity';
import { ifNoneMatchMatches, notificationEtag } from './notification-etag';
import { NotificationUnreadCacheService, UnreadCacheScope } from './notification-unread-cache.service';
import { NotifyFastPublishService } from './notify-fast-publish.service';

/** A conditional GET's outcome: the service decides; the controller only writes the headers and status. */
export type ConditionalResult<T> = { notModified: true; etag: string } | { notModified: false; etag: string; body: T };

/** The caller's inbox revision (0 = never changed since the revision table exists). PK lookup. */
const INBOX_REVISION_SQL = `SELECT r.revision::text AS revision FROM core.notification_inbox_revision r WHERE r.organisation_id = $1 AND r.user_id = $2`;

/** Revision and unread count from ONE snapshot (one statement), so a cache fill or an ETag always matches its count. */
const INBOX_REVISION_AND_UNREAD_SQL = `SELECT COALESCE((SELECT r.revision FROM core.notification_inbox_revision r WHERE r.organisation_id = $1 AND r.user_id = $2), 0)::text AS revision, (SELECT count(*) FROM core.notification n WHERE n.user_id = $2 AND n.read_at IS NULL)::int AS count`;

export interface NotifyParams {
  organisationId: string;
  userId: string;
  type: NotificationTypeType;
  title: string;
  message: string;
  relatedEntityType?: string;
  relatedEntityId?: string;
  /**
   * Bypasses the preference lookup's email default (off, for any type with
   * no explicit `notification_preference` row — see this file's own class
   * doc comment) and always enqueues the email. Reserved for the small set
   * of notifications that are the ONLY delivery channel for information the
   * recipient never sees any other way — e.g. a Venue Manager whose staff
   * selection changed underneath them, on a request they may not be
   * actively watching in-app. Never used to override a REAL, previously
   * saved user preference — `emailEnabled` here only ever fills the gap
   * where no preference row exists at all.
   */
  forceEmail?: boolean;
  /**
   * The email's body text when it must differ from the in-app `message` (e.g. the payslip email adds "open the app to view
   * it"). Plain text, escaped like `message`. Absent ⇒ the email carries `message`, as before.
   */
  emailMessage?: string;
}

/** `emailMessage` only: one escaped paragraph per blank-line-separated block of the plain text. */
function emailHtml(text: string): string {
  return text.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p)}</p>`).join('');
}

/**
 * In-app + (preference-gated) email — no push provider, no WebSocket yet.
 * `notify()` takes an already-open, tenant-bound `EntityManager` (mirrors
 * `AuditService.record`) so both the in-app row and the durable outbox row
 * land in the same transaction as the state change they're about: either
 * all three commit or none does.
 *
 * The email side previously called `EmailService.send()` inline,
 * synchronously, inside this same request — a direct SMTP/API call sitting
 * inside a critical HTTP path (offer sent/accepted/etc.), best-effort
 * try/catch swallowed on failure. Now it durably enqueues instead (same
 * `EmailOutboxService`/dispatcher/worker path every other email type in
 * this app already uses) and relies on the dispatcher's ~2s poll loop
 * rather than a request-time fast-publish — `notify()` is called from deep
 * inside other services' own transactions (`OfferService`), which don't
 * hand back a commit hook. Phase D-Q3 adds an OPT-IN after-commit fast
 * publish (`NotifyFastPublishService`, WORKER_FAST_PUBLISH_NOTIFY, default
 * off) that hooks the transaction's own commit instead of re-plumbing the
 * call sites; with it off, the dispatcher's poll is the only publisher, as
 * before. The actual SMTP/API call always happens in the worker process,
 * never in this request.
 */
@Injectable()
export class NotificationService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly emailOutbox: EmailOutboxService,
    private readonly pushDelivery: PushDeliveryService,
  ) {}

  /** Step 9 unread-badge cache — property-injected so the constructor signature (and every existing construction) is unchanged. */
  @Optional()
  @Inject(NotificationUnreadCacheService)
  private readonly unreadCache?: NotificationUnreadCacheService;

  /** Step 9 — NODE_ENV for the ETag (property-injected, same reason). */
  @Optional()
  @Inject(EnvironmentService)
  private readonly env?: EnvironmentService;

  /** C1b realtime outbox — property-injected so the constructor signature (and every existing construction) is unchanged. */
  @Inject(RealtimeEventService)
  private readonly realtimeEvents!: RealtimeEventService;

  /**
   * Phase D-Q3 (WORKER_FAST_PUBLISH_NOTIFY, default off): registers an AFTER-COMMIT publish of the email/push rows written
   * below, on this same transaction. Property-injected and optional so every existing construction is unchanged; absent
   * or off ⇒ exactly today's behaviour (the dispatcher publishes).
   */
  @Optional()
  @Inject(NotifyFastPublishService)
  private readonly fastPublish?: NotifyFastPublishService;

  /**
   * Consults `notification_preference` before doing anything — both
   * in-app and email delivery are real, preference-gated behaviour, not a
   * dead settings toggle. Defaults (in-app on, email off) match no row
   * existing yet, mirroring ProfileService.listNotificationPreferences.
   */
  async notify(manager: EntityManager, params: NotifyParams): Promise<void> {
    // P2.8 — a suspended organisation's background jobs (shift/clock-in reminders, offer expiry,
    // no-show flags, etc.) never reach this far via an ordinary interactive request — every HTTP
    // route is already blocked by `OrganisationSuspendedGuard`. A WORKER job calls services
    // directly, with no guard chain at all, which is exactly the gap the owner's P2.8 spec's
    // requirement 6 names ("inappropriate background offers, reminders and push notifications").
    // Silently no-ops rather than throwing: `notify()` runs deep inside the CALLER's own
    // transaction (an offer/shift-request state change), and a suspended org's underlying
    // business-state writes are a separate question from whether anyone should be pinged about
    // them — throwing here would also roll back whatever state change the caller was already
    // committing. See docs/HANDOFF.md's P2.8 worker-job audit for which jobs this actually silences
    // (reminders, offer notifications) vs. which keep running untouched (retention/cleanup jobs,
    // which never call this method at all).
    const [org] = await manager.query<Array<{ suspended_at: string | null }>>(
      `SELECT suspended_at FROM core.organisation WHERE id = $1`,
      [params.organisationId],
    );
    if (org?.suspended_at) return;

    const preference = await manager.findOne(NotificationPreference, {
      where: { userId: params.userId, notificationType: params.type },
    });
    const inAppEnabled = preference?.inAppEnabled ?? true;
    const emailEnabled = preference?.emailEnabled ?? (params.forceEmail ?? false);

    if (inAppEnabled) {
      const entry = manager.create(Notification, {
        organisationId: params.organisationId,
        userId: params.userId,
        type: params.type,
        title: params.title,
        message: params.message,
        relatedEntityType: params.relatedEntityType,
        relatedEntityId: params.relatedEntityId,
      });
      await manager.save(entry);
      // Stage 6 — same transaction as the Notification row above, same atomic-outbox pattern
      // every other durable row in this method already uses. A no-op (0 rows) when PUSH_ENABLED
      // is false or the user has no active registered device — never a second notification path.
      await this.pushDelivery.createForNotification(
        manager,
        {
          organisationId: params.organisationId,
          userId: params.userId,
          notificationId: entry.id,
        },
        (rows) => this.fastPublish?.afterCommitPush(manager, rows),
      );
      // C1b realtime (same transaction as the in-app row): notification.created → exactly this notification's
      // recipient, nobody else. Ids only — never the title/message. The bell/list refetch it over REST.
      await this.realtimeEvents.recordForRecipients(manager, {
        organisationId: params.organisationId, eventKey: `notification.created:${entry.id}`, eventType: RealtimeEventType.NOTIFICATION_CREATED, entityType: 'notification', entityId: entry.id,
      }, async () => [{ userId: params.userId, workspaceId: null }]);
    }

    if (emailEnabled) {
      // Phase X SC-01: the recipient address is read LIVE, in this transaction, under RLS — never from
      // CoreEntityCacheService's display cache. An address is a delivery target, not display data: that
      // cache's epoch is bumped in Redis after commit, so a missed or failed bump (or a write path that
      // never bumps) would keep sending — offer, shift and PII-bearing mail included — to the OLD address
      // for up to its TTL after an email change, which is often a takeover-recovery action. One narrow
      // SELECT, the same statement count as the cache-off path before this change.
      const user = await manager.findOne(User, { where: { id: params.userId }, select: { id: true, email: true } });
      if (user) {
        // MAIL-01 — `params.message` (and `.title`) reach this point already
        // assembled from dozens of call sites across services and worker
        // jobs, many of which interpolate manager-controlled free text
        // (venue names, job role names, decline reasons, staff display
        // names) with no escaping of their own. This is the one place every
        // one of those call sites funnels through before becoming HTML, so
        // it is the one place that needs to escape — not each caller
        // individually. `<p>...</p>` is trusted TEMPLATE markup; only the
        // interpolated VALUE is escaped. The plain-text alternative
        // (`text:`) is left exactly as `params.message` was written —
        // escaping is an HTML-only concern (§33: plain text must never
        // contain HTML entities as user-visible text).
        const row = await this.emailOutbox.enqueue(manager, {
          organisationId: params.organisationId,
          jobType: EmailOutboxJobType.NOTIFICATION,
          recipientEmail: user.email,
          targetUserId: params.userId,
          rendered:
            params.emailMessage !== undefined
              ? { subject: params.title, html: emailHtml(params.emailMessage), text: params.emailMessage }
              : { subject: params.title, html: `<p>${escapeHtml(params.message)}</p>`, text: params.message },
        });
        // Phase D-Q3: after commit only (never inside this transaction); off by default.
        this.fastPublish?.afterCommitEmail(manager, { id: row.id, organisationId: row.organisationId });
      }
    }
  }

  list(ctx: AuthContext): Promise<Notification[]> {
    return this.tenantContext.runInTenantContext(ctx, (manager) => this.findInbox(manager, ctx));
  }

  async unreadCount(ctx: AuthContext): Promise<{ count: number }> {
    const result = await this.unreadCountConditional(ctx, undefined);
    return result.notModified ? { count: 0 } : result.body;
  }

  /**
   * Step 9 — `GET /notifications` with a conditional GET. Runs only after the guards (the caller is authenticated, active
   * and on an allowed application) and inside the caller's own tenant transaction. The revision is read BEFORE the list,
   * so the tag can only ever be older than the body (one extra 200 later), never newer (which could freeze a stale list
   * behind a 304). A matching If-None-Match costs one primary-key read instead of the 50-row list.
   */
  listConditional(ctx: AuthContext, ifNoneMatch: string | string[] | undefined): Promise<ConditionalResult<Notification[]>> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const etag = this.etag(ctx, 'list', await this.readRevision(manager, ctx));
      if (ifNoneMatchMatches(ifNoneMatch, etag)) return { notModified: true, etag };
      return { notModified: false, etag, body: await this.findInbox(manager, ctx) };
    });
  }

  /**
   * Step 9 — `GET /notifications/unread-count` with a conditional GET and the Redis badge cache (both after the guards,
   * inside the caller's tenant transaction, keyed by the verified session only).
   *   - no If-None-Match and the cache off: ONE statement (revision + count, one snapshot) — today's single count;
   *   - If-None-Match matches the current revision: one primary-key read, 304, no count;
   *   - cache on and a hit for the current revision: one primary-key read + one Redis GET;
   *   - otherwise: the one-statement revision + count, then (cache on) a fill under THAT revision, after the transaction.
   * The cache never controls access: a miss, a Redis failure or the flag off reads PostgreSQL.
   */
  async unreadCountConditional(ctx: AuthContext, ifNoneMatch: string | string[] | undefined): Promise<ConditionalResult<{ count: number }>> {
    const scope: UnreadCacheScope | null = ctx.organisationId
      ? { organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, userId: ctx.userId }
      : null;
    const cache = scope && this.unreadCache?.isEnabled() ? this.unreadCache : null;
    type Outcome = { result: ConditionalResult<{ count: number }>; fill?: { revision: string; count: number } };
    const outcome = await this.tenantContext.runInTenantContext(ctx, async (manager): Promise<Outcome> => {
      if (ifNoneMatch || cache) {
        const revision = await this.readRevision(manager, ctx);
        const etag = this.etag(ctx, 'unread-count', revision);
        if (ifNoneMatchMatches(ifNoneMatch, etag)) return { result: { notModified: true, etag } };
        const cached = cache && scope ? await cache.get(scope, revision) : null;
        if (cached !== null) return { result: { notModified: false, etag, body: { count: cached } } };
      }
      const [row] = await manager.query<Array<{ revision: string; count: number }>>(INBOX_REVISION_AND_UNREAD_SQL, [ctx.organisationId, ctx.userId]);
      const revision = row?.revision ?? '0';
      const count = Number(row?.count ?? 0);
      return {
        result: { notModified: false, etag: this.etag(ctx, 'unread-count', revision), body: { count } },
        fill: cache ? { revision, count } : undefined,
      };
    });
    // After the transaction: never hold the database connection on a Redis write. A late fill is refused by the script.
    if (cache && scope && outcome.fill) await cache.fill(scope, outcome.fill.revision, outcome.fill.count);
    return outcome.result;
  }

  private findInbox(manager: EntityManager, ctx: AuthContext): Promise<Notification[]> {
    return manager.find(Notification, {
      where: { userId: ctx.userId },
      order: { createdAt: 'DESC' },
      take: 50,
    });
  }

  private async readRevision(manager: EntityManager, ctx: AuthContext): Promise<string> {
    const [row] = await manager.query<Array<{ revision: string }>>(INBOX_REVISION_SQL, [ctx.organisationId, ctx.userId]);
    return row?.revision ?? '0';
  }

  private etag(ctx: AuthContext, endpoint: 'unread-count' | 'list', revision: string): string {
    return notificationEtag({
      env: this.env?.get('NODE_ENV') ?? 'unknown',
      organisationId: ctx.organisationId,
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      inspectedBy: ctx.inspectedBy,
      endpoint,
      revision,
    });
  }

  async markRead(ctx: AuthContext, id: string): Promise<void> {
    await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const result = await manager.update(Notification, { id, userId: ctx.userId }, { readAt: new Date() });
      if (!result.affected) throw new NotFoundException('Notification not found.');
    });
  }

  async markAllRead(ctx: AuthContext): Promise<void> {
    await this.tenantContext.runInTenantContext(ctx, (manager) =>
      manager
        .createQueryBuilder()
        .update(Notification)
        .set({ readAt: new Date() })
        .where('user_id = :userId', { userId: ctx.userId })
        .andWhere('read_at IS NULL')
        .execute(),
    );
  }
}
