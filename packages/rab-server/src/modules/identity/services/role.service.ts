import { CUSTOM_ROLE_KEY_PREFIX, isCustomRoleKey, MEMBER_ROLE_ALLOWED_PERMISSIONS, PermissionFlag, PermissionFlagType } from '@rab/shared';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EntityManager, FindOptionsWhere, IsNull, QueryFailedError } from 'typeorm';

import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { SecurityVersionService } from '../../../engine/core-modules/auth/services/security-version.service';
import { PermissionCatalogueCacheService } from '../../../engine/core-modules/entity-cache/permission-catalogue-cache.service';
import { PermissionsService } from '../../../engine/core-modules/permissions/permissions.service';
import { refuseInspection } from '../../../engine/core-modules/platform-admin/admin-actor';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { businessTables } from '../../../engine/core-modules/tenant/business-tables';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { ROLE_ICONS, RoleDefinitionDto } from '../dto/role-definition.dto';
import { Permission, Role, RolePermission } from '../entities';
import { MEMBER_OBJECT_KEYS, MEMBER_OBJECTS, MemberObjectKey, publicObjectMetadata } from '../member-access/member-object-registry';
import { RecordFilterError, validateRecordFilter } from '../member-access/record-filter';
import { MemberRolePolicyService } from './member-role-policy.service';
import { slugify } from '../../../engine/utils/slug.util';
import { clearAuthContextCacheAfterWrite } from '../../../engine/core-modules/auth/services/auth-context-cache-invalidation';

export interface RoleSummary {
  id: string;
  key: string;
  name: string;
  description: string | null;
  icon: string | null;
  isSystem: boolean;
  /** A custom role of THIS workspace that can be edited here and assigned through Invite. */
  isMemberRole: boolean;
  assignableToMembers: boolean;
  /** AI Phase 6a: an agent role (managed in Settings → AI → Agents; never editable, assignable or deletable here). */
  assignableToAgents: boolean;
  /** Holders with an active membership in the caller's workspace — never an organisation-wide figure. */
  assignedUserCount: number;
}

export interface RoleMember {
  userId: string;
  firstName: string;
  lastName: string;
  email: string;
}

export interface RoleDetail extends RoleSummary {
  permissionKeys: string[];
  members: RoleMember[];
}

export interface RoleObjectRule {
  object: MemberObjectKey;
  read: 'inherit' | 'grant' | 'deny';
  fields: Record<string, 'visible' | 'hidden'>;
  recordFilter: unknown | null;
}

export interface RoleDefinition {
  id: string;
  key: string;
  name: string;
  description: string | null;
  icon: string | null;
  isSystem: boolean;
  isMemberRole: boolean;
  assignableToMembers: boolean;
  /** AI Phase 6a: an agent role (read-only here). */
  assignableToAgents: boolean;
  readAllObjects: boolean;
  objects: RoleObjectRule[];
  /** Read-only roles (system roles) expose their flat flags instead of an editable definition. */
  permissionKeys: string[];
  updatedAt: Date;
}

export interface PermissionCatalogEntry {
  key: string;
  resource: string;
  action: string;
  description: string | null;
  /** Whether a custom workspace-member role may hold this permission. */
  memberAssignable: boolean;
}

const MEMBER_ALLOWED = new Set<string>(MEMBER_ROLE_ALLOWED_PERMISSIONS);

/** AI Phase 6a: an agent role is changed only through Settings → AI → Agents (its own layer-2 checks, audit and step-up). */
function agentRoleManagedElsewhere(): ConflictException {
  return new ConflictException({ code: 'AGENT_ROLE_MANAGED_IN_AI_SETTINGS', message: 'Agent roles are managed in Settings → AI → Agents.' });
}
const UUID = /^[0-9a-f-]{36}$/i;

/**
 * Settings → Members → Roles. System roles (Manager, CEO, Staff, Venue Manager, …) are read-only here — their
 * permissions apply organisation-wide, so no single Manager may change them for everyone. Custom roles are
 * workspace-member roles: created inside the caller's own workspace, keyed `custom_…`, invisible to every other
 * workspace (RLS), limited to member-safe permissions and never granting more than the actor holds.
 *
 * A custom role's full definition — settings, the "All Objects" baseline, per-object read overrides, field visibility
 * and record filters — is saved in ONE transaction (`saveDefinition`). The effective object reads are materialised into
 * the existing `role_permission` flags in the same transaction and `role.permission_version` is bumped, so cached auth
 * snapshots are invalidated atomically with the change. Every method re-checks ROLE_VIEW / ROLE_MANAGE (layer 2).
 */
