import { NotificationType, NotificationTypeType } from '@rab/shared';
import { ForbiddenException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { ManagerProfile } from '../../manager/entities/manager-profile.entity';
import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { cancelOpenEmailChangesTx } from '../../../engine/core-modules/auth/services/email-change-security-reset';
import { RefreshTokenService } from '../../../engine/core-modules/auth/token/services/refresh-token.service';
import { assertSignOutCacheCleared } from '../../../engine/core-modules/auth/services/sign-out-cache-check';
import { EnvironmentService } from '../../../engine/core-modules/environment/environment.service';
import { CoreEntityCacheService } from '../../../engine/core-modules/entity-cache/core-entity-cache.service';
import { FileAccessRegistry } from '../../../engine/core-modules/storage/file-access.registry';
import { FileKind } from '../../../engine/core-modules/storage/file-kinds';
import { FileService } from '../../../engine/core-modules/storage/file.service';
import { StoredFile } from '../../../engine/core-modules/storage/entities/stored-file.entity';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { describeClientIp } from '../../../engine/utils/client-ip.util';
import { UpdateNotificationPreferenceDto } from '../dto/update-notification-preference.dto';
import { UpdateProfileDto } from '../dto/update-profile.dto';
import { UpdateUserPreferenceDto } from '../dto/update-user-preference.dto';
import { NotificationPreference, User, UserPreference, UserSession } from '../entities';
import { usableUserSessionSql } from '../../../engine/core-modules/auth/services/session-validity.service';
import { OwnEmailChangeService, OwnEmailChangeState } from './own-email-change.service';

export interface ProfileResponse {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  jobTitle: string | null;
  avatarKey: string | null;
}

/** GET /profile only: whether the caller may change their own email now, and their own open request (owner H103). */
export type ProfileWithEmailChange = ProfileResponse & OwnEmailChangeState;

export interface SessionSummary {
  familyId: string;
  deviceId: string | null;
  userAgent: string | null;
  /** Display form of the recorded client address (IPv4-mapped IPv6 shown as IPv4). The stored value is unchanged. */
  ip: string | null;
  /** `private` when the recorded address is loopback/private (e.g. a local Docker gateway): the real client IP was not verifiable. */
  ipScope: 'public' | 'private' | null;
  createdAt: Date;
  lastActiveAt: Date;
  isCurrentDevice: boolean;
}

export interface PreferenceResponse {
  theme: string;
  navPreference: string;
  timezone: string | null;
  dateFormat: string;
  timeFormat: string;
  firstDayOfWeek: string;
}

export interface NotificationPreferenceResponse {
  notificationType: NotificationTypeType;
  inAppEnabled: boolean;
  emailEnabled: boolean;
}

/** modules/identity's first real service — own-user self-service operations (Profile/Experience/Account). */
@Injectable()
export class ProfileService implements OnModuleInit {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly refreshTokenService: RefreshTokenService,
    private readonly auditService: AuditService,
    private readonly fileService: FileService,
    private readonly fileRegistry: FileAccessRegistry,
    private readonly entityCache: CoreEntityCacheService,
    private readonly env: EnvironmentService,
    private readonly ownEmailChange: OwnEmailChangeService,
  ) {}

  /**
   * Owner H153 (review-552-H153 M-1): every self-service sign-out shows a failed session-cache delete (503
   * SIGN_OUT_CACHE_NOT_CLEARED), the same rule as POST /auth/logout. Runs after the revoke's transaction committed (the
   * sessions are revoked in PostgreSQL either way); layer 2, so the rule holds for every caller of these methods.
   */
  private async assertSignedOutOfCache(): Promise<void> {
    await assertSignOutCacheCleared(this.env.get('USER_SESSION_CACHE_ENABLED') === true, { revoked: true });
  }

  async getProfile(ctx: AuthContext): Promise<ProfileWithEmailChange> {
    const profile = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const user = await manager.findOneOrFail(User, { where: { id: ctx.userId } });
      const jobTitle = await this.getJobTitle(manager, ctx.userId);
      return this.toProfileResponse(user, jobTitle);
    });
    return { ...profile, ...(await this.ownEmailChange.state(ctx)) };
  }

  async updateProfile(ctx: AuthContext, dto: UpdateProfileDto): Promise<ProfileResponse> {
    const result = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await manager.update(User, ctx.userId, {
        ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
        ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
      });
      // Staff callers have no ManagerProfile row — jobTitle is silently a
      // no-op for them, same "not every caller has one" shape as every
      // other Manager-only field in this codebase.
      if (dto.jobTitle !== undefined) {
        await manager.update(ManagerProfile, { userId: ctx.userId }, { jobTitle: dto.jobTitle });
      }
      const user = await manager.findOneOrFail(User, { where: { id: ctx.userId } });
      const jobTitle = await this.getJobTitle(manager, ctx.userId);
      await this.auditService.record(manager, ctx, AuditAction.PROFILE_UPDATED, {
        targetUserId: ctx.userId,
        metadata: { fields: Object.keys(dto) },
      });
      return this.toProfileResponse(user, jobTitle);
    });
    // Redis checkpoint — Core Entity Cache: firstName/lastName are part of the cached User display
    // projection; jobTitle (ManagerProfile) is not part of either cached projection today.
    await this.entityCache.invalidate('user', ctx.userId);
    return result;
  }

  private async getJobTitle(manager: EntityManager, userId: string): Promise<string | null> {
    const profile = await manager.findOne(ManagerProfile, { where: { userId } });
    return profile?.jobTitle ?? null;
  }

  private toProfileResponse(user: User, jobTitle: string | null): ProfileResponse {
    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      jobTitle,
      // Opaque FILE ID (field name kept for client compatibility) - resolve via GET /files/:id, never an object key.
      avatarKey: user.avatarFileId ?? null,
    };
  }

  onModuleInit(): void {
    // Avatar visibility is bounded by RLS on stored_file; the domain's own rule is what a COMPLETED direct upload means:
    // it becomes the caller's avatar, and the file it replaces is tombstoned.
    this.fileRegistry.register([FileKind.PROFILE_IMAGE], {
      canRead: async () => true,
      onUploadCompleted: async (manager, ctx, file) => {
        const before = await manager.findOneOrFail(User, { where: { id: ctx.userId } });
        await manager.update(User, ctx.userId, { avatarFileId: file.id });
        await this.retireAvatar(manager, before.avatarFileId);
        await this.auditService.record(manager, ctx, AuditAction.PROFILE_UPDATED, { targetUserId: ctx.userId, metadata: { fields: ['avatar'] } });
        await this.entityCache.invalidate('user', ctx.userId);
      },
    });
  }

  async uploadAvatar(ctx: AuthContext, buffer: Buffer): Promise<ProfileResponse> {
    const result = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const before = await manager.findOneOrFail(User, { where: { id: ctx.userId } });
      const file = await this.fileService.store(manager, {
        kind: FileKind.PROFILE_IMAGE,
        organisationId: ctx.organisationId!,
        workspaceId: ctx.workspaceId ?? null,
        resourceType: 'user',
        resourceId: ctx.userId,
        buffer,
        createdBy: ctx.userId,
      });
      await manager.update(User, ctx.userId, { avatarFileId: file.id });
      await this.retireAvatar(manager, before.avatarFileId);
      await this.auditService.record(manager, ctx, AuditAction.FILE_UPLOADED, { entityType: 'stored_file', entityId: file.id, metadata: { kind: file.kind, sizeBytes: file.sizeBytes } });
      await this.auditService.record(manager, ctx, AuditAction.PROFILE_UPDATED, {
        targetUserId: ctx.userId,
        metadata: { fields: ['avatar'] },
      });
      const user = await manager.findOneOrFail(User, { where: { id: ctx.userId } });
      const jobTitle = await this.getJobTitle(manager, ctx.userId);
      return this.toProfileResponse(user, jobTitle);
    });
    await this.entityCache.invalidate('user', ctx.userId);
    return result;
  }

  /** Tombstones the replaced file (row kept as `DELETED`); its object is purged later by `storage:reconcile`, so a rolled-back transaction can never leave an AVAILABLE row whose object is already gone. */
  private async retireAvatar(manager: EntityManager, fileId: string | null | undefined): Promise<void> {
    if (!fileId) return;
    const file = await manager.findOne(StoredFile, { where: { id: fileId } });
    if (file) await this.fileService.tombstone(manager, file, { removeObject: false });
  }

  async deleteAvatar(ctx: AuthContext): Promise<ProfileResponse> {
    const result = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const before = await manager.findOneOrFail(User, { where: { id: ctx.userId } });
      await manager.query(`UPDATE core."user" SET avatar_file_id = NULL, avatar_key = NULL, updated_at = now() WHERE id = $1`, [ctx.userId]);
      await this.retireAvatar(manager, before.avatarFileId);
      await this.auditService.record(manager, ctx, AuditAction.PROFILE_UPDATED, {
        targetUserId: ctx.userId,
        metadata: { fields: ['avatar'] },
      });
      const user = await manager.findOneOrFail(User, { where: { id: ctx.userId } });
      const jobTitle = await this.getJobTitle(manager, ctx.userId);
      return this.toProfileResponse(user, jobTitle);
    });
    await this.entityCache.invalidate('user', ctx.userId);
    return result;
  }

  async getPreferences(ctx: AuthContext): Promise<PreferenceResponse> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const pref = await this.ensurePreference(manager, ctx);
      return this.toPreferenceResponse(pref);
    });
  }

  async updatePreferences(ctx: AuthContext, dto: UpdateUserPreferenceDto): Promise<PreferenceResponse> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.ensurePreference(manager, ctx);
      await manager.update(UserPreference, { userId: ctx.userId }, {
        ...(dto.theme !== undefined ? { theme: dto.theme } : {}),
        ...(dto.navPreference !== undefined ? { navPreference: dto.navPreference } : {}),
        ...(dto.timezone !== undefined ? { timezone: dto.timezone || undefined } : {}),
        ...(dto.dateFormat !== undefined ? { dateFormat: dto.dateFormat } : {}),
        ...(dto.timeFormat !== undefined ? { timeFormat: dto.timeFormat } : {}),
        ...(dto.firstDayOfWeek !== undefined ? { firstDayOfWeek: dto.firstDayOfWeek } : {}),
      });
      const pref = await manager.findOneByOrFail(UserPreference, { userId: ctx.userId });
      return this.toPreferenceResponse(pref);
    });
  }

  private async ensurePreference(manager: EntityManager, ctx: AuthContext): Promise<UserPreference> {
    let pref = await manager.findOne(UserPreference, { where: { userId: ctx.userId } });
    if (!pref) {
      await manager.insert(UserPreference, { userId: ctx.userId, organisationId: ctx.organisationId! });
      pref = await manager.findOneByOrFail(UserPreference, { userId: ctx.userId });
    }
    return pref;
  }

  private toPreferenceResponse(pref: UserPreference): PreferenceResponse {
    return {
      theme: pref.theme,
      navPreference: pref.navPreference,
      timezone: pref.timezone ?? null,
      dateFormat: pref.dateFormat,
      timeFormat: pref.timeFormat,
      firstDayOfWeek: pref.firstDayOfWeek,
    };
  }

  /**
   * P1B: now reads `core.user_session` directly — the first-class session aggregate — instead
   * of reconstructing session boundaries from `refresh_token` family grouping. This fixes the
   * previous implementation's own self-documented inaccuracies: `createdAt` is now the real
   * login time (not derived backward from `familyExpiresAt`), and `lastActiveAt` now reflects
   * genuine authenticated request activity (`SessionValidityService`'s bounded `last_seen_at`
   * bump — see that file), not merely the most recent token ROTATION time.
   */
  async listSessions(ctx: AuthContext): Promise<SessionSummary[]> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Devices fix (2026-10-15): list EXACTLY the sessions `SessionValidityService.assertActive` would accept — not revoked,
      // not absolutely expired, not IDLE-expired, and backed by a live refresh-token family. Previously idle-expired sessions
      // (already refused by the server) stayed listed, which is why one browser appeared as several "active" devices.
      const rows = await this.liveSessionsQuery(manager, ctx.userId).orderBy('us.last_seen_at', 'DESC').getMany();

      return rows.map((row) => {
        const ip = describeClientIp(row.ipAddress);
        return {
        familyId: row.id,
        deviceId: row.deviceId ?? null,
        userAgent: row.userAgent ?? null,
        ip: ip?.display ?? null,
        ipScope: ip?.scope ?? null,
        createdAt: row.createdAt,
        lastActiveAt: row.lastSeenAt,
        // The verified JWT sid is the ONLY source of "which session is this request's own" —
        // never anything client-supplied (P1B item 15's own explicit requirement).
        isCurrentDevice: row.id === ctx.sessionId,
        };
      });
    });
  }

  /**
   * Usable sessions only, using the SAME definition as authentication (`usableUserSessionSql`, shared with
   * `SessionValidityService`) — never a weaker "active" rule of this page's own. Tenant scope comes from RLS (tenant context).
   */
  private liveSessionsQuery(manager: EntityManager, userId: string) {
    return manager
      .createQueryBuilder(UserSession, 'us')
      .where('us.user_id = :userId', { userId })
      .andWhere(usableUserSessionSql('us'));
  }

  /**
   * CF-02: `JwtAuthGuard` rewrites `userId` to the inspected user during an Admin Inspect session, and these routes are behind
   * `JwtAuthGuard` only (`PermissionGuard`'s read-only rule never runs). An inspecting administrator must never revoke the
   * inspected person's sessions, so every session MUTATION refuses while `inspectedBy` is set.
   */
  private assertNotInspecting(ctx: AuthContext): void {
    if (ctx.inspectedBy) throw new ForbiddenException('Sessions cannot be changed while inspecting another account.');
  }

  async revokeSession(ctx: AuthContext, familyId: string): Promise<void> {
    this.assertNotInspecting(ctx);
    await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Scoped to the caller's own userId — a client can never revoke
      // another user's session through this route.
      const owns = await manager.findOne(UserSession, { where: { id: familyId, userId: ctx.userId } });
      if (!owns) throw new NotFoundException('Session not found.');
      if (familyId === ctx.sessionId) {
        throw new ForbiddenException('Log out to end your current session.');
      }
      await this.refreshTokenService.revokeFamily(manager, familyId, 'revoked_by_user');
      await this.auditService.record(manager, ctx, AuditAction.SESSION_REVOKED, { metadata: { sessionId: familyId } });
    });
    await this.assertSignedOutOfCache();
  }

  /**
   * P2.2 — self-service "log out of all other devices": revokes every OTHER live session for the
   * caller, leaving the one making this request alive. `ctx.sessionId` is the verified JWT `sid`
   * (never a client-supplied value), matching `revokeSession`'s own "exact session that makes the
   * request" rule above — the exclusion can't be spoofed by passing a different id in the body,
   * because there is no body; this route takes none.
   */
  async revokeAllOtherSessions(ctx: AuthContext): Promise<{ revokedCount: number }> {
    // Fail closed: with no verified sessionId, there is no safe exclusion to apply — refuse rather
    // than guess which session (if any) should survive.
    this.assertNotInspecting(ctx);
    if (!ctx.sessionId) throw new ForbiddenException('No current session to preserve.');
    const result = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Owner H148 (a), 28 Dec 09:00 (#557 delta review L1): the approved §127 cancel, FIRST (the request row before the
      // session rows, the order confirm() uses), so the session this ends cannot still complete its open email change.
      const emailChangeCancelled = await cancelOpenEmailChangesTx(manager, ctx.userId);
      // Counted with the SAME live predicate the list uses, so "signed out of N devices" matches what the person could see.
      const revokedCount = await this.liveSessionsQuery(manager, ctx.userId).andWhere('us.id <> :current', { current: ctx.sessionId }).getCount();
      await this.refreshTokenService.revokeAllForUserExcept(manager, ctx.userId, ctx.sessionId!, 'revoked_by_user');
      await this.auditService.record(manager, ctx, AuditAction.SESSION_REVOKED, { metadata: { bulk: 'all_other_sessions', revokedCount, emailChangeCancelled } });
      return { revokedCount };
    });
    await this.assertSignedOutOfCache();
    return result;
  }

  /**
   * P2.2 — self-service "log out everywhere," including the device making this request. Reuses
   * `RefreshTokenService.revokeAllForUser` unchanged — the exact same primitive password
   * change/reset and account suspension already call — rather than a new one, per CLAUDE.md's
   * "do not create duplicate session... services." The caller's own next request (with the
   * access token this very call was authenticated with) is denied by `SessionValidityService`
   * exactly like any other revoked session — there is no special-casing of "the request that
   * triggered this."
   */
  async revokeAllSessions(ctx: AuthContext): Promise<{ revokedCount: number }> {
    this.assertNotInspecting(ctx);
    const result = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Owner H124 A1, FIRST (#557 delta review I2): the request row before the session rows, the order confirm() uses.
      const emailChangeCancelled = await cancelOpenEmailChangesTx(manager, ctx.userId);
      const revokedCount = await this.liveSessionsQuery(manager, ctx.userId).getCount();
      await this.refreshTokenService.revokeAllForUser(manager, ctx.userId, 'revoked_by_user');
      await this.auditService.record(manager, ctx, AuditAction.SESSION_REVOKED, { metadata: { bulk: 'all_sessions', revokedCount, emailChangeCancelled } });
      return { revokedCount };
    });
    await this.assertSignedOutOfCache();
    return result;
  }

  async listNotificationPreferences(ctx: AuthContext): Promise<NotificationPreferenceResponse[]> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const rows = await manager.find(NotificationPreference, { where: { userId: ctx.userId } });
      const byType = new Map(rows.map((r) => [r.notificationType, r]));
      return Object.values(NotificationType).map((type) => {
        const row = byType.get(type);
        return {
          notificationType: type,
          inAppEnabled: row?.inAppEnabled ?? true,
          emailEnabled: row?.emailEnabled ?? false,
        };
      });
    });
  }

  async updateNotificationPreference(
    ctx: AuthContext,
    dto: UpdateNotificationPreferenceDto,
  ): Promise<NotificationPreferenceResponse> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const existing = await manager.findOne(NotificationPreference, {
        where: { userId: ctx.userId, notificationType: dto.notificationType },
      });
      const inAppEnabled = dto.inAppEnabled ?? existing?.inAppEnabled ?? true;
      const emailEnabled = dto.emailEnabled ?? existing?.emailEnabled ?? false;

      if (existing) {
        await manager.update(
          NotificationPreference,
          { userId: ctx.userId, notificationType: dto.notificationType },
          { inAppEnabled, emailEnabled },
        );
      } else {
        await manager.insert(NotificationPreference, {
          userId: ctx.userId,
          organisationId: ctx.organisationId!,
          notificationType: dto.notificationType,
          inAppEnabled,
          emailEnabled,
        });
      }

      return { notificationType: dto.notificationType, inAppEnabled, emailEnabled };
    });
  }
}
