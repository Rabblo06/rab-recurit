import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { PLATFORM_ADMIN_CAN_IMPERSONATE_READ_SQL } from '../../../database/typeorm/core/platform-admin-can-impersonate-sql';
import { AdminInspectSession, User } from '../identity/entities';
import { AuditAction, AuditService } from '../audit/audit.service';
import { StepUpReauthService } from '../auth/services/step-up-reauth.service';
import { AuthContext } from '../tenant/auth-context.interface';
import { TenantContextService } from '../tenant/tenant-context.service';
import { isUuid } from './admin-actor';

export interface ActiveInspectTarget {
  targetUserId: string;
}

/** CF-02 owner decision (2026-10-15): one inspect session is honoured for at most 30 minutes after it started. */
export const ADMIN_INSPECT_TTL_MINUTES = 30;

/** #573 review L-3: why a start was refused (recorded in `admin.inspect_refused`). */
type InspectRefusal = 'no_right' | 'no_two_factor';

/** AS-12: the uniform refusal for an admin who may not use Admin Inspect (no right, or two-factor off). */
const inspectNotAllowed = () =>
  new ForbiddenException({
    code: 'INSPECT_NOT_ALLOWED',
    message: 'Admin Inspect needs the Admin Inspect right and two-factor authentication on your own account.',
  });

/**
 * Server-side state machine for "Admin Inspect" — never a JWT claim (see
 * `AdminInspectSession`'s own docstring for why). `start`/`end` always run
 * against the CALLING admin's own real, already-verified `ctx` — the admin's
 * true identity is never derived from anything client-supplied. `start`
 * takes a `targetUserId` path param, but that's just "who to look at" — it
 * never grants access on its own; every subsequent read still runs through
 * the ordinary guard → service → RLS chain, scoped to the target's identity,
 * exactly as if the target had made the request themselves (read-only,
 * enforced separately by `PermissionGuard`).
 */
