import { isCustomRoleKey, PermissionFlag } from '@rab/shared';
import { Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { Permission, Role } from '../../../engine/core-modules/identity/entities';
import { PermissionsService } from '../../../engine/core-modules/permissions/permissions.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { AiAccessService, AiActor } from '../../ai/services/ai-access.service';
import { AiSkillService } from '../../ai/services/ai-skill.service';
import { AiToolRegistry } from '../../ai/tools/ai-tool-registry.service';
import {
  AppsCustomRoleItem,
  AppsCustomView,
  AppsInventoryItem,
  AppsOverviewView,
  AppsStandardResource,
  AppsStandardResourceKey,
  AppsStandardView,
} from '../contract/logic-function.contract';
import { APPS_ROUTES } from '../constants/logic-function.constants';
import { LogicFunctionAccessService } from './logic-function-access.service';
import { LogicFunctionService } from './logic-function.service';

/** Standard resources Crewflow does not have as records at all (no table, no registry): shown, never counted. */
const NOT_IN_CREWFLOW: ReadonlyArray<{ key: AppsStandardResourceKey; section: AppsStandardResource['section'] }> = [
  { key: 'views', section: 'interface' },
  { key: 'viewFields', section: 'interface' },
  { key: 'pageLayouts', section: 'interface' },
  { key: 'pageLayoutTabs', section: 'interface' },
];

const unavailable = (key: AppsStandardResourceKey, section: AppsStandardResource['section'], reason: 'not_in_crewflow' | 'not_permitted'): AppsStandardResource => ({
  key,
  section,
  available: reason !== 'not_in_crewflow',
  count: 0,
  items: [],
  unavailableReason: reason,
});

const resource = (key: AppsStandardResourceKey, section: AppsStandardResource['section'], items: AppsInventoryItem[]): AppsStandardResource => ({
  key,
  section,
  available: true,
  count: items.length,
  items,
});

interface NavigationItemRow {
  id?: unknown;
  kind?: unknown;
  label?: unknown;
}

/**
 * Settings → Apps inventory (Installed → Standard / Custom). Every count is computed from the caller's REAL records under
 * the caller's CURRENT visibility rules — the same gates the owning pages use — never a fixture and never an invented
 * number:
 *   - navigation items: the caller's own personal layout (core.navigation_layout, RLS org + workspace + user);
 *   - AI skills and AI tools: only when the caller passes the AI gates (AiAccessService.assertAvailable, as Workspace AI
 *     does), then the active skills (AiSkillService.listForChat) and the read tools whose flag the caller holds RIGHT NOW
 *     (AiToolRegistry.permittedCatalogue, flags read from PostgreSQL);
 *   - permission flags: the catalogue, only with `role.view` (re-read in the transaction, as RoleService does);
 *   - custom: the caller's OWN live logic functions (LogicFunctionService, private per owner — another user's functions
 *     never reach a count, a label or a search), and the workspace's custom member roles with `role.view` (RLS on
 *     core.role); default (system) roles are counted separately and agent roles not at all.
 * A refused gate shows that resource as unavailable with count 0 — never a 403 that would reveal more than the page does.
 * Views, view fields, page layouts and page layout tabs do not exist in Crewflow: `available: false`, count 0.
 * Read-only: no write, no audit row. Built-in tools and skills are never editable from here (no write route exists).
 */
@Injectable()
export class AppsInventoryService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly permissions: PermissionsService,
    private readonly aiAccess: AiAccessService,
    private readonly aiSkills: AiSkillService,
    private readonly aiTools: AiToolRegistry,
    private readonly logicFunctions: LogicFunctionService,
    private readonly logicFunctionAccess: LogicFunctionAccessService,
  ) {}

  async overview(ctx: AuthContext): Promise<AppsOverviewView> {
    // Sequential on purpose: each part opens its own short READ ONLY transaction; one request never holds several pool
    // connections at once.
    const standard = await this.standard(ctx);
    const custom = await this.custom(ctx);
    return {
      standard: { count: standard.resources.reduce((sum, r) => sum + r.count, 0) },
      custom: { count: custom.logicFunctions.count + custom.roles.count },
    };
  }

  async standard(ctx: AuthContext): Promise<AppsStandardView> {
    this.assertWorkspaceCaller(ctx);
    const navigation = await this.navigationItems(ctx);
    const ai = await this.aiResources(ctx);
    const flags = await this.permissionFlags(ctx);
    return {
      resources: [...NOT_IN_CREWFLOW.map((r) => unavailable(r.key, r.section, 'not_in_crewflow')), navigation, ...ai, flags],
    };
  }

  async custom(ctx: AuthContext): Promise<AppsCustomView> {
    this.assertWorkspaceCaller(ctx);
    const functions = await this.ownLogicFunctions(ctx);
    const roles = await this.roles(ctx);
    return { logicFunctions: functions, ...roles };
  }

  // ── standard ─────────────────────────────────────────────────────────────────────────────────────────────────────

  private async navigationItems(ctx: AuthContext): Promise<AppsStandardResource> {
    const rows = await this.tenantContext.runInTenantContext(
      ctx,
      (m) =>
        m.query<Array<{ items: unknown }>>(
          `SELECT items FROM core.navigation_layout WHERE organisation_id = $1 AND workspace_id = $2 AND user_id = $3`,
          [ctx.organisationId, ctx.workspaceId, ctx.userId],
        ),
      { readOnly: true },
    );
    const raw = rows[0]?.items;
    const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? (JSON.parse(raw) as unknown[]) : []) as NavigationItemRow[];
    const items: AppsInventoryItem[] = list
      .filter((i) => typeof i?.id === 'string' && typeof i?.label === 'string')
      .map((i) => ({ key: i.id as string, label: i.label as string, description: typeof i.kind === 'string' ? i.kind : null, href: null }));
    return resource('navigationItems', 'interface', items);
  }

  private async aiResources(ctx: AuthContext): Promise<AppsStandardResource[]> {
    const refused = [unavailable('aiSkills', 'automationAndAi', 'not_permitted'), unavailable('aiTools', 'automationAndAi', 'not_permitted')];
    if (ctx.inspectedBy || !ctx.organisationId || !ctx.workspaceId || !ctx.sessionId) return refused;
    try {
      await this.aiAccess.assertAvailable(ctx);
      const actor = { organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, userId: ctx.userId, sessionId: ctx.sessionId } as AiActor;
      const skills = await this.aiSkills.listForChat(ctx);
      const tools = await this.aiTools.permittedCatalogue(actor);
      return [
        resource(
          'aiSkills',
          'automationAndAi',
          skills.map((s) => ({ key: s.name, label: s.label, description: s.description ?? null, href: APPS_ROUTES.aiSkills })),
        ),
        resource(
          'aiTools',
          'automationAndAi',
          tools.map((t) => ({ key: t.name, label: t.label, description: t.summary, href: APPS_ROUTES.aiTools })),
        ),
      ];
    } catch {
      // Any AI refusal (404 / 503 / 403) or error: the caller cannot use Workspace AI, so nothing is listed (fail closed).
      return refused;
    }
  }

  /**
   * H80 item 5: each flag carries `allowed`, the caller's own effective set (PermissionsService.effectivePermissionsTx, the
   * one definition the request snapshot uses), read in the same read-only transaction. `manager.manage` is reported as
   * its effective scope, as displayHints does (Decision 101 F5). Display only: no route trusts it.
   */
  private async permissionFlags(ctx: AuthContext): Promise<AppsStandardResource> {
    const read = await this.tenantContext.runInTenantContext(
      ctx,
      async (m) => {
        if (!(await this.permissions.userHasPermissionTx(m, ctx, PermissionFlag.ROLE_VIEW))) return null;
        const rows = await m.find(Permission, { order: { key: 'ASC' } });
        const held = await this.permissions.effectivePermissionsTx(m, ctx);
        if (held.has(PermissionFlag.MANAGER_MANAGE) && !(await this.permissions.orgAdminScopeAllowedTx(m, ctx))) held.delete(PermissionFlag.MANAGER_MANAGE);
        return { rows, held };
      },
      { readOnly: true },
    );
    if (read === null) return unavailable('permissionFlags', 'access', 'not_permitted');
    return resource(
      'permissionFlags',
      'access',
      read.rows.map((p) => ({ key: p.key, label: p.key, description: p.description ?? null, href: APPS_ROUTES.roles, allowed: read.held.has(p.key) })),
    );
  }

  // ── custom ───────────────────────────────────────────────────────────────────────────────────────────────────────

  private async ownLogicFunctions(ctx: AuthContext): Promise<AppsCustomView['logicFunctions']> {
    if (!(await this.logicFunctionAccess.isAvailable(ctx))) return { available: false, count: 0, items: [] };
    try {
      const list = await this.logicFunctions.list(ctx);
      return { available: true, count: list.total, items: list.items };
    } catch {
      return { available: false, count: 0, items: [] };
    }
  }

  private async roles(ctx: AuthContext): Promise<Pick<AppsCustomView, 'roles' | 'defaultRoles'>> {
    return this.tenantContext.runInTenantContext(
      ctx,
      async (m) => {
        if (!(await this.permissions.userHasPermissionTx(m, ctx, PermissionFlag.ROLE_VIEW))) {
          return { roles: { available: false, count: 0, items: [] }, defaultRoles: { available: false, count: 0 } };
        }
        // H78 / BUG-032 (SQL-REVIEW §111): layer 3 names the organisation (assertWorkspaceCaller already refused a null one).
        const roles = await m.find(Role, { where: { organisationId: ctx.organisationId! }, order: { name: 'ASC' } });
        const counts = await this.memberCountsTx(m, ctx);
        const custom: AppsCustomRoleItem[] = roles
          .filter((r) => !r.isSystem && !r.assignableToAgents && r.workspaceId === ctx.workspaceId && isCustomRoleKey(r.key))
          .map((r) => ({ key: r.id, label: r.name, description: r.description ?? null, href: APPS_ROUTES.role(r.id), assignedUserCount: counts.get(r.id) ?? 0 }));
        const defaults = roles.filter((r) => r.isSystem).length;
        return { roles: { available: true, count: custom.length, items: custom }, defaultRoles: { available: true, count: defaults } };
      },
      { readOnly: true },
    );
  }

  /** The same holder count RoleService shows: active members of the caller's workspace only (membership RLS). */
  private async memberCountsTx(m: EntityManager, ctx: AuthContext): Promise<Map<string, number>> {
    const rows = await m.query<Array<{ role_id: string; count: string }>>(
      `SELECT ur.role_id, count(DISTINCT ur.user_id)::text AS count
         FROM core.user_role ur
         JOIN core.workspace_membership m ON m.user_id = ur.user_id AND m.workspace_id = $1 AND m.status = 'active' AND m.organisation_id = $2
        WHERE ur.organisation_id = $2
        GROUP BY ur.role_id`,
      [ctx.workspaceId, ctx.organisationId],
    );
    return new Map(rows.map((r) => [r.role_id, Number(r.count)]));
  }

  /** Apps is a workspace settings page: no organisation or workspace in the session means nothing to inventory. */
  private assertWorkspaceCaller(ctx: AuthContext): void {
    if (!ctx?.organisationId || !ctx.workspaceId || !ctx.userId || ctx.inspectedBy) throw new NotFoundException('Not found.');
  }
}