@Injectable()
export class RoleService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly auditService: AuditService,
    private readonly securityVersion: SecurityVersionService,
    private readonly permissions: PermissionsService,
    private readonly memberRolePolicy: MemberRolePolicyService,
    // Wave 5 lane OPS: the static flag catalogue through the Redis/L1 metadata cache. Optional: absent = direct read.
    @Optional() private readonly permissionCatalogue?: PermissionCatalogueCacheService,
  ) {}

  private async assertPermissionTx(manager: EntityManager, ctx: AuthContext, flag: PermissionFlagType): Promise<void> {
    if (!(await this.permissions.userHasPermissionTx(manager, ctx, flag))) {
      throw new ForbiddenException('You do not have access to this. Ask an administrator if you need it.');
    }
  }

  // ── read ───────────────────────────────────────────────────────────────────────────────────────────────

  async list(ctx: AuthContext): Promise<RoleSummary[]> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertPermissionTx(manager, ctx, PermissionFlag.ROLE_VIEW);
      // BUG-032 (layer 3): the statement names the caller's verified organisation itself, not only role RLS (layer 4).
      // H78: and the workspace (`roleScope`): organisation-wide roles plus the caller's own workspace's, never another's.
      // No organisation (a platform-level actor): [] before any role, user_role or membership statement runs (in practice
      // such an actor is refused earlier by the ROLE_VIEW check). TypeORM drops a null/undefined `where` value, so one is
      // never passed down.
      const organisationId = ctx.organisationId;
      if (!organisationId) return [];
      const roles = await manager.find(Role, { where: roleScope({}, organisationId, ctx.workspaceId), order: { isSystem: 'DESC', name: 'ASC' } });
      const counts = await this.memberCountsTx(manager, ctx);
      return roles.map((role) => this.toSummary(role, ctx, counts.get(role.id) ?? 0));
    });
  }

  async get(ctx: AuthContext, id: string): Promise<RoleDetail> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertPermissionTx(manager, ctx, PermissionFlag.ROLE_VIEW);
      return this.detailTx(manager, ctx, id);
    });
  }

  async listPermissionCatalog(ctx: AuthContext): Promise<PermissionCatalogEntry[]> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // ROLE_VIEW stays a live, per-request check — only the (tenant-independent) catalogue rows are cached.
      await this.assertPermissionTx(manager, ctx, PermissionFlag.ROLE_VIEW);
      const rows = this.permissionCatalogue
        ? await this.permissionCatalogue.list(manager)
        : await manager.find(Permission, { order: { resource: 'ASC', action: 'ASC' } });
      return rows.map((p) => ({ key: p.key, resource: p.resource, action: p.action, description: p.description ?? null, memberAssignable: MEMBER_ALLOWED.has(p.key) }));
    });
  }

  /** Object / field / filter metadata for the editor, plus which sensitive fields THIS caller may grant. */
  async objectMetadata(ctx: AuthContext) {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertPermissionTx(manager, ctx, PermissionFlag.ROLE_VIEW);
      const held = new Set<string>();
      for (const key of new Set(MEMBER_OBJECT_KEYS.flatMap((k) => [MEMBER_OBJECTS[k].readFlag, ...MEMBER_OBJECTS[k].fields.map((f) => f.sensitiveAuthority).filter(Boolean)]))) {
        if (await this.permissions.userHasPermissionTx(manager, ctx, key as PermissionFlagType)) held.add(key as string);
      }
      return {
        objects: publicObjectMetadata().map((o) => ({
          ...o,
          grantable: held.has(MEMBER_OBJECTS[o.key].readFlag),
          fields: o.fields.map((f) => {
            const authority = MEMBER_OBJECTS[o.key].fields.find((x) => x.key === f.key)!.sensitiveAuthority;
            return { ...f, grantable: !authority || held.has(authority) };
          }),
        })),
        icons: ROLE_ICONS,
      };
    });
  }

  async getDefinition(ctx: AuthContext, id: string): Promise<RoleDefinition> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertPermissionTx(manager, ctx, PermissionFlag.ROLE_VIEW);
      return this.definitionTx(manager, ctx, id);
    });
  }

  // ── write ──────────────────────────────────────────────────────────────────────────────────────────────

  async create(ctx: AuthContext, dto: RoleDefinitionDto): Promise<RoleDefinition> {
    // Owner decision H87: defining / changing / deleting a role no longer asks for a step-up, like Twenty (its role
    // resolver checks the access policy only). PermissionGuard(ROLE_MANAGE) at the route and the re-check below still apply.
    // Admin Inspect is read-only, refused here (layer 2) for direct service callers too: the removed H87 step-up used to
    // carry this refusal, and without it the READ ONLY transaction would answer with a database error instead.
    refuseInspection(ctx);
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertPermissionTx(manager, ctx, PermissionFlag.ROLE_MANAGE);
      if (!ctx.workspaceId) throw new ForbiddenException('Complete your Workspace setup before creating roles — your account has no Workspace yet.');
      const plan = await this.validateDefinitionTx(manager, ctx, dto, null);

      // The key is internal and never renamed. Always `custom_…`: never equal to a privileged system key, and the
      // only marker authentication uses to recognise a workspace-member role. Keys are unique per organisation;
      // another workspace's role is invisible here, so a clash is retried with the next suffix.
      // Linear-time slug (engine/utils/slug.util.ts; byte-identical to the previous regex trim, CodeQL js/polynomial-redos).
      const slug = slugify(dto.name, '_', 'role');
      const baseKey = `${CUSTOM_ROLE_KEY_PREFIX}${slug}`.slice(0, 60);
      for (let suffix = 1; suffix <= 50; suffix++) {
        const key = suffix === 1 ? baseKey : `${baseKey}_${suffix}`;
        if (await manager.findOne(Role, { where: { organisationId: ctx.organisationId!, key } })) continue;
        const inserted = await this.insertRoleTx(manager, ctx, key, dto);
        if (!inserted) continue;
        await this.writeRulesTx(manager, ctx, inserted, plan);
        await this.auditService.record(manager, ctx, AuditAction.ROLE_CREATED, {
          entityType: 'role',
          entityId: inserted,
          metadata: { name: dto.name, permissionKeys: plan.flags, objects: plan.summary, workspaceId: ctx.workspaceId },
        });
        return this.definitionTx(manager, ctx, inserted);
      }
      throw new ConflictException('Could not create this role. Try a different name.');
    });
  }

  async update(ctx: AuthContext, id: string, dto: RoleDefinitionDto): Promise<RoleDefinition> {
    refuseInspection(ctx);
    const definition = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertPermissionTx(manager, ctx, PermissionFlag.ROLE_MANAGE);
      const role = await this.loadRoleTx(manager, ctx, id, true);
      if (role.assignableToAgents) throw agentRoleManagedElsewhere();
      if (!this.isMemberRole(role, ctx)) {
        throw new ConflictException('System roles apply to the whole organisation and cannot be changed here. Create a custom role instead.');
      }
      const plan = await this.validateDefinitionTx(manager, ctx, dto, role.id);
      const before = await this.definitionTx(manager, ctx, role.id);
      try {
        await manager.query(
          `UPDATE core.role SET name = $2, description = $3, icon = $4, assignable_to_members = $5, can_read_all_objects = $6, updated_at = now() WHERE id = $1`,
          [role.id, dto.name, dto.description || null, dto.icon || null, dto.assignableToMembers, dto.readAllObjects],
        );
      } catch (error) {
        throw this.mapUniqueName(error);
      }
      await this.writeRulesTx(manager, ctx, role.id, plan);
      await this.auditService.record(manager, ctx, AuditAction.ROLE_UPDATED, {
        entityType: 'role',
        entityId: role.id,
        metadata: {
          renamed: before.name !== dto.name ? { from: before.name, to: dto.name } : undefined,
          permissionKeys: plan.flags,
          objects: plan.summary,
          assignableToMembers: dto.assignableToMembers,
        },
      });
      return this.definitionTx(manager, ctx, role.id);
    });
    // L2: a role belongs to one organisation (bumpRole's own target); every holder's AUTH_CONTEXT entry goes after the
    // commit, awaited; a failed delete raises the ALERT and the write still succeeds (owner Q2; the change is saved and in effect).
    await clearAuthContextCacheAfterWrite([{ kind: 'organisation', organisationId: ctx.organisationId! }], 'role_permission_changed');
    return definition;
  }

  /** Custom roles only; refused while any member holds it or any invitation (live or historical) references it. */
  async delete(ctx: AuthContext, id: string): Promise<void> {
    refuseInspection(ctx);
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.assertPermissionTx(manager, ctx, PermissionFlag.ROLE_MANAGE);
      const role = await this.loadRoleTx(manager, ctx, id, true);
      if (role.assignableToAgents) throw agentRoleManagedElsewhere();
      if (!this.isMemberRole(role, ctx)) throw new ConflictException('System roles cannot be deleted.');
      const [{ holders }] = await manager.query<Array<{ holders: number }>>(`SELECT count(*)::int AS holders FROM core.user_role WHERE role_id = $1`, [role.id]);
      const [{ invitations }] = await manager.query<Array<{ invitations: number }>>(
        `SELECT count(*)::int AS invitations FROM core.member_invitation WHERE role_id = $1`,
        [role.id],
      );
      if (holders > 0 || invitations > 0) {
        throw new ConflictException({
          code: 'ROLE_IN_USE',
          message: `This role is still in use (${holders} member${holders === 1 ? '' : 's'}, ${invitations} invitation${invitations === 1 ? '' : 's'}). Move members to another role first.`,
          holders,
          invitations,
        });
      }
      await manager.query(`DELETE FROM core.role WHERE id = $1`, [role.id]);
      await this.auditService.record(manager, ctx, AuditAction.ROLE_DELETED, { entityType: 'role', entityId: role.id, metadata: { name: role.name } });
    });
  }

  // ── validation & persistence ───────────────────────────────────────────────────────────────────────────

  private async validateDefinitionTx(
    manager: EntityManager,
    ctx: AuthContext,
    dto: RoleDefinitionDto,
    roleId: string | null,
  ): Promise<{ flags: PermissionFlagType[]; rules: RoleObjectRule[]; summary: Record<string, string> }> {
    const fail = (message: string, field?: string) => new BadRequestException({ code: 'INVALID_ROLE_DEFINITION', message, field });
    if (!dto.name.trim()) throw fail('Enter a role name.', 'name');

    // Names: unique (case-insensitive) within the workspace, and never a system role's name (no look-alike roles).
    const clash = await manager.query<Array<{ id: string }>>(
      `SELECT id FROM core.role WHERE lower(btrim(name)) = lower(btrim($1)) AND (workspace_id = $2 OR is_system) AND ($3::uuid IS NULL OR id <> $3::uuid) LIMIT 1`,
      [dto.name, ctx.workspaceId, roleId],
    );
    if (clash.length) throw new ConflictException({ code: 'ROLE_NAME_TAKEN', message: 'A role with this name already exists.', field: 'name' });

    const seen = new Set<string>();
    const rules: RoleObjectRule[] = [];
    for (const rule of dto.objects) {
      if (seen.has(rule.object)) throw fail(`${MEMBER_OBJECTS[rule.object].labelPlural} has more than one rule.`);
      seen.add(rule.object);
      const object = MEMBER_OBJECTS[rule.object];
      const fields: Record<string, 'visible' | 'hidden'> = {};
      for (const [key, value] of Object.entries(rule.fields ?? {})) {
        const field = object.fields.find((f) => f.key === key);
        if (!field) throw fail(`Unknown field "${key}" on ${object.labelPlural}.`);
        if (value !== 'visible' && value !== 'hidden') throw fail(`${field.label}: choose visible or hidden.`);
        if (field.locked && value === 'hidden') throw fail(`${field.label} is always visible to anyone who can see ${object.labelPlural}.`);
        if (value === 'visible' && field.sensitiveAuthority && !(await this.permissions.userHasPermissionTx(manager, ctx, field.sensitiveAuthority))) {
          throw new ForbiddenException({ code: 'ROLE_ESCALATION', message: `You can't make "${field.label}" visible because you don't have access to it yourself.` });
        }
        if (!field.locked) fields[key] = value;
      }
      let recordFilter: unknown = null;
      if (rule.recordFilter) {
        try {
          const validated = validateRecordFilter(rule.object, rule.recordFilter);
          await this.assertRelationsInScopeTx(manager, ctx, validated.relationIds);
          recordFilter = validated.filter;
        } catch (error) {
          if (error instanceof RecordFilterError) throw fail(`${object.labelPlural} record filter: ${error.message}`);
          throw error;
        }
      }
      rules.push({ object: rule.object, read: rule.read, fields, recordFilter });
    }

    // Materialise effective reads into the existing route flags; MemberRolePolicyService enforces the member allowlist
    // and that the actor holds every flag (no escalation).
    const flags: PermissionFlagType[] = [];
    const summary: Record<string, string> = {};
    for (const key of MEMBER_OBJECT_KEYS) {
      const rule = rules.find((r) => r.object === key);
      const read = rule?.read === 'grant' ? true : rule?.read === 'deny' ? false : dto.readAllObjects;
      summary[key] = read ? 'see' : 'none';
      if (read) flags.push(MEMBER_OBJECTS[key].readFlag);
    }
    await this.memberRolePolicy.assertGrantableTx(manager, ctx, flags);
    return { flags, rules, summary };
  }

  /** Relation ids used in filters must be records the actor can see in this workspace (no probing other workspaces). */
  private async assertRelationsInScopeTx(manager: EntityManager, ctx: AuthContext, relationIds: Record<string, string[]>): Promise<void> {
    const t = businessTables(manager);
    for (const [table, ids] of Object.entries(relationIds)) {
      if (table !== 'venue' && table !== 'job_role') throw new RecordFilterError('Unsupported relation.');
      // Part C2 (C2-7): the business rows live in the bound schema (the workspace schema with HWS on, `core` with it off),
      // named through businessTables, never through search_path (`core.` here read an empty core copy under HWS). Two literal
      // statements, so the ratchet and the injection lint both see each table.
      const rows =
        table === 'venue'
          ? await manager.query<Array<{ id: string }>>(`SELECT id FROM ${t.venue} WHERE id = ANY($1::uuid[]) AND workspace_id = $2`, [ids, ctx.workspaceId])
          : await manager.query<Array<{ id: string }>>(`SELECT id FROM ${t.job_role} WHERE id = ANY($1::uuid[]) AND workspace_id = $2`, [ids, ctx.workspaceId]);
      if (rows.length !== ids.length) throw new RecordFilterError('One of the selected records no longer exists.');
    }
  }

  private async insertRoleTx(manager: EntityManager, ctx: AuthContext, key: string, dto: RoleDefinitionDto): Promise<string | null> {
    try {
      const rows = await manager.query<Array<{ id: string }>>(
        `INSERT INTO core.role (organisation_id, workspace_id, key, name, is_system, description, icon, assignable_to_members, can_read_all_objects)
         VALUES ($1, $2, $3, $4, false, $5, $6, $7, $8)
         ON CONFLICT (organisation_id, key) DO NOTHING
         RETURNING id`,
        [ctx.organisationId, ctx.workspaceId, key, dto.name, dto.description || null, dto.icon || null, dto.assignableToMembers, dto.readAllObjects],
      );
      return rows[0]?.id ?? null;
    } catch (error) {
      throw this.mapUniqueName(error);
    }
  }

  private mapUniqueName(error: unknown): unknown {
    if (error instanceof QueryFailedError && (error as unknown as { constraint?: string }).constraint === 'role_member_name_per_workspace') {
      return new ConflictException({ code: 'ROLE_NAME_TAKEN', message: 'A role with this name already exists.', field: 'name' });
    }
    return error;
  }

  private async writeRulesTx(
    manager: EntityManager,
    ctx: AuthContext,
    roleId: string,
    plan: { flags: PermissionFlagType[]; rules: RoleObjectRule[] },
  ): Promise<void> {
    await manager.query(`DELETE FROM core.role_object_permission WHERE role_id = $1`, [roleId]);
    await manager.query(`DELETE FROM core.role_field_permission WHERE role_id = $1`, [roleId]);
    for (const rule of plan.rules) {
      const canRead = rule.read === 'inherit' ? null : rule.read === 'grant';
      await manager.query(
        `INSERT INTO core.role_object_permission (role_id, workspace_id, organisation_id, object_key, can_read, record_filter, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [roleId, ctx.workspaceId, ctx.organisationId, rule.object, canRead, rule.recordFilter === null ? null : JSON.stringify(rule.recordFilter), ctx.userId],
      );
      for (const [fieldKey, value] of Object.entries(rule.fields)) {
        await manager.query(
          `INSERT INTO core.role_field_permission (role_id, workspace_id, organisation_id, object_key, field_key, can_read) VALUES ($1, $2, $3, $4, $5, $6)`,
          [roleId, ctx.workspaceId, ctx.organisationId, rule.object, fieldKey, value === 'visible'],
        );
      }
    }
    // Flags + permission_version bump, in this same transaction (invalidates cached snapshots atomically).
    await this.setPermissions(manager, ctx.organisationId!, roleId, plan.flags);
  }

  // ── helpers ────────────────────────────────────────────────────────────────────────────────────────────

  private isMemberRole(role: Role, ctx: AuthContext): boolean {
    return !role.isSystem && !role.assignableToAgents && !!ctx.workspaceId && role.workspaceId === ctx.workspaceId && isCustomRoleKey(role.key);
  }

  /**
   * BUG-032 (layer 3): by id AND the caller's verified organisation; another organisation's role is a 404. H78: and by
   * workspace (`roleScope`), so another workspace's custom role in the same organisation is a 404 too. No organisation:
   * a 404 before any role statement runs (in practice such an actor is refused earlier by the ROLE_VIEW / ROLE_MANAGE check).
   */
  private async loadRoleTx(manager: EntityManager, ctx: AuthContext, id: string, lock = false): Promise<Role> {
    const organisationId = ctx.organisationId;
    if (!UUID.test(id) || !organisationId) throw new NotFoundException('Role not found.');
    const role = await manager.findOne(Role, { where: roleScope({ id }, organisationId, ctx.workspaceId), ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    if (!role) throw new NotFoundException('Role not found.');
    return role;
  }

  private toSummary(role: Role, ctx: AuthContext, assignedUserCount: number): RoleSummary {
    return {
      id: role.id,
      key: role.key,
      name: role.name,
      description: role.description ?? null,
      icon: role.icon ?? null,
      isSystem: role.isSystem,
      isMemberRole: this.isMemberRole(role, ctx),
      assignableToMembers: role.assignableToMembers,
      assignableToAgents: role.assignableToAgents,
      assignedUserCount,
    };
  }

  /**
   * Holder counts limited to active members of the caller's workspace (membership RLS: owner sees all, others themselves).
   * BUG-032 (layer 3): both tables are filtered on the caller's verified organisation in the statement itself.
   */
  private async memberCountsTx(manager: EntityManager, ctx: AuthContext): Promise<Map<string, number>> {
    if (!ctx.workspaceId || !ctx.organisationId) return new Map();
    const rows = await manager.query<Array<{ role_id: string; count: string }>>(
      `SELECT ur.role_id, count(DISTINCT ur.user_id)::text AS count
         FROM core.user_role ur
         JOIN core.workspace_membership m ON m.user_id = ur.user_id AND m.workspace_id = $1 AND m.status = 'active' AND m.organisation_id = $2
        WHERE ur.organisation_id = $2
        GROUP BY ur.role_id`,
      [ctx.workspaceId, ctx.organisationId],
    );
    return new Map(rows.map((r) => [r.role_id, Number(r.count)]));
  }

  private async definitionTx(manager: EntityManager, ctx: AuthContext, id: string): Promise<RoleDefinition> {
    const role = await this.loadRoleTx(manager, ctx, id);
    const permissionKeys = await this.memberRolePolicy.permissionKeysTx(manager, role.id);
    const objectRows = await manager.query<Array<{ object_key: MemberObjectKey; can_read: boolean | null; record_filter: unknown }>>(
      `SELECT object_key, can_read, record_filter FROM core.role_object_permission WHERE role_id = $1 ORDER BY object_key`,
      [role.id],
    );
    const fieldRows = await manager.query<Array<{ object_key: MemberObjectKey; field_key: string; can_read: boolean }>>(
      `SELECT object_key, field_key, can_read FROM core.role_field_permission WHERE role_id = $1`,
      [role.id],
    );
    return {
      id: role.id,
      key: role.key,
      name: role.name,
      description: role.description ?? null,
      icon: role.icon ?? null,
      isSystem: role.isSystem,
      isMemberRole: this.isMemberRole(role, ctx),
      assignableToMembers: role.assignableToMembers,
      assignableToAgents: role.assignableToAgents,
      readAllObjects: role.canReadAllObjects,
      objects: objectRows.map((o) => ({
        object: o.object_key,
        read: o.can_read === null ? 'inherit' : o.can_read ? 'grant' : 'deny',
        fields: Object.fromEntries(fieldRows.filter((f) => f.object_key === o.object_key).map((f) => [f.field_key, f.can_read ? 'visible' : 'hidden'])),
        recordFilter: o.record_filter ?? null,
      })),
      permissionKeys,
      updatedAt: role.updatedAt,
    };
  }

  private async detailTx(manager: EntityManager, ctx: AuthContext, id: string): Promise<RoleDetail> {
    const role = await this.loadRoleTx(manager, ctx, id);
    // BUG-032 (layer 3): holders of this role in the caller's verified organisation only (the user row is tied to the
    // user_role row's organisation by user_role_user_org_fkey).
    const members: RoleMember[] = ctx.workspaceId && ctx.organisationId
      ? (
          await manager.query<Array<{ user_id: string; first_name: string; last_name: string; email: string }>>(
            `SELECT u.id AS user_id, u.first_name, u.last_name, u.email::text AS email
               FROM core.user_role ur
               JOIN core.workspace_membership m ON m.user_id = ur.user_id AND m.workspace_id = $2 AND m.status = 'active' AND m.organisation_id = $3
               JOIN core."user" u ON u.id = ur.user_id
              WHERE ur.role_id = $1 AND ur.organisation_id = $3
              ORDER BY u.first_name, u.last_name
              LIMIT 200`,
            [id, ctx.workspaceId, ctx.organisationId],
          )
        ).map((m) => ({ userId: m.user_id, firstName: m.first_name, lastName: m.last_name, email: m.email }))
      : [];
    return { ...this.toSummary(role, ctx, members.length), permissionKeys: await this.memberRolePolicy.permissionKeysTx(manager, id), members };
  }

  private async setPermissions(manager: EntityManager, organisationId: string, roleId: string, permissionKeys: PermissionFlagType[]): Promise<void> {
    const permissions = permissionKeys.length
      ? await manager.createQueryBuilder(Permission, 'p').where('p.key IN (:...keys)', { keys: permissionKeys }).getMany()
      : [];
    await manager.delete(RolePermission, { roleId });
    if (permissions.length > 0) {
      await manager.insert(RolePermission, permissions.map((p) => ({ roleId, permissionId: p.id, organisationId })));
    }
    // P1D: one bump per role definition change — invalidates every cached snapshot of every holder (the version
    // vector sums role.permission_version), in the same transaction as the change itself.
    await this.securityVersion.bumpRole(manager, roleId, organisationId);
  }
}

/**
 * H78 workspace follow-up (SQL-REVIEW §114): the `role_tenant` policy's workspace rule, stated in the query itself (layer 3)
 * from the verified session. RLS (layer 4) is `organisation_id = current_org() AND (workspace_id IS NULL OR workspace_id =
 * current_workspace())`; this returns the same rows. With a workspace: the organisation-wide roles OR that workspace's own.
 * With none: the organisation-wide roles only (current_workspace() is NULL, so RLS shows nothing else either). `base`
 * carries the id, for a lookup. Fail closed in the helper itself: TypeORM drops an undefined `where` value, so an absent
 * organisation could silently drop the organisation predicate; a missing or empty one is a 404 here, before any find
 * option or statement is built (the callers also check first). The key order (`base`, organisationId, workspaceId) is what fixes the §114 SQL text;
 * `role-scope-sql-pin.spec.ts` pins it.
 */
export function roleScope(
  base: Omit<FindOptionsWhere<Role>, 'organisationId' | 'workspaceId'>,
  organisationId: string | null | undefined,
  workspaceId: string | null | undefined,
): FindOptionsWhere<Role> | FindOptionsWhere<Role>[] {
  if (!organisationId) throw new NotFoundException('Role not found.');
  const scoped = { ...base, organisationId } as FindOptionsWhere<Role>;
  return workspaceId ? [{ ...scoped, workspaceId: IsNull() }, { ...scoped, workspaceId }] : { ...scoped, workspaceId: IsNull() };
}
