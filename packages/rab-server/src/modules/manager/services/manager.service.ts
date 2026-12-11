import { loadSystemRoleDefaultPermissions } from '../../identity/services/system-role-permissions';
import { lockLiveUser } from '../../identity/services/live-user-lock';
import { ARCHIVE_TRANSITIONS, ArchiveState, archiveStateOf, assertTransition, EmailOutboxJobType, EmailOutboxStatusType, ManagerType, ManagerTypeType, normalizeEmail, PermissionFlag, USER_STATUS_TRANSITIONS, UserStatus } from '@rab/shared';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PermissionsService } from '../../../engine/core-modules/permissions/permissions.service';
import { CoreEntityCacheService } from '../../../engine/core-modules/entity-cache/core-entity-cache.service';
import { EntityManager, In, IsNull } from 'typeorm';

import { AccountInvite, EmailOutbox, Organisation, OrganisationMember, Permission, Role, RolePermission, User, UserRole } from '../../identity/entities';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { businessTables } from '../../../engine/core-modules/tenant/business-tables';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { WorkspaceMembershipService } from '../../../engine/core-modules/tenant/workspace-membership.service';
import { AccountInviteService, InvitationLifecycleStatus } from '../../../engine/core-modules/auth/services/account-invite.service';
import { AccountLifecycleService } from '../../../engine/core-modules/auth/services/account-lifecycle.service';
import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { EmailOutboxService } from '../../../engine/core-modules/email/email-outbox.service';
import { EmailQueueService } from '../../../engine/core-modules/email/email-queue.service';
import { renderAccountActivationEmail, renderBulkNotificationEmail, renderCeoInvitationEmail } from '../../../engine/core-modules/email/templates';
import { RefreshTokenService } from '../../../engine/core-modules/auth/token/services/refresh-token.service';
import { SecurityVersionService } from '../../../engine/core-modules/auth/services/security-version.service';
import { StepUpReauthService } from '../../../engine/core-modules/auth/services/step-up-reauth.service';
import { PlatformAdminService } from '../../../engine/core-modules/platform-admin/platform-admin.service';
import { UserDeletionService } from '../../../engine/core-modules/user-deletion/user-deletion.service';
import { PaginationDto, paginationSkipTake } from '../../../engine/dto/pagination.dto';
import { toIlikePattern } from '../../../engine/utils/ilike-pattern.util';
import { Venue } from '../../venue/entities/venue.entity';
import { BulkEmailDto } from '../../staff/dto/bulk-email.dto';
import { AddNoteDto, NOTE_BODY_MAX_LENGTH } from '../../identity/dto/add-note.dto';
import { ChangePendingEmailDto } from '../../identity/dto/change-pending-email.dto';
import { UserNoteItem, UserNoteService } from '../../identity/services/user-note.service';
import { AuditLogListItem } from '../../../engine/core-modules/audit/audit.service';
import { CreateManagerDto } from '../dto/create-manager.dto';
import { ListManagersDto } from '../dto/list-managers.dto';
import { ListVenueManagersDto } from '../dto/list-venue-managers.dto';
import { UpdateManagerDto } from '../dto/update-manager.dto';
import { ManagerProfile } from '../entities/manager-profile.entity';
import { ManagerVenue } from '../entities';
import { EmailChangeRequestResult, EmailChangeService } from '../../identity/services/email-change.service';
import { ChangeEmailDto } from '../../identity/dto/change-email.dto';
import { assertPlatformAdminTargetAllowed } from '../../../engine/core-modules/platform-admin/platform-admin-target-guard';

/** Same allowlist-via-lookup-map pattern as `StaffService`'s `STAFF_SORT_COLUMNS` — see that file's comment. */
const MANAGER_SORT_COLUMNS: Record<string, string> = {
  name: 'user.firstName',
  email: 'user.email',
  accountStatus: 'user.status',
  jobTitle: 'mp.jobTitle',
  createdAt: 'mp.createdAt',
};

/** The class flags of the two routes that reach the shared per-record ManagerService methods (SF-2 layer 2). */
export type ManagerRouteFlag = typeof PermissionFlag.MANAGER_MANAGE | typeof PermissionFlag.VENUE_MANAGER_CREATE;

/** Canonical Manager/Venue Manager/CEO role keys and permission sets. `applicationAllowed()` matches these keys exactly, so tests must build identities from them (see `__tests__/integration/helpers/test-identities.ts`). */
export const ROLE_DEFS: Record<string, { key: string; name: string; permissions: string[] }> = {
  [ManagerType.INTERNAL]: {
    key: 'manager',
    name: 'Manager',
    permissions: [
      PermissionFlag.STAFF_VIEW,
      PermissionFlag.STAFF_CREATE,
      PermissionFlag.STAFF_EDIT,
      PermissionFlag.STAFF_DEACTIVATE,
      PermissionFlag.STAFF_VIEW_SENSITIVE,
      PermissionFlag.USER_RESET_PASSWORD,
      PermissionFlag.VENUE_VIEW,
      PermissionFlag.VENUE_CREATE,
      PermissionFlag.VENUE_MANAGER_CREATE,
      PermissionFlag.VENUE_EDIT,
      PermissionFlag.SCHEDULE_VIEW,
      PermissionFlag.SCHEDULE_CREATE,
      PermissionFlag.SCHEDULE_PUBLISH,
      PermissionFlag.SCHEDULE_BULK,
      PermissionFlag.SCHEDULE_OVERRIDE_CONFLICT,
      PermissionFlag.OFFER_SEND,
      PermissionFlag.OFFER_WITHDRAW,
      PermissionFlag.OFFER_CONFIRM,
      PermissionFlag.ATTENDANCE_VIEW,
      PermissionFlag.ATTENDANCE_EDIT,
      PermissionFlag.ATTENDANCE_APPROVE,
      PermissionFlag.ATTENDANCE_CLOCK_OVERRIDE,
      PermissionFlag.PAYROLL_VIEW,
      PermissionFlag.PAYROLL_CALCULATE,
      // Owner decision 2026-10-20: Initial and Internal Managers approve their OWN workspace's payroll
      // (ManagerPayrollApproveDefault1786718900000). Scope and the never-own-hours rule live in PayrollService + RLS.
      PermissionFlag.PAYROLL_APPROVE,
      // Owner decision 2026-10-21 (ManagerMarkPaidInitialManagerCalendar1786719300000): explicit payment confirmation,
      // own workspace only, never one's own pay (PayrollRunService + RLS).
      PermissionFlag.PAYROLL_MARK_PAID,
      PermissionFlag.PAYSLIP_VIEW_ALL,
      PermissionFlag.REVIEW_CREATE,
      PermissionFlag.STAFFING_REQUEST_CREATE,
      PermissionFlag.STAFFING_REQUEST_APPROVE,
      PermissionFlag.REPORT_VIEW,
      PermissionFlag.REPORT_EXPORT,
      PermissionFlag.AUDIT_VIEW,
      // Settings → Members → Roles / Invite (owner decision 2026-10-14): custom workspace-member roles only — system
      // roles are read-only and a custom role can never grant more than its creator holds (MemberRolePolicyService).
      PermissionFlag.ROLE_VIEW,
      PermissionFlag.ROLE_MANAGE,
      // W6-E2E-04 (owner decision 2026-10-23, SettingsViewLeadershipDefault1786720000000): organisation settings are
      // changed by a platform administrator only; the organisation's own leadership SEES them read-only. settings.edit
      // stays withheld from every tenant role and guards no tenant route.
      PermissionFlag.SETTINGS_VIEW,
      PermissionFlag.AI_USE,
      // Staff documents (StaffDocumentPermissions1786722310000; OWNER DECISION pending): own workspace only, non-venue managers
      // only, never one's own document (StaffDocumentService + RLS).
      PermissionFlag.STAFF_DOCUMENT_VIEW,
      PermissionFlag.STAFF_DOCUMENT_MANAGE,
      PermissionFlag.STAFF_DOCUMENT_CONFIGURE,
    ],
  },
  [ManagerType.VENUE]: {
    key: 'venue_manager',
    name: 'Venue Manager',
    permissions: [
      PermissionFlag.STAFF_VIEW,
      PermissionFlag.VENUE_VIEW,
      PermissionFlag.SCHEDULE_VIEW,
      PermissionFlag.ATTENDANCE_VIEW,
      PermissionFlag.REVIEW_CREATE,
      PermissionFlag.STAFFING_REQUEST_CREATE,
      PermissionFlag.REPORT_VIEW,
      // Attendance review: correct a finished shift's times/break with a reason, then Finalise & Send. Confined to the
      // caller's own assigned venues by the service (404 outside) — see VenueManagerAttendanceReviewPermissions1786672500000.
      PermissionFlag.ATTENDANCE_EDIT,
      PermissionFlag.REPORT_EXPORT,
    ],
  },
  /**
   * Everything `manager` (Internal) already has, plus `MANAGER_MANAGE` — the
   * one thing a Manager structurally cannot do (create/manage Manager and
   * Venue Manager accounts). No principled reason to give CEO less
   * operational power than a Manager while giving them structurally more.
   * Deliberately withheld: SETTINGS_EDIT (organisation settings are platform-admin only, W6-E2E-04), USER_MANAGE_PERMISSIONS,
   * PAYROLL_APPROVE/MARK_PAID, DASHBOARD_VIEW — none of these are on
   * `manager` either. ROLE_VIEW/ROLE_MANAGE were added to both on
   * 2026-10-14 for custom workspace-member roles only.
   */
  [ManagerType.CEO]: {
    key: 'ceo',
    name: 'CEO',
    permissions: [
      PermissionFlag.STAFF_VIEW,
      PermissionFlag.STAFF_CREATE,
      PermissionFlag.STAFF_EDIT,
      PermissionFlag.STAFF_DEACTIVATE,
      PermissionFlag.STAFF_VIEW_SENSITIVE,
      PermissionFlag.USER_RESET_PASSWORD,
      PermissionFlag.MANAGER_MANAGE,
      PermissionFlag.VENUE_VIEW,
      PermissionFlag.VENUE_CREATE,
      PermissionFlag.VENUE_EDIT,
      PermissionFlag.SCHEDULE_VIEW,
      PermissionFlag.SCHEDULE_CREATE,
      PermissionFlag.SCHEDULE_PUBLISH,
      PermissionFlag.SCHEDULE_BULK,
      PermissionFlag.SCHEDULE_OVERRIDE_CONFLICT,
      PermissionFlag.OFFER_SEND,
      PermissionFlag.OFFER_WITHDRAW,
      PermissionFlag.OFFER_CONFIRM,
      PermissionFlag.ATTENDANCE_VIEW,
      PermissionFlag.ATTENDANCE_EDIT,
      PermissionFlag.ATTENDANCE_APPROVE,
      PermissionFlag.ATTENDANCE_CLOCK_OVERRIDE,
      PermissionFlag.PAYROLL_VIEW,
      PermissionFlag.PAYROLL_CALCULATE,
      PermissionFlag.PAYSLIP_VIEW_ALL,
      PermissionFlag.REVIEW_CREATE,
      PermissionFlag.STAFFING_REQUEST_CREATE,
      PermissionFlag.STAFFING_REQUEST_APPROVE,
      PermissionFlag.REPORT_VIEW,
      PermissionFlag.REPORT_EXPORT,
      PermissionFlag.AUDIT_VIEW,
      PermissionFlag.ROLE_VIEW,
      PermissionFlag.ROLE_MANAGE,
      // W6-E2E-04: read-only organisation settings (see the `manager` entry above).
      PermissionFlag.SETTINGS_VIEW,
      PermissionFlag.AI_USE,
      // AI Phase 1 "real models only" (AiSettingsPermission1786720240000): choose the organisation's AI model per tier.
      // CEO only — the service and the RLS writer predicate also require the CEO, whatever role carries the flag.
      PermissionFlag.AI_SETTINGS,
      // AI Phase 6a (AiAgentsPermission1786721030000, P6-D12): define AI agents (storage only until EX-3). CEO only — the
      // service and the RLS writer predicate `core.ai_agent_writer()` also require the CEO, whatever role carries the flag.
      PermissionFlag.AI_AGENTS_MANAGE,
    ],
  },
};