@Injectable()
export class AdminInspectService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly auditService: AuditService,
    private readonly stepUp: StepUpReauthService,
  ) {}

  async start(ctx: AuthContext, rawTargetUserId: string): Promise<{ sessionId: string }> {
    if (!isUuid(rawTargetUserId)) throw new NotFoundException('User not found');
    // #573 review M-1: one canonical (lower-case) id from here on, so an upper-case own id is still "your own account".
    const targetUserId = rawTargetUserId.toLowerCase();
    if (targetUserId === ctx.userId.toLowerCase()) {
      throw new BadRequestException('Cannot inspect your own account');
    }
    // AS-12 (owner H86, like Twenty impersonation-authorization.service.ts:57-80): only an admin with `can_impersonate`
    // AND their own two-factor on may start; checked first, so nothing is spent for one who may not (403). #573 review
    // L-3: every refusal is audited (`admin.inspect_refused`, its own transaction), so a probing admin leaves a trace.
    const refusal = await this.tenantContext.runInTenantContext(ctx, (manager) => this.inspectRefusalTx(manager, ctx.userId));
    if (refusal) {
      await this.recordInspectRefused(ctx, targetUserId, refusal);
      throw inspectNotAllowed();
    }
    // Lane D (M10-2): reading another person's account as them needs a recent step-up of THIS admin session.
    await this.stepUp.assertRecentStepUp(ctx, 'platform.admin_inspect.start');

    let lateRefusal: InspectRefusal | null = null;
    try {
      return await this.startTx(ctx, targetUserId, (r) => (lateRefusal = r));
    } catch (error) {
      // A switch-off that committed between the check above and the writing transaction: refused there (rolled back),
      // audited here in its own transaction.
      if (lateRefusal) await this.recordInspectRefused(ctx, targetUserId, lateRefusal);
      throw error;
    }
  }

  private startTx(ctx: AuthContext, targetUserId: string, onRefused: (refusal: InspectRefusal) => void): Promise<{ sessionId: string }> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Re-checked in the writing transaction (a concurrent switch-off wins).
      const refusal = await this.inspectRefusalTx(manager, ctx.userId);
      if (refusal) {
        onRefused(refusal);
        throw inspectNotAllowed();
      }
      const target = await manager.findOne(User, { where: { id: targetUserId, organisationId: ctx.organisationId! } });
      if (!target) throw new NotFoundException('User not found');

      // Never stack sessions — a second `start` implicitly ends any prior
      // live session for this admin first, so exactly one target is ever
      // "live" for a given admin at a time.
      await manager.query(
        `UPDATE core.admin_inspect_session SET ended_at = now()
          WHERE admin_user_id = $1 AND legacy_organisation_id = $2 AND ended_at IS NULL`,
        [ctx.userId, ctx.organisationId],
      );

      const inserted = await manager.insert(AdminInspectSession, {
        legacyOrganisationId: ctx.organisationId!,
        adminUserId: ctx.userId,
        targetUserId,
      });
      const sessionId = inserted.identifiers[0]!.id as string;

      await this.auditService.record(manager, ctx, AuditAction.ADMIN_INSPECT_STARTED, {
        targetUserId,
        metadata: { inspectedTargetUserId: targetUserId },
      });

      return { sessionId };
    });
  }

  async end(ctx: AuthContext): Promise<void> {
    await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // A plain SELECT-then-UPDATE, deliberately not `UPDATE ... RETURNING`
      // — TypeORM's raw `manager.query()` returns a `[rows, rowCount]` tuple
      // for UPDATE/DELETE (unlike a bare SELECT, which returns `rows`
      // directly), so `result[0]` there is the rows array, not a row.
      const rows = await manager.query<Array<{ id: string; target_user_id: string }>>(
        `SELECT id, target_user_id FROM core.admin_inspect_session
          WHERE admin_user_id = $1 AND legacy_organisation_id = $2 AND ended_at IS NULL`,
        [ctx.userId, ctx.organisationId],
      );
      if (rows.length === 0) return;
      const { id, target_user_id: targetUserId } = rows[0]!;

      await manager.query(`UPDATE core.admin_inspect_session SET ended_at = now() WHERE id = $1`, [id]);

      await this.auditService.record(manager, ctx, AuditAction.ADMIN_INSPECT_ENDED, {
        targetUserId,
        metadata: { inspectedTargetUserId: targetUserId },
      });
    });
  }

  /**
   * Called by `JwtAuthGuard` on every request carrying an `X-Inspect-Session-Id`
   * header. `adminCtx` is the admin's own token identity, already verified —
   * the header is only ever a lookup key into a session row that must also
   * belong to this exact admin. A forged, foreign (another admin's), or
   * already-ended session id all resolve to `null` here, indistinguishable
   * from "no header sent" to the caller — fail-closed to the admin's own
   * real identity, never an error.
   */
  async resolveActiveTarget(
    adminCtx: Pick<AuthContext, 'organisationId' | 'userId' | 'workspaceId'>,
    sessionId: string,
  ): Promise<ActiveInspectTarget | null> {
    if (!adminCtx.organisationId) return null;
    const rows = await this.tenantContext.runInTenantContext(
      { organisationId: adminCtx.organisationId, workspaceId: adminCtx.workspaceId, userId: adminCtx.userId, role: '' },
      async (manager) => {
        // AS-12: on EVERY request, not only at start: the right switched off, or two-factor turned off, stops an open
        // session at once (fail closed to the admin's own identity, like an ended session).
        if (!(await this.mayInspectTx(manager, adminCtx.userId))) return [];
        return manager.query<Array<{ target_user_id: string }>>(
          `SELECT target_user_id FROM core.admin_inspect_session
            WHERE id = $1 AND admin_user_id = $2 AND legacy_organisation_id = $3 AND ended_at IS NULL
              AND started_at > now() - make_interval(mins => $4)`,
          [sessionId, adminCtx.userId, adminCtx.organisationId, ADMIN_INSPECT_TTL_MINUTES],
        );
      },
    );
    if (rows.length === 0) return null;
    return { targetUserId: rows[0]!.target_user_id };
  }

  /**
   * AS-12 (owner H86): the admin's own ACTIVE platform_admin row has `can_impersonate = true` (§121 read; no active row →
   * false) AND the admin has two-factor on. Anything else is false (the caller refuses); an error fails the request.
   */
  private async mayInspectTx(manager: EntityManager, adminUserId: string): Promise<boolean> {
    return (await this.inspectRefusalTx(manager, adminUserId)) === null;
  }

  /** Why this admin may not inspect (`no_right`: no active row or `can_impersonate` false; `no_two_factor`), or null. */
  private async inspectRefusalTx(manager: EntityManager, adminUserId: string): Promise<InspectRefusal | null> {
    const [row] = await manager.query<Array<{ can_impersonate: boolean }>>(PLATFORM_ADMIN_CAN_IMPERSONATE_READ_SQL, [adminUserId]);
    if (row?.can_impersonate !== true) return 'no_right';
    return (await this.stepUp.hasTwoFactorTx(manager, adminUserId)) ? null : 'no_two_factor';
  }

  /** #573 review L-3: one `admin.inspect_refused` row per refused start (ids and the reason only), in its own transaction. */
  private async recordInspectRefused(ctx: AuthContext, targetUserId: string, reason: InspectRefusal): Promise<void> {
    if (!ctx.organisationId) return;
    const actor = { ...ctx, inspectedBy: undefined };
    await this.tenantContext.runInTenantContext(actor, (manager) =>
      this.auditService.record(manager, actor, AuditAction.ADMIN_INSPECT_REFUSED, { metadata: { reason, targetUserId } }),
    );
  }

  /** CF-02: a state-changing request attempted while carrying an inspect header. Audited as the admin; never blocks the refusal. */
  async recordRefusedMutation(adminCtx: AuthContext, method: string, path: string): Promise<void> {
    if (!adminCtx.organisationId) return;
    await this.tenantContext.runInTenantContext({ ...adminCtx, inspectedBy: undefined }, (manager) =>
      this.auditService.record(manager, { ...adminCtx, inspectedBy: undefined }, AuditAction.ADMIN_INSPECT_MUTATION_REFUSED, {
        metadata: { method, path: path.slice(0, 200) },
      }),
    );
  }

  /**
   * CF-02: ends every open inspect session of `adminUserId`, inside the caller's transaction (platform-admin revocation,
   * Admin Inspect switched off). #573 review L-2: the rows belong to the organisation of the admin who started them, and
   * `admin_inspect_session` is organisation-scoped by RLS, so the update runs under THAT admin's organisation (resolved
   * through the existing SECURITY DEFINER `resolve_membership_for_user`, which restores the caller's binding itself), then
   * the caller's organisation binding is restored (the same statements as privileged-grant-session-reset.ts). Otherwise an
   * actor in another organisation ended nothing, and turning the right back on within the TTL revived the old session.
   * The per-request current-authority check in JwtAuthGuard still covers any row this cannot see.
   */
  async endAllForAdminTx(manager: EntityManager, adminUserId: string): Promise<number> {
    const [membership] = await manager.query<Array<{ organisation_id: string }>>(
      `SELECT organisation_id FROM core.resolve_membership_for_user($1)`,
      [adminUserId],
    );
    if (!membership) return 0;
    const [{ previous }] = await manager.query<Array<{ previous: string | null }>>(`SELECT current_setting('rab.organisation_id', true) AS previous`);
    await manager.query(`SELECT set_config('rab.organisation_id', $1, true)`, [membership.organisation_id]);
    const restore = () => manager.query(`SELECT set_config('rab.organisation_id', $1, true)`, [previous ?? '']);
    let count: number;
    try {
      const [, rowCount] = await manager.query<[unknown[], number]>(
        `UPDATE core.admin_inspect_session SET ended_at = now() WHERE admin_user_id = $1 AND ended_at IS NULL`,
        [adminUserId],
      );
      count = rowCount ?? 0;
    } catch (error) {
      // #573 delta review L-4: after a failed statement the transaction is aborted (25P02), so the restore fails too.
      // Try it, never let its error replace the real one; the caller's transaction rolls back either way.
      await restore().catch(() => undefined);
      throw error;
    }
    await restore();
    return count;
  }
}
