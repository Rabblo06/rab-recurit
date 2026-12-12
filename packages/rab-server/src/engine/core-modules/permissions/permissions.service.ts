import { PermissionFlag, PermissionFlagType } from '@rab/shared';
import { ForbiddenException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { AuthContext } from '../tenant/auth-context.interface';
import { TenantContextService } from '../tenant/tenant-context.service';
import {
  Permission,
  Role,
  RolePermission,
  UserPermissionOverride,
  UserRole,
} from '../identity/entities';
import { memoRunnerFor, readTxPermissions, storeTxPermissions, txPermissionIdentity } from './tx-permission-memo';

/**
 * Resolved server-side per request, never read off the JWT (§5.2) — a
 * revoked permission takes effect on the next request, not after a 15-min
 * access-token TTL expires. `userHasPermission` opens its own short-lived
 * `runInTenantContext` transaction for a standalone caller. A caller that
 * already holds a tenant-bound `EntityManager` (e.g. a handler checking
 * several flags in the course of one request) should call
 * `userHasPermissionTx` instead — same query, no extra
 * BEGIN/set_config/COMMIT round trips per check. This became a real cost
 * once a caller started checking 4 flags per request (dashboard.service.ts)
 * — see the 2026-09-25 performance audit in docs/HANDOFF.md.
 */
@Injectable()
export class PermissionsService {
  constructor(private readonly tenantContext: TenantContextService) {}

  /**
   * C5: the PRIMARY DataSource; only a transaction on it may memoise a permission set (never the read replica). Property-
   * injected and optional so the constructor is unchanged; absent (unit construction, a CLI without one), nothing is
   * memoised and every check is the uncached two-query lookup.
   */
  @Optional()
  @Inject(DataSource)
  private readonly primaryDataSource?: DataSource;

  /**
   * Phase X SC-05: display hints for many flags at once (`GET /auth/capabilities`), never an authorisation decision — every
   * action keeps its own route guard and service re-check.
   *
   *  - Common case: answered from the request's own security snapshot (`ctx.security.effectivePermissions`), the exact set
   *    `PermissionGuard` authorises every route of this request from. Zero SQL, zero transactions (previously one
   *    transaction and two queries per flag, 18 concurrent transactions per call against a 9-connection pool).
   *  - The snapshot is used ONLY when it describes exactly this identity (same user, organisation and workspace, no Admin
   *    Inspect). Under Admin Inspect `ctx` is the TARGET while `security` is still the ADMIN's, so the target's set is
   *    resolved instead, in ONE tenant transaction with ONE query (`effectivePermissionsTx`) — never the admin's grants.
   *    Any other mismatch (or no snapshot at all) takes the same one-transaction path: fail closed to a live read, never
   *    to someone else's set.
   */
  async displayHints<F extends PermissionFlagType>(ctx: AuthContext, flags: readonly F[]): Promise<Record<F, boolean>> {
    const snapshot = ctx.security;
    const snapshotIsThisIdentity =
      !ctx.inspectedBy &&
      snapshot !== undefined &&
      snapshot.userId === ctx.userId &&
      snapshot.organisationId === ctx.organisationId &&
      snapshot.workspaceId === ctx.workspaceId;
    const effective: ReadonlySet<string> = snapshotIsThisIdentity
      ? snapshot.effectivePermissions
      : await this.tenantContext.runInTenantContext(ctx, (manager) => this.effectivePermissionsTx(manager, ctx));
    const hints = Object.fromEntries(flags.map((flag) => [flag, effective.has(flag)])) as Record<F, boolean>;
    // Decision 101 (F5): `manager.manage` is reported as its EFFECTIVE scope — a workspace-less caller without an explicit
    // grant cannot use the organisation-admin routes it opens, so the console must not offer them.
    const manage = PermissionFlag.MANAGER_MANAGE as F;
    if (hints[manage] === true && !(await this.orgAdminScopeAllowed(ctx))) hints[manage] = false;
    return hints;
  }

  /**
   * Every permission key `ctx.userId` holds in this transaction, in ONE statement: role grants (only roles visible under RLS,
   * so another workspace's custom role never contributes; G5) minus per-user `revoke` overrides, plus `grant` overrides.
   * The same precedence `userHasPermissionTx` applies one flag at a time (an override wins over roles; one override per
   * (user, permission), the table's primary key), and the same `effective` CTE the request security snapshot uses.
   * Equivalence for every flag is pinned by sc05-capabilities.integration.spec.ts.
   */
  async effectivePermissionsTx(manager: EntityManager, ctx: AuthContext): Promise<Set<string>> {
    const rows = await manager.query<Array<{ key: string }>>(
      `WITH role_perms AS (
         SELECT DISTINCT p.key
           FROM core.user_role ur
           JOIN core.role r ON r.id = ur.role_id
           JOIN core.role_permission rp ON rp.role_id = ur.role_id
           JOIN core.permission p ON p.id = rp.permission_id
          WHERE ur.user_id = $1
       ),
       overrides AS (
         SELECT p.key, upo.effect
           FROM core.user_permission_override upo
           JOIN core.permission p ON p.id = upo.permission_id
          WHERE upo.user_id = $1
       )
       SELECT key FROM role_perms WHERE key NOT IN (SELECT key FROM overrides WHERE effect = 'revoke')
       UNION
       SELECT key FROM overrides WHERE effect = 'grant'`,
      [ctx.userId],
    );
    return new Set(rows.map((row) => row.key));
  }

  async userHasPermission(ctx: AuthContext, permission: PermissionFlagType): Promise<boolean> {
    return this.tenantContext.runInTenantContext(ctx, (manager) =>
      this.userHasPermissionTx(manager, ctx, permission),
    );
  }

  /**
   * Phase X C5: inside an open transaction on the primary, the FIRST check for an identity reads that identity's whole
   * effective set in one statement (`effectivePermissionsTx`'s precedence) and memoises it on the transaction
   * (`tx-permission-memo.ts`: never across transactions, keyed by identity, cleared by in-transaction authority writes,
   * never filled from the replica or under a mismatched tenant binding). Every later check for the same identity in the
   * same transaction is a set lookup. Outside a transaction: the original two-query lookup, unchanged.
   */
  async userHasPermissionTx(
    manager: EntityManager,
    ctx: AuthContext,
    permission: PermissionFlagType,
  ): Promise<boolean> {
    const runner = memoRunnerFor(manager, this.primaryDataSource);
    if (!runner) return this.userHasPermissionUncachedTx(manager, ctx, permission);
    const identity = txPermissionIdentity(ctx);
    const memoised = readTxPermissions(runner, identity);
    if (memoised) return memoised.has(permission);
    const filled = await this.loadEffectivePermissionsTx(manager, ctx);
    if (filled.boundToThisIdentity) storeTxPermissions(runner, identity, filled.keys);
    return filled.keys.has(permission);
  }

  /**
   * SF-2 / M3: THE layer-2 assert. A service method re-checks its route's own flag by calling this first, inside its own
   * tenant transaction (the same `manager`), so jobs, CLI commands, AI tools and other services that call the method
   * directly meet the same flag the route's `PermissionGuard` enforces. Same resolution as `userHasPermissionTx`
   * (per-user overrides win over roles, memoised per transaction); a missing flag is a 403 `ForbiddenException`, thrown
   * before the caller reads any row, so it never answers differently for a real id and an unknown one. Callers keep
   * their own 404-not-403 scope rules after this check.
   */
  async assertPermissionTx(
    manager: EntityManager,
    ctx: AuthContext,
    permission: PermissionFlagType,
    message = 'Permission required.',
  ): Promise<void> {
    if (!(await this.userHasPermissionTx(manager, ctx, permission))) throw new ForbiddenException(message);
  }

  /**
   * Owner decision 101 (2026-12-09): a caller with NO workspace bound (a CEO profile with a NULL workspace) holds the
   * organisation-admin surface — everything `manager.manage` opens across the organisation's workspaces — ONLY through an
   * EXPLICIT per-user `grant` of `manager.manage`. The CEO system role's default `manager.manage` does not count. A caller
   * with a workspace is unchanged (their route flag is checked as before). Never a substitute for the flag check: callers
   * run `userHasPermissionTx` / `assertPermissionTx` for `manager.manage` as well.
   */
  async orgAdminScopeAllowedTx(manager: EntityManager, ctx: AuthContext): Promise<boolean> {
    if (ctx.workspaceId) return true;
    return (await this.overrideEffectTx(manager, ctx, PermissionFlag.MANAGER_MANAGE)) === 'grant';
  }

  /** Standalone form of `orgAdminScopeAllowedTx` (its own short tenant transaction): for guards and non-transactional callers. */
  async orgAdminScopeAllowed(ctx: AuthContext): Promise<boolean> {
    if (ctx.workspaceId) return true;
    return this.tenantContext.runInTenantContext(ctx, (manager) => this.orgAdminScopeAllowedTx(manager, ctx));
  }

  /**
   * Decision 101, layer 2: refuses a workspace-less caller without an explicit `manager.manage` grant with a 404, thrown
   * before the caller reads any row (the records of other workspaces are outside that caller's scope; a 403 would confirm
   * they exist).
   */
  async assertOrgAdminScopeTx(manager: EntityManager, ctx: AuthContext): Promise<void> {
    if (!(await this.orgAdminScopeAllowedTx(manager, ctx))) throw new NotFoundException('Not found.');
  }

  /** Standalone form of `assertOrgAdminScopeTx`. */
  async assertOrgAdminScope(ctx: AuthContext): Promise<void> {
    if (!(await this.orgAdminScopeAllowed(ctx))) throw new NotFoundException('Not found.');
  }

  /** One statement: the identity's effective set plus the tenant this transaction is bound to (what role RLS reads). */
  private async loadEffectivePermissionsTx(manager: EntityManager, ctx: AuthContext): Promise<{ keys: Set<string>; boundToThisIdentity: boolean }> {
    const [row] = await manager.query<Array<{ keys: string[] | null; bound_org: string | null; bound_workspace: string | null }>>(
      `WITH role_perms AS (
         SELECT DISTINCT p.key
           FROM core.user_role ur
           JOIN core.role r ON r.id = ur.role_id
           JOIN core.role_permission rp ON rp.role_id = ur.role_id
           JOIN core.permission p ON p.id = rp.permission_id
          WHERE ur.user_id = $1
       ),
       overrides AS (
         SELECT p.key, upo.effect
           FROM core.user_permission_override upo
           JOIN core.permission p ON p.id = upo.permission_id
          WHERE upo.user_id = $1
       ),
       effective AS (
         SELECT key FROM role_perms WHERE key NOT IN (SELECT key FROM overrides WHERE effect = 'revoke')
         UNION
         SELECT key FROM overrides WHERE effect = 'grant'
       )
       SELECT (SELECT array_agg(key) FROM effective) AS keys,
              current_setting('rab.organisation_id', true) AS bound_org,
              current_setting('rab.workspace_id', true) AS bound_workspace`,
      [ctx.userId],
    );
    const boundToThisIdentity =
      (row?.bound_org ?? '') === (ctx.organisationId ?? '') && (row?.bound_workspace ?? '') === (ctx.workspaceId ?? '') && (ctx.organisationId ?? '') !== '';
    return { keys: new Set(row?.keys ?? []), boundToThisIdentity };
  }

  /** The original per-flag lookup (2 queries): override first, then role grants visible under RLS. */
  private async userHasPermissionUncachedTx(
    manager: EntityManager,
    ctx: AuthContext,
    permission: PermissionFlagType,
  ): Promise<boolean> {
    const effect = await this.overrideEffectTx(manager, ctx, permission);
    if (effect === 'grant') return true;
    if (effect === 'revoke') return false;

    const count = await manager
      .createQueryBuilder(UserRole, 'ur')
      // Only roles visible under RLS: a custom role of ANOTHER workspace (hidden by role RLS) never grants here.
      .innerJoin(Role, 'r', 'r.id = ur.role_id')
      .innerJoin(RolePermission, 'rp', 'rp.role_id = ur.role_id')
      .innerJoin(Permission, 'p', 'p.id = rp.permission_id')
      .where('ur.user_id = :userId', { userId: ctx.userId })
      .andWhere('p.key = :permission', { permission })
      .getCount();

    return count > 0;
  }

  /** The identity's per-user override of one flag, if any (`user_permission_override` is org-scoped by FORCE RLS). */
  private async overrideEffectTx(manager: EntityManager, ctx: AuthContext, permission: PermissionFlagType): Promise<'grant' | 'revoke' | undefined> {
    const override = await manager
      .createQueryBuilder(UserPermissionOverride, 'upo')
      .innerJoin(Permission, 'p', 'p.id = upo.permission_id')
      .where('upo.user_id = :userId', { userId: ctx.userId })
      .andWhere('p.key = :permission', { permission })
      .select('upo.effect', 'effect')
      .getRawOne<{ effect: 'grant' | 'revoke' }>();
    return override?.effect;
  }
}