export interface PendingInviteSummary {
  sendNumber: number;
  maxSendAttempts: number;
  expiresAt: Date;
  cleanupAt: Date | null;
}

export interface ManagerSummary {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string | null;
  avatarKey: string | null;
  type: string;
  /** The organisation's current Initial Manager (an internal manager) — distinct from `type`; never true for a venue manager. */
  isInitialManager: boolean;
  jobTitle: string | null;
  createdAt: Date;
  accountStatus: string;
  invitationStatus: InvitationLifecycleStatus | null;
  mustResetPassword: boolean;
  pendingInvite: PendingInviteSummary | null;
  /** Wave 5: set while the manager profile is archived; null otherwise. */
  archivedAt: Date | null;
}

const MAX_SEND_ATTEMPTS = 3;

@Injectable()
export class ManagerService {
  @Inject(PermissionsService)
  private readonly permissions!: PermissionsService;

  /**
   * Phase X SC-01: every write below that changes a field of CoreEntityCacheService's `user` display projection (name,
   * email, avatar) or removes the row clears that entry AFTER its transaction commits (the cache's own contract). A
   * failed transaction never reaches the call. Property-injected so the constructor is unchanged.
   */
  @Inject(CoreEntityCacheService)
  private readonly entityCache!: CoreEntityCacheService;

  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly workspaceMembership: WorkspaceMembershipService,
    private readonly accountLifecycle: AccountLifecycleService,
    private readonly accountInvite: AccountInviteService,
    private readonly platformAdmin: PlatformAdminService,
    private readonly auditService: AuditService,
    private readonly refreshTokenService: RefreshTokenService,
    private readonly securityVersion: SecurityVersionService,
    private readonly userDeletion: UserDeletionService,
    private readonly emailOutbox: EmailOutboxService,
    private readonly emailQueue: EmailQueueService,
    private readonly userNote: UserNoteService,
    private readonly stepUpReauth: StepUpReauthService,
    private readonly emailChange: EmailChangeService,
  ) {}

  private async ensureRole(manager: EntityManager, organisationId: string, type: string): Promise<Role> {
    const def = ROLE_DEFS[type]!;
    const withVenueDefaults = async (found: Role): Promise<Role> => {
      if (type === ManagerType.VENUE && found.isSystem) {
        const defaults = await loadSystemRoleDefaultPermissions(manager, def.key, def.permissions);
        if (defaults.length) await manager.createQueryBuilder().insert().into(RolePermission).values(defaults.map(permission => ({ organisationId, roleId: found.id, permissionId: permission.id }))).orIgnore().execute();
      }
      return found;
    };
    const found = await manager.findOne(Role, { where: { organisationId, key: def.key } });
    if (found) return withVenueDefaults(found);

    // Concurrency backstop, the same as StaffService.ensureStaffRole: two Managers creating the organisation's first
    // Manager / Venue Manager / CEO of a type at the same instant can both miss the `findOne` above. A plain insert made
    // the loser fail with 23505 (`role_organisation_id_key_key`) → 500. `ON CONFLICT DO NOTHING` never raises, so it
    // needs no savepoint: the loser's statement waits for the winner's uncommitted insert, inserts nothing once the
    // winner commits (its RolePermission rows below are committed and visible by then), and re-selects the winner's role.
    const inserted: Array<{ id: string }> = await manager.query(
      `INSERT INTO core.role (organisation_id, key, name, is_system)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (organisation_id, key) DO NOTHING
       RETURNING id`,
      [organisationId, def.key, def.name],
    );
    if (inserted.length === 0) {
      return withVenueDefaults(await manager.findOneByOrFail(Role, { organisationId, key: def.key }));
    }
    const role = await manager.findOneByOrFail(Role, { id: inserted[0]!.id });

    // Fail closed: never create a system role missing any of its defaults (see loadSystemRoleDefaultPermissions).
    const permissions = await loadSystemRoleDefaultPermissions(manager, def.key, def.permissions);
    if (permissions.length > 0) {
      await manager.insert(
        RolePermission,
        permissions.map((permission) => ({ roleId: role.id, permissionId: permission.id, organisationId })),
      );
    }
    return role;
  }

  /**
   * Grants an ALREADY-EXISTING, already-active user a real operational identity (role + membership
   * + profile) without creating a new `User` row or sending an invite — for an account that already
   * has credentials and a session, and just needs ordinary org-role operational access alongside
   * whatever it already has. Idempotent: a no-op once the user has any `ManagerProfile`, so it's
   * safe to call unconditionally on every bootstrap-admin run.
   *
   * Built for the Platform Super Admin, per the owner's own explicit requirement: "Super Admin =
   * Normal authorised Crewflow workspace experience + extra Admin Panel in Settings." `platform_
   * admin` and this CEO-shaped operational role are architecturally independent and stay that way —
   * confirmed via `AuthSecuritySnapshotService.loadSecurityRow` (never references `platform_admin`)
   * and `core.is_active_platform_admin()` (never references `user_role`/`role`/`role_permission`).
   * Granting this can never make an ordinary CEO/Manager become a platform admin, and revoking
   * platform_admin can never remove this operational role — the two flags are read, and must stay
   * read, from entirely separate tables with no FK between them.
   */
  async grantOperationalIdentity(manager: EntityManager, ctx: AuthContext, userId: string, type: ManagerTypeType): Promise<void> {
    const existing = await manager.findOne(ManagerProfile, { where: { userId } });
    if (existing) return;

    const role = await this.ensureRole(manager, ctx.organisationId!, type);
    await manager.insert(UserRole, { userId, roleId: role.id, organisationId: ctx.organisationId! });
    await manager.insert(OrganisationMember, { organisationId: ctx.organisationId!, userId });
    await manager.insert(ManagerProfile, { organisationId: ctx.organisationId!, userId, type });
  }

  private toSummary(profile: ManagerProfile, invite?: AccountInvite | null, outboxStatus?: EmailOutboxStatusType | null): ManagerSummary {
    const status = profile.user!.status;
    // Deliberately NOT gated on `!invite.revokedAt`/`!invite.acceptedAt` —
    // the console needs sendNumber/expiresAt/cleanupAt for a cancelled or
    // expired invite too (e.g. "was invitation 3 of 3" gates whether
    // Re-invite is even offered). Which of pending/cancelled/expired/queued/
    // sending/delivery_failed this actually is comes from `invitationStatus`,
    // computed separately below — never conflated with `accountStatus`
    // (User.status).
    const pendingInvite =
      invite && (status === UserStatus.INVITED || status === UserStatus.INVITE_EXPIRED)
        ? { sendNumber: invite.sendNumber, maxSendAttempts: MAX_SEND_ATTEMPTS, expiresAt: invite.expiresAt, cleanupAt: invite.cleanupAt ?? null }
        : null;
    return {
      id: profile.id,
      email: profile.user!.email,
      firstName: profile.user!.firstName,
      lastName: profile.user!.lastName,
      phone: profile.user!.phone ?? null,
      avatarKey: profile.user!.avatarFileId ?? null, // opaque FILE ID
      type: profile.type,
      isInitialManager: profile.isInitialManager === true && !profile.supersededAt,
      jobTitle: profile.jobTitle ?? null,
      createdAt: profile.createdAt,
      accountStatus: status,
      invitationStatus: this.accountInvite.deriveInvitationStatus(status, invite ?? null, outboxStatus),
      mustResetPassword: profile.user!.mustResetPassword,
      pendingInvite,
      archivedAt: profile.archivedAt ?? null,
    };
  }

  /** Batch-fetches each profile's latest AccountInvite row (plus its outbox status) in one query — avoids an N+1 across `list()`. */
  private async toSummaries(manager: EntityManager, profiles: ManagerProfile[]): Promise<ManagerSummary[]> {
    const userIds = profiles.map((p) => p.userId);
    const latestByUser = await this.accountInvite.getLatestManyWithOutboxStatus(manager, userIds);
    return profiles.map((p) => {
      const found = latestByUser.get(p.userId);
      return this.toSummary(p, found?.invite ?? null, found?.outboxStatus ?? null);
    });
  }

  /** Single-record equivalent of `toSummaries` — every non-list method (`update`, `setActive`) uses this, never the bare `toSummary(profile)`, so a pending account's badge/attempt-count/actions are correct everywhere the frontend reads them, not just in the list view. */
  private async toSummaryWithInvite(manager: EntityManager, profile: ManagerProfile): Promise<ManagerSummary> {
    const { invite, outboxStatus } = await this.accountInvite.getLatestWithOutboxStatus(manager, profile.userId);
    return this.toSummary(profile, invite, outboxStatus);
  }

  /**
   * SF-2 layer 2 for a method two routes reach with DIFFERENT class guards: `/managers` (`manager.manage`, the default)
   * and `/venue-managers` (`venue_manager.create`, passed by VenueManagerService after its own-workspace gate). The flag
   * of the caller's route is re-checked first, inside the action's own transaction (403 for any id, before a row is
   * read). Anything but those two flags (e.g. through an `as never` cast) fails closed. `alsoRequires` adds a route's
   * extra method guard (`user.reset_password` on reset / pending-email).
   */
  private async assertRouteFlagTx(
    manager: EntityManager,
    ctx: AuthContext,
    requiredPermission: ManagerRouteFlag,
    alsoRequires?: typeof PermissionFlag.USER_RESET_PASSWORD,
  ): Promise<void> {
    if (requiredPermission !== PermissionFlag.MANAGER_MANAGE && requiredPermission !== PermissionFlag.VENUE_MANAGER_CREATE) {
      throw new ForbiddenException('Managing Manager accounts is not permitted.');
    }
    await this.permissions.assertPermissionTx(manager, ctx, requiredPermission, 'Managing Manager accounts is not permitted.');
    if (alsoRequires) await this.permissions.assertPermissionTx(manager, ctx, alsoRequires, 'Resetting passwords is not permitted.');
  }

  /**
   * CEO accounts are meant to be small, rare, and powerful — mutating one
   * (edit/deactivate/reset-password), not just creating one, requires the
   * platform-admin claim, the same protection level as creation. Any other
   * `MANAGER_MANAGE` holder — including another CEO — is blocked.
   */
  private async assertCeoMutationAllowed(manager: EntityManager, ctx: AuthContext, profile: ManagerProfile): Promise<void> {
    if (profile.type !== ManagerType.CEO) return;
    if (await this.platformAdmin.isPlatformAdminTx(manager, ctx)) return;
    throw new ForbiddenException('Only the platform administrator can manage a CEO account.');
  }

  /**
   * No ownership check — matches `list()`'s own org-wide (not per-Manager-
   * private) visibility for Manager/CEO profiles. Previously missing
   * entirely (no route called it); added so the Users page detail panel —
   * needed for a pending Manager's Resend/Change-email/Cancel actions —
   * has something to fetch, mirroring `StaffService.get()` exactly.
   */
  async get(ctx: AuthContext, id: string): Promise<ManagerSummary> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // SF-2 layer 2: the route's manager.manage, first (403 for any id; jobs / other services skip the guard).
      await this.assertRouteFlagTx(manager, ctx, PermissionFlag.MANAGER_MANAGE);
      return this.getWithin(manager, ctx, id);
    });
  }

  /**
   * `get`'s read inside a transaction the CALLER owns, with NO permission check — the caller has authorised already
   * (same `xxxWithin` convention as `createWithin` / `cancelInviteWithin`). Today only the Admin Panel's
   * `OrganisationOnboardingService.getOrganisation` uses it, behind its own platform-admin re-check, because a platform
   * admin holds no role in the organisation it inspects. Organisation-pinned lookup; not found → 404.
   */
  async getWithin(manager: EntityManager, ctx: AuthContext, id: string): Promise<ManagerSummary> {
    const profile = await manager.findOne(ManagerProfile, { where: { id, organisationId: ctx.organisationId! }, relations: { user: true } });
    if (!profile?.user) throw new NotFoundException('Manager not found.');
    return this.toSummaryWithInvite(manager, profile);
  }

  async list(ctx: AuthContext, dto: ListManagersDto = {}): Promise<{ data: ManagerSummary[]; total: number }> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, PermissionFlag.MANAGER_MANAGE);
      const qb = manager
        .createQueryBuilder(ManagerProfile, 'mp')
        .innerJoinAndSelect('mp.user', 'user') // owner 0g: a soft-deleted account (deleted_at, filtered in the join) is not listed
        .where('mp.organisationId = :orgId', { orgId: ctx.organisationId! });

      if (dto.q) {
        qb.andWhere('(user.firstName ILIKE :q OR user.lastName ILIKE :q OR user.email ILIKE :q)', { q: toIlikePattern(dto.q) });
      }
      if (dto.status) qb.andWhere('user.status = :status', { status: dto.status });
      // Wave 5: archived manager profiles are hidden unless "Show archived".
      if (!dto.includeArchived) qb.andWhere('mp.archivedAt IS NULL');
      if (dto.type) qb.andWhere('mp.type = :type', { type: dto.type });
      if (dto.isInitialManager) qb.andWhere('mp.isInitialManager = true AND mp.supersededAt IS NULL');
      if (dto.createdAtFrom) qb.andWhere('mp.createdAt >= :createdAtFrom', { createdAtFrom: dto.createdAtFrom });
      if (dto.createdAtTo) {
        const exclusive = new Date(dto.createdAtTo);
        exclusive.setUTCDate(exclusive.getUTCDate() + 1);
        qb.andWhere('mp.createdAt < :createdAtToExclusive', { createdAtToExclusive: exclusive.toISOString() });
      }

      const sortColumn = MANAGER_SORT_COLUMNS[dto.sort ?? 'createdAt'] ?? MANAGER_SORT_COLUMNS.createdAt;
      qb.orderBy(sortColumn, (dto.direction ?? 'desc').toUpperCase() as 'ASC' | 'DESC');

      const { skip, take } = paginationSkipTake(dto);
      qb.skip(skip).take(take);

      const [profiles, total] = await qb.getManyAndCount();
      const data = await this.toSummaries(manager, profiles);
      return { data, total };
    });
  }

  /**
   * Venue Managers of ONE workspace: `type = venue` and `workspace_id = ctx.workspaceId` are forced predicates, never
   * request input, and RLS on manager_profile/manager_venue binds the same workspace again. Callers must authorise first
   * (VenueManagerService.listInOwnWorkspace); this method is data access only.
   */
  async listVenueManagersInWorkspace(
    ctx: AuthContext,
    dto: ListVenueManagersDto = {},
    only?: { id: string },
  ): Promise<{ data: Array<ManagerSummary & { venues: Array<{ id: string; name: string }> }>; total: number }> {
    const workspaceId = ctx.workspaceId;
    if (!workspaceId) return { data: [], total: 0 };
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const qb = manager
        .createQueryBuilder(ManagerProfile, 'mp')
        .innerJoinAndSelect('mp.user', 'user') // owner 0g: a soft-deleted account (deleted_at, filtered in the join) is not listed
        .where('mp.organisationId = :orgId', { orgId: ctx.organisationId! })
        .andWhere('mp.workspaceId = :workspaceId', { workspaceId })
        .andWhere('mp.type = :type', { type: ManagerType.VENUE });
      if (only) qb.andWhere('mp.id = :onlyId', { onlyId: only.id });
      if (dto.q) {
        qb.andWhere('(user.firstName ILIKE :q OR user.lastName ILIKE :q OR user.email ILIKE :q)', { q: toIlikePattern(dto.q) });
      }
      if (dto.status) qb.andWhere('user.status = :status', { status: dto.status });
      const sortColumn = MANAGER_SORT_COLUMNS[dto.sort ?? 'createdAt'] ?? MANAGER_SORT_COLUMNS.createdAt;
      qb.orderBy(sortColumn, (dto.direction ?? 'desc').toUpperCase() as 'ASC' | 'DESC');
      const { skip, take } = paginationSkipTake(dto);
      qb.skip(skip).take(take);

      const [profiles, total] = await qb.getManyAndCount();
      const summaries = await this.toSummaries(manager, profiles);
      const ids = profiles.map((p) => p.id);
      const t = businessTables(manager);
      const links: Array<{ manager_profile_id: string; id: string; name: string }> = ids.length
        ? await manager.query(
            `SELECT mv.manager_profile_id, v.id, v.name FROM ${t.manager_venue} mv JOIN ${t.venue} v ON v.id = mv.venue_id
              WHERE mv.manager_profile_id = ANY($1) AND mv.organisation_id = $2 AND mv.workspace_id = $3 ORDER BY v.name`,
            [ids, ctx.organisationId, workspaceId],
          )
        : [];
      const data = summaries.map((s) => ({
        ...s,
        venues: links.filter((l) => l.manager_profile_id === s.id).map((l) => ({ id: l.id, name: l.name })),
      }));
      return { data, total };
    });
  }

  /**
   * Managers are org-wide visible (matches `list()`'s own scoping — no
   * per-Manager private ownership for the Manager roster itself), so the
   * authorization re-derivation here is simpler than Staff's: any id in
   * `dto.userIds` that resolves to a real `ManagerProfile` in the caller's
   * own organisation is included, anything else silently dropped. Same
   * durable-outbox path as every other email in this app — see
   * `StaffService.bulkEmail`'s own doc comment for the full rationale.
   */
  async bulkEmail(
    ctx: AuthContext,
    dto: BulkEmailDto,
    requiredPermission: typeof PermissionFlag.MANAGER_MANAGE | typeof PermissionFlag.VENUE_MANAGER_CREATE = PermissionFlag.MANAGER_MANAGE,
  ): Promise<{ queued: number; skipped: number }> {
    const rows = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Layer 2 (owner decision batch 13, 2026-11-16): sending email is an edit-level action — the route's own flag
      // (`manager.manage`, or `venue_manager.create` for the Venue Manager route) is re-checked here, before any id is
      // read. Fail closed on any other value (e.g. passed through an `as never` cast).
      if (requiredPermission !== PermissionFlag.MANAGER_MANAGE && requiredPermission !== PermissionFlag.VENUE_MANAGER_CREATE) {
        throw new ForbiddenException('Sending email is not permitted.');
      }
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, requiredPermission))) {
        throw new ForbiddenException('Sending email is not permitted.');
      }
      const profiles = await manager.find(ManagerProfile, {
        where: { organisationId: ctx.organisationId!, id: In(dto.userIds) },
        relations: { user: true },
      });
      const outboxRows = await Promise.all(
        profiles
          .filter((p) => p.user)
          .map((p) =>
            this.emailOutbox.enqueue(manager, {
              organisationId: ctx.organisationId!,
              jobType: EmailOutboxJobType.NOTIFICATION,
              recipientEmail: p.user!.email,
              targetUserId: p.userId,
              rendered: renderBulkNotificationEmail({ subject: dto.subject, message: dto.message }),
              createdBy: ctx.userId,
            }),
          ),
      );
      await this.auditService.record(manager, ctx, AuditAction.EMAIL_SENT, {
        metadata: { bulkEmail: true, recipientCount: outboxRows.length, subject: dto.subject, skipped: dto.userIds.length - profiles.length },
      });
      return outboxRows;
    });

    for (const row of rows) {
      void this.emailOutbox.tryFastPublish((id, orgId) => this.emailQueue.publish(id, orgId), row);
    }

    return { queued: rows.length, skipped: dto.userIds.length - rows.length };
  }

  /**
   * Creates a Manager in the PENDING (INVITED) state — no password is
   * generated or accepted here. `AccountInviteService.issue()` (via
   * `sendAccountInvite`) creates the one-time activation token; the account
   * sets its own password at `/auth/activate-account` and becomes ACTIVE
   * there. See `activateAccount()` on `AuthService`.
   */
  async create(ctx: AuthContext, dto: CreateManagerDto): Promise<ManagerSummary & { invite: { sendNumber: number; expiresAt: Date; queued: boolean } | null; emailQueued: boolean }> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // SF-2 layer 2: `POST /managers`'s manager.manage. `createWithin` stays check-free: its other callers (Venue
      // Manager creation, Initial Manager and CEO invitation flows) each authorise with their own rule first.
      await this.assertRouteFlagTx(manager, ctx, PermissionFlag.MANAGER_MANAGE);
      return this.createWithin(manager, ctx, dto);
    });
  }

  /**
   * The creation steps, inside a transaction the CALLER owns. The normal Manager flow (VENUE_MANAGER_CREATE), the
   * CEO target-workspace flow, and P2.9C's Initial Manager invitation (`OrganisationOnboardingService
   * .inviteInitialManager`) all use this, so membership, invite and audit rules are written in one place.
   *
   * `opts.templateRenderer` lets a caller override the email template independent of `dto.type` — needed because
   * `type: 'internal'` is used by BOTH the ordinary same-org "Add Manager" flow (generic template, unchanged) AND
   * the Initial Manager invitation (its own subject, via `renderInitialManagerInvitationEmail`) — `dto.type` alone
   * can't distinguish the two. Omitted, the existing per-type default (CEO's own subject, generic otherwise) is
   * unchanged.
   */
  async createWithin(
    manager: EntityManager,
    ctx: AuthContext,
    dto: CreateManagerDto,
    opts: {
      templateRenderer?: (params: { recipientEmail: string; activationUrl: string }) => ReturnType<typeof renderAccountActivationEmail>;
      /** false: no activation email — the person already proved the address and set a password (CEO invitation acceptance). */
      sendInvite?: boolean;
    } = {},
  ): Promise<ManagerSummary & { invite: { sendNumber: number; expiresAt: Date; queued: boolean } | null; emailQueued: boolean }> {
    const email = normalizeEmail(dto.email);

    // Defense-in-depth alongside CeoCreationGuard (route-level) — protects
    // any future non-HTTP caller of this method too.
    if (dto.type === ManagerType.CEO && !(await this.platformAdmin.isPlatformAdminTx(manager, ctx))) {
      throw new ForbiddenException('Only the platform administrator can create a CEO account.');
    }

    const existingEmail = await manager.findOne(User, {
      where: { organisationId: ctx.organisationId!, email },
    });
    if (existingEmail) throw new ConflictException('A user with this email already exists.');

    const userResult = await manager.insert(User, {
      organisationId: ctx.organisationId!,
      email,
      firstName: dto.firstName,
      lastName: dto.lastName,
      phone: dto.phone,
      // status omitted — the column's own DEFAULT is UserStatus.INVITED,
      // exactly the pending state this flow needs. mustResetPassword
      // defaults to false: there is no password yet to force a reset of.
    });
    const userId = userResult.identifiers[0]!.id as string;

    const role = await this.ensureRole(manager, ctx.organisationId!, dto.type);
    await manager.insert(UserRole, { userId, roleId: role.id, organisationId: ctx.organisationId! });
    // Increment 1 of the User/membership decoupling (see
    // organisation-member.entity.ts) — not read anywhere yet, just kept
    // complete going forward so a later cutover has no backfill gap.
    await manager.insert(OrganisationMember, { organisationId: ctx.organisationId!, userId });

    // A new `venue`-type profile is being assigned INTO the creating
    // Manager's own workspace (Revision 3 §10) — stamped immediately. A
    // new `internal` Manager onboards their own, separate workspace
    // later (ManagerWorkspaceService.create stamps it then); `ceo` has
    // no workspace concept at creation. Neither gets guessed here.
    const profileResult = await manager.insert(ManagerProfile, {
      organisationId: ctx.organisationId!,
      userId,
      type: dto.type,
      jobTitle: dto.jobTitle,
      workspaceId: dto.type === ManagerType.VENUE ? (ctx.workspaceId ?? undefined) : undefined,
    });
    // Hyper Workspace Phase 3: a Venue Manager joins the creating Manager's server-derived workspace (same transaction).
    if (dto.type === ManagerType.VENUE) await this.workspaceMembership.assignToWorkspace(manager, ctx, userId);

    const profile = await manager.findOneByOrFail(ManagerProfile, {
      id: profileResult.identifiers[0]!.id as string,
    });
    profile.user = await manager.findOneByOrFail(User, { id: userId });

    // Account creation must never depend on, or fail because of, email
    // deliverability — see StaffService.create()'s identical comment for
    // the full reasoning (owner decision "always queue": only the
    // EMAIL_DELIVERY_ENABLED configuration, never Worker health, decides
    // whether the invite is queued; the Worker revalidates before sending).
    const emailEnabled = opts.sendInvite === false ? false : this.accountLifecycle.isEmailDeliveryEnabled();
    // P2.9B/C — an explicit override (Initial Manager invitation) wins; otherwise a CEO invite
    // gets its own subject line (same body, see templates.ts's own doc comment on why), and every
    // other type keeps the original generic template unchanged.
    const templateRenderer = opts.templateRenderer ?? (dto.type === ManagerType.CEO ? renderCeoInvitationEmail : undefined);
    const invite = emailEnabled
      ? await this.accountLifecycle.sendAccountInvite(
          manager,
          ctx,
          { userId, email, createdBy: ctx.userId },
          templateRenderer ? { templateRenderer } : {},
        )
      : null;
    await this.auditService.record(manager, ctx, AuditAction.USER_CREATED, {
      targetUserId: userId,
      // What actually happened: true only when an invite outbox row was written in this transaction.
      metadata: { emailQueued: invite !== null },
    });

    if (dto.type === ManagerType.CEO) {
      await this.auditService.record(manager, ctx, AuditAction.CEO_CREATED, {
        entityType: 'user',
        entityId: userId,
      });
    }

    return {
      ...this.toSummary(profile),
      // The invite row is now always durably committed before this
      // returns (A8) — delivery outcome is no longer known synchronously,
      // so this always reflects "queued", never a guess at delivered.
      // Null throughout when no invite was queued (sendInvite: false, or email delivery configured off).
      pendingInvite: invite
        ? { sendNumber: invite.sendNumber, maxSendAttempts: MAX_SEND_ATTEMPTS, expiresAt: invite.expiresAt, cleanupAt: null }
        : null,
      invitationStatus: invite ? ('queued' as const) : null,
      invite: invite ? { sendNumber: invite.sendNumber, expiresAt: invite.expiresAt, queued: invite.queued } : null,
      emailQueued: invite !== null,
    };
  }

  /**
   * Creates the real Manager-side identity for an ACCEPTED email-first member invitation — an additional
   * internal Manager (no workspace yet: they create and own their private workspace on first sign-in, exactly
   * like any other internal Manager) or a Venue Manager (joins the invitation's workspace). Runs inside
   * `MemberInvitationService.accept`'s transaction, under the inviter's re-verified authority (`ctx.userId`).
   * Never creates a CEO: leadership roles are not representable in a member invitation, and the CEO path keeps
   * its own platform-admin-only guard in `createWithin`.
   */
  async createFromAcceptedInvitation(
    manager: EntityManager,
    ctx: AuthContext,
    params: { email: string; firstName: string; lastName: string; passwordHash: string; acceptedAt: Date; type: typeof ManagerType.INTERNAL | typeof ManagerType.VENUE },
  ): Promise<string> {
    if (params.type !== ManagerType.INTERNAL && params.type !== ManagerType.VENUE) {
      throw new ForbiddenException('This role cannot be granted through an invitation.');
    }
    if (params.type === ManagerType.VENUE && !ctx.workspaceId) {
      throw new ForbiddenException('A Venue Manager invitation must belong to a workspace.');
    }
    const userResult = await manager.insert(User, {
      organisationId: ctx.organisationId!,
      email: params.email,
      firstName: params.firstName,
      lastName: params.lastName,
      passwordHash: params.passwordHash,
      mustResetPassword: false,
      emailVerifiedAt: params.acceptedAt,
    });
    const userId = userResult.identifiers[0]!.id as string;

    const role = await this.ensureRole(manager, ctx.organisationId!, params.type);
    await manager.insert(UserRole, { userId, roleId: role.id, organisationId: ctx.organisationId! });
    await manager.insert(OrganisationMember, { organisationId: ctx.organisationId!, userId });
    await manager.insert(ManagerProfile, {
      organisationId: ctx.organisationId!,
      userId,
      type: params.type,
      workspaceId: params.type === ManagerType.VENUE ? (ctx.workspaceId ?? undefined) : undefined,
    });
    if (params.type === ManagerType.VENUE) await this.workspaceMembership.assignToWorkspace(manager, ctx, userId);
    return userId;
  }

  async update(ctx: AuthContext, id: string, dto: UpdateManagerDto, requiredPermission: ManagerRouteFlag = PermissionFlag.MANAGER_MANAGE): Promise<ManagerSummary> {
    let displayChangedFor: string | null = null;
    const summary = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, requiredPermission);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      const profile = await manager.findOne(ManagerProfile, { where: { id }, relations: { user: true } });
      if (!profile?.user) throw new NotFoundException('Manager not found.');
      await lockLiveUser(manager, profile.userId, 'Manager not found.');
      await assertPlatformAdminTargetAllowed(manager, ctx.userId, profile.userId, 'Manager not found.'); // #264 N1
      await this.assertCeoMutationAllowed(manager, ctx, profile);

      const { firstName, lastName, phone, jobTitle } = dto;
      if (firstName !== undefined || lastName !== undefined) displayChangedFor = profile.userId;
      if (firstName !== undefined || lastName !== undefined || phone !== undefined) {
        await manager.update(User, profile.userId, {
          ...(firstName !== undefined && { firstName }),
          ...(lastName !== undefined && { lastName }),
          ...(phone !== undefined && { phone }),
        });
      }
      if (jobTitle !== undefined) {
        await manager.update(ManagerProfile, id, { jobTitle });
      }

      const refreshed = await manager.findOneByOrFail(ManagerProfile, { id });
      refreshed.user = await manager.findOneByOrFail(User, { id: profile.userId });
      return this.toSummaryWithInvite(manager, refreshed);
    });
    await this.invalidateUserDisplay(displayChangedFor);
    return summary;
  }

  /** SC-01: after commit only; a no-op for null (nothing in the projection changed). Best-effort, never throws. */
  private async invalidateUserDisplay(userId: string | null): Promise<void> {
    if (userId) await this.entityCache.invalidate('user', userId);
  }

  /**
   * Suspend/Reactivate — applies only to an already-ACTIVATED account
   * (invitation accepted, password set). `USER_STATUS_TRANSITIONS` alone
   * would technically allow INVITED -> ACTIVE here too (that edge exists for
   * `AuthService.activateAccount()`'s own real invitation-acceptance path),
   * which would let this endpoint silently activate a never-accepted,
   * no-password account — the exact "activate an account merely because an
   * invitation was sent" mistake this task explicitly forbids. Guarded here,
   * same message/shape as `resetPassword`'s pre-existing identical guard.
   */
  async setActive(ctx: AuthContext, id: string, active: boolean, requiredPermission: ManagerRouteFlag = PermissionFlag.MANAGER_MANAGE): Promise<ManagerSummary> {
    await this.stepUpReauth.assertRecentStepUp(ctx, active ? 'user.reactivate' : 'user.deactivate');
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, requiredPermission);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      const profile = await manager.findOne(ManagerProfile, { where: { id }, relations: { user: true } });
      if (!profile?.user) throw new NotFoundException('Manager not found.');
      await lockLiveUser(manager, profile.userId, 'Manager not found.');
      await this.assertCeoMutationAllowed(manager, ctx, profile);
      if (profile.user!.status === UserStatus.INVITED || profile.user!.status === UserStatus.INVITE_EXPIRED) {
        throw new ConflictException('This account has not been activated yet — use Resend Invitation or Re-invite instead.');
      }
      const nextStatus = active ? UserStatus.ACTIVE : UserStatus.SUSPENDED;
      assertTransition(USER_STATUS_TRANSITIONS, profile.user!.status, nextStatus);
      // Wave 5 invariant "archived => suspended": restore first, then reactivate.
      if (active && profile.archivedAt) {
        throw new ConflictException({ code: 'MANAGER_ARCHIVED', message: 'This manager is archived. Restore them before reactivating.' });
      }
      await manager.update(User, profile.userId, { status: nextStatus });
      await this.securityVersion.bumpUser(manager, profile.userId);
      profile.user!.status = nextStatus;
      if (active) await this.workspaceMembership.reinstateForUser(manager, profile.userId);
      else await this.workspaceMembership.suspendForUser(manager, profile.userId);
      // Setting status alone doesn't end an already-issued session — see
      // ActiveAccountGuard for the per-request check this pairs with.
      if (!active) await this.refreshTokenService.revokeAllForUser(manager, profile.userId, 'account_suspended');
      await this.auditService.record(manager, ctx, active ? AuditAction.ACCOUNT_REACTIVATED : AuditAction.ACCOUNT_SUSPENDED, {
        targetUserId: profile.userId,
      });
      return this.toSummaryWithInvite(manager, profile);
    });
  }

  /**
   * Named action `archiveManagerProfile`. Layers: PermissionGuard(MANAGER_MANAGE) on the controller -> re-checked here
   * -> the profile must belong to the caller's organisation (404 otherwise; manager_profile RLS is the backstop) -> a
   * CEO needs the platform-admin claim (existing `assertCeoMutationAllowed`). Preconditions (FLAGGED, see the wave-5
   * report): never yourself; never the organisation's CURRENT Initial Manager (contract §3: whether that slot may be
   * archived is an owner decision — refused until decided); the account must already be suspended (deactivate first),
   * so archiving never changes anyone's access by itself. History (audit, shifts they created, payroll approvals) is
   * untouched.
   */
  async archive(ctx: AuthContext, id: string): Promise<ManagerSummary> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertCanManageManagersTx(manager, ctx);
      const profile = await manager.findOne(ManagerProfile, { where: { id, organisationId: ctx.organisationId! }, relations: { user: true } });
      if (!profile?.user) throw new NotFoundException('Manager not found.');
      await lockLiveUser(manager, profile.userId, 'Manager not found.');
      await this.assertCeoMutationAllowed(manager, ctx, profile);
      assertTransition(ARCHIVE_TRANSITIONS, archiveStateOf(profile.archivedAt), ArchiveState.ARCHIVED);
      if (profile.userId === ctx.userId || profile.userId === ctx.inspectedBy) {
        throw new ConflictException({ code: 'MANAGER_ARCHIVE_SELF', message: 'You cannot archive your own profile.' });
      }
      if (profile.isInitialManager && !profile.supersededAt) {
        throw new ConflictException({ code: 'MANAGER_ARCHIVE_INITIAL_MANAGER', message: "The organisation's Initial Manager cannot be archived." });
      }
      if (profile.user!.status !== UserStatus.SUSPENDED) {
        throw new ConflictException({ code: 'MANAGER_NOT_DEACTIVATED', message: 'Deactivate this manager before archiving them.' });
      }
      await manager.update(ManagerProfile, id, { archivedAt: () => 'now()', archivedBy: ctx.userId } as never);
      await this.auditService.record(manager, ctx, AuditAction.MANAGER_ARCHIVED, {
        entityType: 'manager_profile', entityId: id, targetUserId: profile.userId, metadata: { type: profile.type },
      });
      const reloaded = await manager.findOneOrFail(ManagerProfile, { where: { id }, relations: { user: true } });
      return this.toSummaryWithInvite(manager, reloaded);
    });
  }

  /** Named action `restoreManagerProfile`. Same layers; the account stays suspended (reactivate separately). */
  async restore(ctx: AuthContext, id: string): Promise<ManagerSummary> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertCanManageManagersTx(manager, ctx);
      const profile = await manager.findOne(ManagerProfile, { where: { id, organisationId: ctx.organisationId! }, relations: { user: true } });
      if (!profile?.user) throw new NotFoundException('Manager not found.');
      await lockLiveUser(manager, profile.userId, 'Manager not found.');
      await this.assertCeoMutationAllowed(manager, ctx, profile);
      assertTransition(ARCHIVE_TRANSITIONS, archiveStateOf(profile.archivedAt), ArchiveState.ACTIVE);
      await manager.update(ManagerProfile, id, { archivedAt: null, archivedBy: null });
      await this.auditService.record(manager, ctx, AuditAction.MANAGER_RESTORED, {
        entityType: 'manager_profile', entityId: id, targetUserId: profile.userId, metadata: { type: profile.type },
      });
      const reloaded = await manager.findOneOrFail(ManagerProfile, { where: { id }, relations: { user: true } });
      return this.toSummaryWithInvite(manager, reloaded);
    });
  }

  private async assertCanManageManagersTx(manager: EntityManager, ctx: AuthContext): Promise<void> {
    if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.MANAGER_MANAGE))) {
      throw new ForbiddenException('Managing managers is not permitted.');
    }
  }

  /** Admin-triggered reset — see `StaffService.resetPassword` / `AccountLifecycleService.adminResetPassword`. */
  async resetPassword(ctx: AuthContext, id: string, requiredPermission: ManagerRouteFlag = PermissionFlag.MANAGER_MANAGE): Promise<void> {
    await this.stepUpReauth.assertRecentStepUp(ctx, 'user.password_reset');
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // SF-2 layer 2: the route's class flag AND its method guard user.reset_password.
      await this.assertRouteFlagTx(manager, ctx, requiredPermission, PermissionFlag.USER_RESET_PASSWORD);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      const profile = await manager.findOne(ManagerProfile, { where: { id }, relations: { user: true } });
      if (!profile?.user) throw new NotFoundException('Manager not found.');
      await lockLiveUser(manager, profile.userId, 'Manager not found.');
      await assertPlatformAdminTargetAllowed(manager, ctx.userId, profile.userId, 'Manager not found.'); // #264 N1
      await this.assertCeoMutationAllowed(manager, ctx, profile);
      if (profile.user!.status === UserStatus.INVITED || profile.user!.status === UserStatus.INVITE_EXPIRED) {
        throw new ConflictException('This account has not been activated yet — use Resend Invitation instead.');
      }

      const organisation = await manager.findOneByOrFail(Organisation, { id: ctx.organisationId! });
      await this.accountLifecycle.adminResetPassword(manager, ctx, {
        targetUserId: profile.userId,
        targetEmail: profile.user!.email,
        targetFirstName: profile.user!.firstName,
        organisationName: organisation.name,
      });
    });
  }

  private async findPendingProfileOrFail(manager: EntityManager, ctx: AuthContext, id: string): Promise<ManagerProfile> {
    const profile = await manager.findOne(ManagerProfile, { where: { id }, relations: { user: true } });
    if (!profile?.user) throw new NotFoundException('Manager not found.');
    await lockLiveUser(manager, profile.userId, 'Manager not found.');
    // Security review of #264, F2: a pending platform admin's invitation is never resent, re-pointed or cancelled from the
    // tenant side (404, before the CEO rule's 403 can confirm the account). A platform-admin actor keeps the Admin Panel path.
    await assertPlatformAdminTargetAllowed(manager, ctx.userId, profile.userId, 'Manager not found.');
    await this.assertCeoMutationAllowed(manager, ctx, profile);
    if (profile.user!.status !== UserStatus.INVITED && profile.user!.status !== UserStatus.INVITE_EXPIRED) {
      throw new ConflictException('This account is not a pending invitation.');
    }
    return profile;
  }

  /** "Resend Invitation" — issues attempt N+1 (max 3 total, see AccountInviteService), revoking whatever was active. Never confused with the Resend *email provider* — this always sends through whichever provider is currently configured. */
  /**
   * SF-2 layer 2 (owner decision on PR #207): the caller's route flag is re-checked FIRST, inside this transaction (403
   * for any id, before a row is read). `/managers` carries `manager.manage` + `user.reset_password` (the defaults);
   * `VenueManagerService` passes `venue_manager.create` (+ `user.reset_password`); the Initial Manager resend route
   * carries only its class flag `manager.manage`, so `OrganisationOnboardingService` passes `alsoRequires = null`.
   * Anything but the two route flags fails closed (`assertRouteFlagTx`). A platform administrator, who holds no role in
   * the organisation it acts on, never comes through here: it uses `resendInviteAsPlatformAdmin`.
   */
  async resendInvite(
    ctx: AuthContext,
    id: string,
    requiredPermission: ManagerRouteFlag = PermissionFlag.MANAGER_MANAGE,
    alsoRequires: typeof PermissionFlag.USER_RESET_PASSWORD | null = PermissionFlag.USER_RESET_PASSWORD,
  ): Promise<{ sendNumber: number; expiresAt: Date; queued: boolean }> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, requiredPermission, alsoRequires ?? undefined);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      const profile = await this.findPendingProfileOrFail(manager, ctx, id);
      const { invite } = await this.resendPendingProfileWithin(manager, ctx, profile);
      return invite;
    });
  }

  /**
   * The platform administrator's CEO-invite resend (Admin Panel → organisation → Resend CEO invite; owner decision on PR
   * #207). A platform administrator holds no role in the target organisation, so the route-flag check in `resendInvite`
   * cannot authorise it; this is the separate, explicit authority path. Used ONLY by
   * `OrganisationOnboardingService.resendCeoInvite`.
   *
   * In ONE transaction bound to the target organisation:
   *  1. the caller must be an ACTIVE platform administrator (`core.is_active_platform_admin`, the same server-side check
   *     every platform-admin path uses) and not in an Admin Inspect session → otherwise 403, before any row is read;
   *  2. the reason is re-validated (3–500 characters; a direct caller has no DTO) → 400;
   *  3. the target must be a CEO profile of THAT organisation (organisation- and type-pinned lookup) → otherwise 404; a
   *     CEO that is no longer pending → 409. The platform-admin authority covers the CEO invitation only, never another
   *     Manager's (the same reach `manager_profile`'s platform-admin RLS branch gives);
   *  4. the ordinary resend steps run (new attempt; `user.invite_resent` with `via: platform_admin` + reason, which the
   *     tenant's timeline and the Admin Panel's Audit tab already read), then
   *  5. its OWN audit row, `platform_admin.invite_resent`, naming the target organisation, the CEO profile, the invite
   *     and the reason. Both rows commit or roll back with the resend.
   */
  async resendInviteAsPlatformAdmin(ctx: AuthContext, id: string, opts: { reason: string }): Promise<{ sendNumber: number; expiresAt: Date; queued: boolean }> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertActivePlatformAdminTx(manager, ctx);
      const reason = this.validatedPlatformAdminReason(opts?.reason);
      const profile = await this.findPendingCeoProfileForPlatformAdminOrFail(manager, ctx, id);
      const { invite, inviteId } = await this.resendPendingProfileWithin(manager, ctx, profile, { via: 'platform_admin', reason });
      await this.auditService.record(manager, ctx, AuditAction.PLATFORM_ADMIN_INVITE_RESENT, {
        targetUserId: profile.userId,
        entityType: inviteId ? 'account_invite' : undefined,
        entityId: inviteId ?? undefined,
        metadata: { organisationId: ctx.organisationId, managerProfileId: profile.id, inviteId, sendNumber: invite.sendNumber, reason },
      });
      return invite;
    });
  }

  /** The resend steps, after the caller has authorised and the pending profile is locked. Also returns the new invite's id. */
  private async resendPendingProfileWithin(
    manager: EntityManager,
    ctx: AuthContext,
    profile: ManagerProfile,
    audit?: { via: 'platform_admin'; reason: string },
  ): Promise<{ invite: { sendNumber: number; expiresAt: Date; queued: boolean }; inviteId: string | null }> {
    const invite = await this.accountLifecycle.sendAccountInvite(manager, ctx, {
      userId: profile.userId,
      email: profile.user!.email,
      createdBy: ctx.userId,
    });
    await this.auditService.record(manager, ctx, AuditAction.INVITE_RESENT, {
      targetUserId: profile.userId,
      metadata: { sendNumber: invite.sendNumber, ...(audit ? { via: audit.via, reason: audit.reason } : {}) },
    });
    return { invite, inviteId: await this.latestInviteIdTx(manager, profile.userId) };
  }

  /** The user's newest invitation row (the one just issued, or the one about to be revoked). */
  private async latestInviteIdTx(manager: EntityManager, userId: string): Promise<string | null> {
    const latest = await manager.findOne(AccountInvite, { where: { userId }, order: { sendNumber: 'DESC', createdAt: 'DESC' }, select: { id: true } });
    return latest?.id ?? null;
  }

  /**
   * Platform-admin path gate (layer 2): an ACTIVE platform administrator, re-verified in this transaction; refused in an
   * Admin Inspect session (`ctx.userId` would then be the inspected user, not the administrator). 403 before any row is read.
   */
  private async assertActivePlatformAdminTx(manager: EntityManager, ctx: AuthContext): Promise<void> {
    if (ctx.inspectedBy || !(await this.platformAdmin.isPlatformAdminTx(manager, ctx))) {
      throw new ForbiddenException('Only a platform administrator can manage organisations.');
    }
  }

  private validatedPlatformAdminReason(reason: unknown): string {
    const trimmed = typeof reason === 'string' ? reason.trim() : '';
    if (trimmed.length < 3 || trimmed.length > 500) {
      throw new BadRequestException({ code: 'ADMIN_REASON_REQUIRED', message: 'Give a reason (3–500 characters). It is saved to the audit log.' });
    }
    return trimmed;
  }

  /**
   * The Venue Manager route's flag (`venue_manager.create`) authorises Venue Manager records of the caller's own workspace
   * only. `VenueManagerService` checks that before delegating; this repeats it in the action's own transaction so a direct
   * caller passing that flag cannot reach an Internal Manager or CEO (or another workspace's Venue Manager): 404 otherwise.
   * No-op for the `/managers` flag. (SF-2 review L-1: resend / cancel only; see the PR for the remaining methods.)
   */
  private async assertVenueRouteTargetTx(manager: EntityManager, ctx: AuthContext, id: string, requiredPermission: ManagerRouteFlag): Promise<void> {
    if (requiredPermission !== PermissionFlag.VENUE_MANAGER_CREATE) return;
    if (!ctx.organisationId || !ctx.workspaceId) throw new NotFoundException('Venue Manager not found.');
    const ownVenueManager = await manager.exists(ManagerProfile, {
      where: { id, organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, type: ManagerType.VENUE },
    });
    if (!ownVenueManager) throw new NotFoundException('Venue Manager not found.');
  }

  /** The platform-admin path reaches the target organisation's pending CEO invitation only; anything else is 404. */
  private async findPendingCeoProfileForPlatformAdminOrFail(manager: EntityManager, ctx: AuthContext, id: string): Promise<ManagerProfile> {
    if (!ctx.organisationId) throw new NotFoundException('Manager not found.');
    const isCeoOfThisOrganisation = await manager.exists(ManagerProfile, { where: { id, organisationId: ctx.organisationId, type: ManagerType.CEO } });
    if (!isCeoOfThisOrganisation) throw new NotFoundException('Manager not found.');
    return this.findPendingProfileOrFail(manager, ctx, id);
  }

  /**
   * The Venue Manager route's flag (`venue_manager.create`) authorises Venue Manager records of the caller's own workspace
   * only. `VenueManagerService` checks that before delegating; this repeats it in the action's own transaction so a direct
   * caller passing that flag cannot reach an Internal Manager or CEO (or another workspace's Venue Manager): 404 otherwise.
   * No-op for the `/managers` flag. (SF-2 review L-1: every method here that accepts the Venue Manager flag calls it after
   * the route-flag check and before any row read: `update`, `setActive`, `resetPassword`, `changePendingEmail`,
   * `changeEmail`, `getTimeline`, `listNotes`, `addNote`, `listEmails`.)
   *
   * Relies on two invariants of `manager_profile`: `type` never changes after creation, and `workspace_id` only ever goes
   * from NULL to a value. A future feature that moves a Venue Manager between workspaces (or changes a profile's type) must
   * revisit this pin and `EmailChangeService`'s `venue_manager` scope.
   */
  private async assertVenueRouteTargetTx(manager: EntityManager, ctx: AuthContext, id: string, requiredPermission: ManagerRouteFlag): Promise<void> {
    if (requiredPermission !== PermissionFlag.VENUE_MANAGER_CREATE) return;
    if (!ctx.organisationId || !ctx.workspaceId) throw new NotFoundException('Venue Manager not found.');
    const ownVenueManager = await manager.exists(ManagerProfile, {
      where: { id, organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, type: ManagerType.VENUE },
    });
    if (!ownVenueManager) throw new NotFoundException('Venue Manager not found.');
  }

  /**
   * Corrects a wrong pending email before activation. SECURITY TRADE-OFF /
   * explicit decision: the 3-attempt count is NOT reset by this action — it
   * stays cumulative across the correction. Resetting it on every edit would
   * let an admin bypass the attempt cap by repeatedly "correcting" the
   * email; nothing else in this codebase resets an abuse-prevention counter
   * on an unrelated edit (e.g. login lockout isn't cleared by an admin
   * action either). The old email can never activate the account again —
   * every currently-active token is revoked before the email changes.
   */
  async changePendingEmail(ctx: AuthContext, id: string, dto: ChangePendingEmailDto, requiredPermission: ManagerRouteFlag = PermissionFlag.MANAGER_MANAGE): Promise<{ sendNumber: number; expiresAt: Date; queued: boolean }> {
    await this.stepUpReauth.assertRecentStepUp(ctx, 'user.pending_email.change');
    const newEmail = normalizeEmail(dto.email);
    let emailChangedFor: string | null = null;
    const invite = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, requiredPermission, PermissionFlag.USER_RESET_PASSWORD);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      const profile = await this.findPendingProfileOrFail(manager, ctx, id);
      if (newEmail === profile.user!.email) {
        throw new BadRequestException('This is already the pending email for this account.');
      }
      const existingEmail = await manager.findOne(User, { where: { organisationId: ctx.organisationId!, email: newEmail } });
      if (existingEmail) throw new ConflictException('A user with this email already exists.');

      await this.accountInvite.revokeActive(manager, profile.userId);
      // Same reasoning as cancelInvite()'s password-null step: if this
      // account already activated (password set) against the OLD email
      // before the correction, that password must not silently keep
      // working post-change — null it so the fresh invite below is the
      // only way in again.
      // No "AND password_hash IS NOT NULL" guard — rab_app has zero SELECT
      // privilege on this column (RevokeUserPasswordHashSelectFromApp), so a
      // WHERE clause that reads it would itself be denied. Unconditional
      // NULL is idempotent regardless of the column's current value.
      await manager.query('UPDATE core."user" SET password_hash = NULL WHERE id = $1', [profile.userId]);
      await manager.update(User, profile.userId, { email: newEmail });
      emailChangedFor = profile.userId;
      await this.auditService.record(manager, ctx, AuditAction.INVITE_PENDING_EMAIL_CHANGED, {
        targetUserId: profile.userId,
        metadata: { from: profile.user!.email, to: newEmail },
      });

      return this.accountLifecycle.sendAccountInvite(manager, ctx, { userId: profile.userId, email: newEmail, createdBy: ctx.userId });
    });
    await this.invalidateUserDisplay(emailChangedFor);
    return invite;
  }

  /**
   * Revokes the active token only — `User.status` is deliberately left as
   * INVITED. A cancelled invitation is NOT an account state (never
   * SUSPENDED/DEACTIVATED); it's a property of the `AccountInvite` row
   * itself (`revokedAt` set, `acceptedAt` never set — see
   * `AccountInviteService.deriveInvitationStatus`). Leaving `User.status`
   * untouched is what makes Re-invite "just work": it reuses `resendInvite`
   * unchanged, which already only requires `status IN (INVITED,
   * INVITE_EXPIRED)`. Never hard-deletes here either — that's the cleanup
   * job's job, under its own stricter, dependency-checked conditions.
   *
   * Previously (incorrectly) set `User.status = DEACTIVATED`, which the
   * console then rendered as "Suspended" with a live "Password: Active"
   * badge and a Reactivate button that always 409'd (DEACTIVATED has no
   * transitions out) — a cancelled invite is not a suspended account.
   *
   * ONE addition beyond the token revoke (see `StaffService.cancelInvite`'s
   * own doc comment for the full reasoning): if the account already has a
   * password set (activate-account already completed, no login yet), also
   * null it back out — `revokeActive()` alone is a no-op once a password
   * exists (its query only matches `accepted_at IS NULL`), and
   * `AuthService.login()`'s INVITED-with-a-password branch would otherwise
   * still let them in and self-activate despite this "cancel." Nulling the
   * password avoids reintroducing the exact DEACTIVATED dead-end described
   * above — status stays untouched, Re-invite keeps working unchanged.
   */
  // SF-2 layer 2: the same route-flag re-check as `resendInvite` (same defaults, same callers, same platform-admin split).
  async cancelInvite(
    ctx: AuthContext,
    id: string,
    requiredPermission: ManagerRouteFlag = PermissionFlag.MANAGER_MANAGE,
    alsoRequires: typeof PermissionFlag.USER_RESET_PASSWORD | null = PermissionFlag.USER_RESET_PASSWORD,
  ): Promise<void> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, requiredPermission, alsoRequires ?? undefined);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      await this.cancelInviteWithin(manager, ctx, id);
    });
  }

  /**
   * The platform administrator's CEO-invite revoke (owner decision on PR #207), the counterpart of
   * `resendInviteAsPlatformAdmin`: same gate (active platform admin, not inspecting → 403 before any row is read), same
   * reach (the target organisation's pending CEO invitation only → otherwise 404). Runs the ordinary cancel steps
   * (`user.invite_cancelled`), then writes its OWN `platform_admin.invite_cancelled` row naming the target organisation,
   * the CEO profile and the revoked invite. Used ONLY by `OrganisationOnboardingService.revokeCeoInvite`.
   */
  async cancelInviteAsPlatformAdmin(ctx: AuthContext, id: string): Promise<void> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertActivePlatformAdminTx(manager, ctx);
      const profile = await this.findPendingCeoProfileForPlatformAdminOrFail(manager, ctx, id);
      // The invitation THIS action revokes: the live one (not accepted, not revoked), read under the profile's user lock
      // before revokeActive (the same rows revokeActive revokes). null when nothing was unrevoked (e.g. already cancelled).
      const live = await manager.findOne(AccountInvite, {
        where: { userId: profile.userId, acceptedAt: IsNull(), revokedAt: IsNull() },
        order: { sendNumber: 'DESC', createdAt: 'DESC' },
        select: { id: true },
      });
      const inviteId = live?.id ?? null;
      await this.cancelPendingProfileWithin(manager, ctx, profile);
      await this.auditService.record(manager, ctx, AuditAction.PLATFORM_ADMIN_INVITE_CANCELLED, {
        targetUserId: profile.userId,
        entityType: inviteId ? 'account_invite' : undefined,
        entityId: inviteId ?? undefined,
        metadata: { organisationId: ctx.organisationId, managerProfileId: profile.id, inviteId },
      });
    });
  }

  /**
   * The inner steps, inside a transaction the CALLER owns — same `xxxWithin` split as
   * `createWithin`/`create`, needed so `OrganisationOnboardingService.replaceInitialManager`
   * (P2.9 gap review, item 2) can revoke a superseded Initial Manager's invitation from within
   * its own larger transaction, rather than opening a second, separate one. No permission check: the caller has
   * authorised already (`replaceInitialManager`: `assertActorCanManageOwnInitialManager`).
   */
  async cancelInviteWithin(manager: EntityManager, ctx: AuthContext, id: string): Promise<void> {
    const profile = await this.findPendingProfileOrFail(manager, ctx, id);
    await this.cancelPendingProfileWithin(manager, ctx, profile);
  }

  private async cancelPendingProfileWithin(manager: EntityManager, ctx: AuthContext, profile: ManagerProfile): Promise<void> {
    await this.accountInvite.revokeActive(manager, profile.userId);
    // No "AND password_hash IS NOT NULL" guard — rab_app has zero SELECT
    // privilege on this column (RevokeUserPasswordHashSelectFromApp), so a
    // WHERE clause that reads it would itself be denied. Unconditional
    // NULL is idempotent regardless of the column's current value.
    await manager.query('UPDATE core."user" SET password_hash = NULL WHERE id = $1', [profile.userId]);
    await this.auditService.record(manager, ctx, AuditAction.INVITE_CANCELLED, { targetUserId: profile.userId });
  }

  /**
   * Assigns a Venue Manager to a Venue — the data this session's audit found
   * `ManagerVenue` was defined for but never wired up. Only a `type: venue`
   * profile can be assigned (assigning a venue to an Internal Manager or
   * CEO profile is meaningless — they already see every org venue).
   */
  async assignVenue(ctx: AuthContext, managerId: string, venueId: string): Promise<void> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, PermissionFlag.MANAGER_MANAGE);
      const profile = await manager.findOne(ManagerProfile, { where: { id: managerId } });
      if (!profile) throw new NotFoundException('Manager not found.');
      if (profile.type !== ManagerType.VENUE) {
        throw new BadRequestException('Only a Venue Manager profile can be assigned a venue.');
      }
      const venue = await manager.findOne(Venue, { where: { id: venueId } });
      if (!venue) throw new NotFoundException('Venue not found.');

      // The link must sit in the SAME workspace as the profile (manager_venue FK on (profile, organisation, workspace)). A profile is
      // born with a NULL workspace and resolves it on its first venue assignment, so that resolution must happen BEFORE the link insert.
      // A profile already bound to another workspace is refused here with a clean 409, not left to the database.
      if (!venue.workspaceId) throw new ConflictException('This venue is not in a workspace and cannot be assigned.');
      if (profile.workspaceId && profile.workspaceId !== venue.workspaceId) {
        throw new ConflictException('This Venue Manager belongs to another workspace; the venue cannot be assigned.');
      }
      if (!profile.workspaceId) {
        // The membership is the Venue's workspace, which must be the caller's own: the Venue lookup above runs under the caller's workspace.
        if (venue.workspaceId !== ctx.workspaceId) throw new ConflictException('This venue is outside your workspace.');
        await manager.update(ManagerProfile, managerId, { workspaceId: venue.workspaceId });
        await this.workspaceMembership.assignToWorkspace(manager, ctx, profile.userId);
      }

      // workspace_id stamped from the Venue, which now equals the profile's workspace by construction.
      const t = businessTables(manager);
      await manager.query(
        `INSERT INTO ${t.manager_venue} (organisation_id, manager_profile_id, venue_id, workspace_id)
         VALUES ($1, $2, $3, $4) ON CONFLICT (manager_profile_id, venue_id) DO NOTHING`,
        [ctx.organisationId, managerId, venueId, venue.workspaceId],
      );

      // Resolves the "isn't resolved at creation time yet" gap flagged on
      // `ManagerProfile.workspaceId`'s own doc comment: a `type: venue`
      // profile is born with a NULL workspace_id, which leaves that user's
      // workspace membership (and therefore `ctx.workspaceId` for every one of
      // this Venue Manager's future requests) NULL until something sets it — and `core.current_workspace()` being
      // NULL makes the `user_select` RLS policy's `sp.workspace_id =
      // core.current_workspace()` / `mp.workspace_id = core.current_workspace()`
      // branches never match, silently hiding EVERY other user (all staff
      // included) from this Venue Manager at the RLS layer, regardless of
      // what any service-level query asks for. First venue assignment is
      // this profile's first real link to an operating workspace, so it's
      // the natural point to resolve it — never overwritten on a later
      // assignment (a Venue Manager already resolved to one workspace stays
      // there; assigning them a second venue from a different workspace is
      // the known, still-unsolved multi-workspace case the migration plan
      // itself flags, not something to silently paper over here).
      await this.auditService.record(manager, ctx, AuditAction.MANAGER_VENUE_ASSIGNED, {
        entityType: 'manager',
        entityId: managerId,
        metadata: { venueId },
      });
    });
  }

  async unassignVenue(ctx: AuthContext, managerId: string, venueId: string): Promise<void> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, PermissionFlag.MANAGER_MANAGE);
      const t = businessTables(manager);
      await manager.query(`DELETE FROM ${t.manager_venue} WHERE manager_profile_id = $1 AND venue_id = $2`, [managerId, venueId]);
      await this.auditService.record(manager, ctx, AuditAction.MANAGER_VENUE_UNASSIGNED, {
        entityType: 'manager',
        entityId: managerId,
        metadata: { venueId },
      });
    });
  }

  /**
   * `GET /rest/v1/managers/:id/venues`. Part C1 (HWS-AUDIT.md §0.1, BROKEN 4.5): `venue` and `manager_venue` are workspace
   * tables, so they are read in the TARGET manager's own workspace (`runInWorkspaceContext`: its schema with HWS on, the
   * `core` copy with HWS off), never in whatever schema the caller's session happens to route to — a workspace-less CEO used
   * to read the stale `core` copy, and a caller in another workspace read its own schema and got `[]`.
   *   - Layer 2: MANAGER_MANAGE re-checked here (403), not only by the route guard.
   *   - The profile is looked up in the caller's organisation; not found → 404 (another organisation included).
   *   - Owner decision 0d (2026-11-14): an ORGANISATION-WIDE holder of `manager.manage` (an organisation-level role or a
   *     per-user grant, not revoked — the same scope delete / assign use) reads a manager of ANY active workspace of the
   *     organisation, bound to a workspace of their own or not: the target's workspace is confirmed by
   *     `core.admin_workspace_in_org` (404 otherwise) and read in that workspace's context, the re-binding
   *     VenueManagerService's org-admin flow uses. A caller whose `manager.manage` came ONLY from a custom role of their
   *     own workspace would keep the strict rule (another workspace → 404); the database refuses manager.manage on a
   *     workspace-member role today, so that branch is defence in depth. A caller without manager.manage → 403 above.
   *   - A profile with no workspace has no venue link (manager_venue requires one): `[]` for a workspace-less
   *     organisation administrator; 404 for a workspace-bound caller (owner decision 0d: it is not a manager of the
   *     caller's workspace).
   */
  async listVenues(ctx: AuthContext, managerId: string): Promise<Venue[]> {
    if (!ctx.organisationId) throw new NotFoundException('Manager not found.');
    const targetWorkspaceId = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.MANAGER_MANAGE))) {
        throw new ForbiddenException('Managing Manager accounts is not permitted.');
      }
      const profile = await manager.findOne(ManagerProfile, { where: { id: managerId, organisationId: ctx.organisationId! } });
      if (!profile) throw new NotFoundException('Manager not found.');
      if (!profile.workspaceId) {
        if (ctx.workspaceId) throw new NotFoundException('Manager not found.');
        return null;
      }
      if (profile.workspaceId === ctx.workspaceId) return profile.workspaceId;
      if (ctx.workspaceId && !(await this.holdsOrganisationWideManagerManage(manager, ctx))) {
        throw new NotFoundException('Manager not found.');
      }
      const [{ ok }] = await manager.query<Array<{ ok: boolean }>>('SELECT core.admin_workspace_in_org($1, $2) AS ok', [
        profile.workspaceId,
        ctx.organisationId,
      ]);
      if (!ok) throw new NotFoundException('Manager not found.');
      return profile.workspaceId;
    });
    if (!targetWorkspaceId) return [];
    return this.tenantContext.runInWorkspaceContext({ ...ctx, workspaceId: targetWorkspaceId }, (manager) =>
      manager
        .createQueryBuilder(Venue, 'v')
        .innerJoin(ManagerVenue, 'mv', 'mv.venue_id = v.id')
        .where('mv.manager_profile_id = :managerId', { managerId })
        .getMany(),
    );
  }

  /**
   * True when the caller's `manager.manage` is ORGANISATION-WIDE: a per-user `grant` override of the bound organisation, or
   * (with no `revoke` override) a role with no workspace — a system / organisation role, never a custom workspace-member
   * role (`core.role.workspace_id`, WorkspaceMemberRoles1786714500000). The same override precedence as
   * PermissionsService.userHasPermissionTx, pinned to the caller's organisation.
   */
  private async holdsOrganisationWideManagerManage(manager: EntityManager, ctx: AuthContext): Promise<boolean> {
    const [row] = await manager.query<Array<{ org_wide: boolean }>>(
      `WITH o AS (
         SELECT upo.effect FROM core.user_permission_override upo JOIN core.permission p ON p.id = upo.permission_id
          WHERE upo.user_id = $1 AND upo.organisation_id = $2 AND p.key = $3
       )
       SELECT CASE
                WHEN EXISTS (SELECT 1 FROM o WHERE effect = 'grant') THEN true
                WHEN EXISTS (SELECT 1 FROM o WHERE effect = 'revoke') THEN false
                ELSE EXISTS (
                  SELECT 1 FROM core.user_role ur
                    JOIN core.role r ON r.id = ur.role_id
                    JOIN core.role_permission rp ON rp.role_id = ur.role_id
                    JOIN core.permission p ON p.id = rp.permission_id
                   WHERE ur.user_id = $1 AND ur.organisation_id = $2 AND r.workspace_id IS NULL AND p.key = $3)
              END AS org_wide`,
      [ctx.userId, ctx.organisationId, PermissionFlag.MANAGER_MANAGE],
    );
    return row?.org_wide === true;
  }

  /** General "change email" — active or pending, one mutation either way. See `StaffService.changeEmail`'s identical doc comment. */
  /** Unified "change email" — see `StaffService.changeEmail`'s own doc comment for why this never touches the invitation token/send, even for a pending account, and the security trade-off that follows from it. */
  async changeEmail(
    ctx: AuthContext,
    id: string,
    dto: ChangeEmailDto,
    requiredPermission: ManagerRouteFlag = PermissionFlag.MANAGER_MANAGE,
  ): Promise<{ email: string } | EmailChangeRequestResult> {
    await this.stepUpReauth.assertRecentStepUp(ctx, 'user.email.change');
    const outcome = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // SF-2 layer 2: also for the direct (INVITED) correction; the verified path re-checks it in EmailChangeService.
      await this.assertRouteFlagTx(manager, ctx, requiredPermission);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      const profile = await manager.findOne(ManagerProfile, { where: { id, organisationId: ctx.organisationId! }, relations: { user: true } });
      if (!profile?.user) throw new NotFoundException('Manager not found.');
      await lockLiveUser(manager, profile.userId, 'Manager not found.');
      await assertPlatformAdminTargetAllowed(manager, ctx.userId, profile.userId, 'Manager not found.'); // #264 F2
      await this.assertCeoMutationAllowed(manager, ctx, profile);

      const newEmail = normalizeEmail(dto.email);
      if (newEmail === profile.user!.email) {
        throw new BadRequestException('This is already this account\'s email.');
      }
      // CF-04: only a never-activated (INVITED) account keeps the direct correction path — it holds no credential and no
      // data. Any account that can sign in goes through the verified change (EmailChangeService), and a suspended or
      // deactivated one is refused there, so a takeover cannot be staged ahead of a reactivation.
      if (profile.user!.status !== UserStatus.INVITED) return { verify: true as const, userId: profile.userId };

      const existingEmail = await manager.findOne(User, { where: { organisationId: ctx.organisationId!, email: newEmail } });
      if (existingEmail) throw new ConflictException('A user with this email already exists.');

      await manager.update(User, profile.userId, { email: newEmail });
      await this.auditService.record(manager, ctx, AuditAction.PROFILE_UPDATED, {
        targetUserId: profile.userId,
        metadata: { field: 'email', from: profile.user!.email, to: newEmail },
      });
      return { verify: false as const, email: newEmail, userId: profile.userId };
    });
    if (outcome.verify) {
      // The verified path changes nothing yet; EmailChangeService.confirm() clears the entry when it does.
      return this.emailChange.request(ctx, {
        targetUserId: outcome.userId,
        newEmail: dto.email,
        currentPassword: dto.currentPassword,
        targetScope: requiredPermission === PermissionFlag.VENUE_MANAGER_CREATE ? 'venue_manager' : 'manager',
      });
    }
    await this.invalidateUserDisplay(outcome.userId);
    return { email: outcome.email };
  }

  /** Backs the detail panel's Timeline tab. */
  async getTimeline(ctx: AuthContext, id: string, requiredPermission: ManagerRouteFlag = PermissionFlag.MANAGER_MANAGE): Promise<AuditLogListItem[]> {
    const profile = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, requiredPermission);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      const p = await manager.findOne(ManagerProfile, { where: { id, organisationId: ctx.organisationId! } });
      if (!p) throw new NotFoundException('Manager not found.');
      return p;
    });
    return this.auditService.listForUser(ctx, profile.userId);
  }

  /** Backs the detail panel's Note tab. */
  async listNotes(ctx: AuthContext, id: string, requiredPermission: ManagerRouteFlag = PermissionFlag.MANAGER_MANAGE): Promise<UserNoteItem[]> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, requiredPermission);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      const profile = await manager.findOne(ManagerProfile, { where: { id, organisationId: ctx.organisationId! } });
      if (!profile) throw new NotFoundException('Manager not found.');
      return this.userNote.list(manager, ctx, profile.userId);
    });
  }

  /**
   * Layers (LAYER2_HARDENING_2026-10-25 follow-up): two routes reach this method with DIFFERENT guards, so the flag
   * re-checked here is the one of the caller's route — never one flag for both:
   *   - `POST /rest/v1/managers/:id/notes` → PermissionGuard(MANAGER_MANAGE) → this method's default, MANAGER_MANAGE;
   *   - `POST /rest/v1/venue-managers/:id/notes` → PermissionGuard(VENUE_MANAGER_CREATE) → `VenueManagerService.addNote`
   *     (own-workspace Venue Manager gate, 404 otherwise) → this method with VENUE_MANAGER_CREATE.
   * The flag is checked first, in the same tenant transaction (403 for any id, before any lookup — jobs / other services
   * never pass the guard), then the 2,000-character cap (400; a direct caller never passes the ValidationPipe), then, with
   * VENUE_MANAGER_CREATE, the own-workspace Venue Manager pin (`assertVenueRouteTargetTx`, 404), then the
   * organisation-scoped lookup (404), then the write. The note and its `manager.note_added` audit row commit or roll back
   * together; the audit metadata carries the note id and length, never the text.
   */
  async addNote(
    ctx: AuthContext,
    id: string,
    dto: AddNoteDto,
    requiredPermission: typeof PermissionFlag.MANAGER_MANAGE | typeof PermissionFlag.VENUE_MANAGER_CREATE = PermissionFlag.MANAGER_MANAGE,
  ): Promise<UserNoteItem> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Fail closed if a caller passes anything but one of the two route flags (e.g. through an `as never` cast).
      if (requiredPermission !== PermissionFlag.MANAGER_MANAGE && requiredPermission !== PermissionFlag.VENUE_MANAGER_CREATE) {
        throw new ForbiddenException('Adding notes is not permitted.');
      }
      if (!(await this.permissions.userHasPermissionTx(manager, ctx, requiredPermission))) {
        throw new ForbiddenException('Adding notes is not permitted.');
      }
      const body = dto?.body;
      if (typeof body !== 'string' || body.length === 0) throw new BadRequestException('A note cannot be empty.');
      if (body.length > NOTE_BODY_MAX_LENGTH) throw new BadRequestException(`A note can be at most ${NOTE_BODY_MAX_LENGTH} characters.`);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      const profile = await manager.findOne(ManagerProfile, { where: { id, organisationId: ctx.organisationId! } });
      if (!profile) throw new NotFoundException('Manager not found.');
      const note = await this.userNote.add(manager, ctx, profile.userId, body);
      await this.auditService.record(manager, ctx, AuditAction.MANAGER_NOTE_ADDED, {
        targetUserId: profile.userId,
        entityType: 'manager_profile',
        entityId: profile.id,
        metadata: { noteId: note.id, length: body.length },
      });
      return note;
    });
  }

  /** Backs the detail panel's Email tab — see StaffService.listEmails's identical doc comment. */
  async listEmails(
    ctx: AuthContext,
    id: string,
    requiredPermission: ManagerRouteFlag = PermissionFlag.MANAGER_MANAGE,
  ): Promise<Array<{ id: string; subject: string; status: string; createdAt: Date; sentAt: Date | null }>> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, requiredPermission);
      await this.assertVenueRouteTargetTx(manager, ctx, id, requiredPermission);
      const profile = await manager.findOne(ManagerProfile, { where: { id, organisationId: ctx.organisationId! } });
      if (!profile) throw new NotFoundException('Manager not found.');
      const rows = await manager.find(EmailOutbox, {
        where: { targetUserId: profile.userId },
        order: { createdAt: 'DESC' },
      });
      return rows.map((r) => ({
        id: r.id,
        subject: r.renderedSubject,
        status: r.status,
        createdAt: r.createdAt,
        sentAt: r.sentAt ?? null,
      }));
    });
  }

  /**
   * Delete user (owner decision 0g, the Twenty way: UserDeletionService). Additional to Suspend/Reactivate, never a
   * replacement (B1). Same authorization shape every other Manager mutation here already uses (org-wide for a
   * MANAGER_MANAGE holder, `assertCeoMutationAllowed` for a CEO target) — deliberately NOT a stricter creator-private rule
   * invented just for delete. `UserDeletionService.deleteUser` re-runs the account-level gates (self, platform admin, the
   * workspace owner = last admin) and decides soft vs hard: an account with any history is SOFT deleted (row kept,
   * `deleted_at` set, every session and membership revoked); only a never-activated invite with no history is removed.
   *
   * P2.8 — step-up reauth checked FIRST, before even loading the target: a hijacked-but-live session alone can never
   * delete a user.
   */
  async deleteUser(ctx: AuthContext, id: string, currentPassword: string): Promise<void> {
    await this.stepUpReauth.assertCurrentPassword(ctx, currentPassword);
    const deletedUserId = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Layer 2 (security review M1): the /managers route's class guard MANAGER_MANAGE, re-checked in the service.
      await this.assertCanManageManagersTx(manager, ctx);
      return this.deleteUserWithin(manager, ctx, id);
    });
    await this.invalidateUserDisplay(deletedUserId);
  }

  /**
   * The Venue Manager route's delete: VenueManagerService has already run its own layer-2 check (VENUE_MANAGER_CREATE +
   * the target is a Venue Manager of the caller's own workspace) — a workspace owner may lack MANAGER_MANAGE, so this
   * variant does not require it. Step-up reauth first, like `deleteUser`.
   */
  async deleteVenueManagerUser(ctx: AuthContext, id: string, currentPassword: string): Promise<void> {
    await this.stepUpReauth.assertCurrentPassword(ctx, currentPassword);
    // The own-workspace Venue Manager scope AND the route's venue_manager.create (SF-2 layer 2: no implicit call-order
    // rule on the caller's earlier, separate check) are re-checked inside this transaction.
    const deletedUserId = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertRouteFlagTx(manager, ctx, PermissionFlag.VENUE_MANAGER_CREATE);
      return this.deleteUserWithin(manager, ctx, id, { workspaceId: ctx.workspaceId ?? null, type: ManagerType.VENUE });
    });
    await this.invalidateUserDisplay(deletedUserId);
  }

  /** Shared body; never reachable without one of the two permission checks above. */
  private async deleteUserWithin(
    manager: EntityManager,
    ctx: AuthContext,
    id: string,
    venueScope?: { workspaceId: string | null; type: typeof ManagerType.VENUE },
  ): Promise<string> {
    const profile = await manager.findOne(ManagerProfile, { where: { id } });
    if (!profile) throw new NotFoundException('Manager not found.');
    if (venueScope && (!venueScope.workspaceId || profile.workspaceId !== venueScope.workspaceId || profile.type !== venueScope.type)) {
      throw new NotFoundException('Venue Manager not found.');
    }
    await this.assertCeoMutationAllowed(manager, ctx, profile);
    // A profile whose account is already soft-deleted is gone for every caller (404), like Twenty's removed member.
    const live = await manager.findOne(User, { where: { id: profile.userId } });
    if (!live) throw new NotFoundException('Manager not found.');
    await this.userDeletion.deleteUser(manager, ctx, profile.userId);
    return profile.userId;
  }

  /**
   * GDPR erasure of an already deleted Manager / Venue Manager account (owner 0g; who may run it is FLAGGED for the owner
   * in USER-DELETION.md: today the same people who may delete it — org-wide MANAGER_MANAGE, a CEO target only by the
   * platform administrator — with step-up reauth). `UserDeletionService.erasePersonalData` refuses (409 USER_NOT_DELETED)
   * an account that was not deleted first. Found by the manager PROFILE id, deleted account included (the profile row
   * stays after a soft delete).
   */
  async erasePersonalData(ctx: AuthContext, id: string, currentPassword: string): Promise<void> {
    await this.stepUpReauth.assertCurrentPassword(ctx, currentPassword);
    let erasedUserId: string | null = null;
    await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertCanManageManagersTx(manager, ctx);
      const profile = await manager.findOne(ManagerProfile, { where: { id, organisationId: ctx.organisationId! } });
      if (!profile) throw new NotFoundException('Manager not found.');
      await this.assertCeoMutationAllowed(manager, ctx, profile);
      await this.userDeletion.erasePersonalData(manager, ctx, profile.userId);
      erasedUserId = profile.userId;
    });
    await this.invalidateUserDisplay(erasedUserId);
  }
}
