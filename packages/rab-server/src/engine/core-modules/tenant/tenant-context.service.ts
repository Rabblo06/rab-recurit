import { Injectable, Optional } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { JIT_OFF_SET_CONFIG } from '../../worker-shared/jit-off.constants';
import { installSessionRoleResetOnDataSource } from '../../../database/postgres/session-role-reset';
import { databaseMetrics, DbPoolName } from '../../../database/runtime/database-metrics';
import { PgReplicaService } from '../../../database/runtime/replica/pg-replica.service';
import { timeStage } from '../../observability/request-context';
import { AuthContext } from './auth-context.interface';
import { bindBusinessSchema, BusinessTablesError, businessSearchPath, CORE_BUSINESS_SCHEMA, peekBusinessSchema, withBusinessSchema, withBusinessSchemaScope } from './business-tables';
import { type RegistryReadWithSearchPath, ROUTING_COLUMNS_SQL, type RoutingRow, SchemaResolverService, WorkspaceRoutingError, workspaceSchemaName } from './schema-resolver.service';
import { bindEntityManagerToSchema } from './schema-bound-entity-manager';
import { isUpgradeBlocked } from '../upgrade/workspace-upgrade-block';
import { CUTOVER_ROUTING_COLUMNS_SQL, cutoverStateRefused } from '../upgrade/hws-cutover-routing';

/**
 * Binds the request's tenant/actor identity into the Postgres session so
 * RLS policies (rab-workforce-architecture.md §5.7) can enforce it as a
 * second, database-level line of defence behind the guard → service →
 * org-scope-query chain (§5.2). Every service method that touches a
 * tenant-scoped table runs inside `runInTenantContext`, not a bare
 * `dataSource.manager` call.
 *
 * HWS runtime cutover (Part 2): search_path is ALWAYS set explicitly here, transaction-local, never left to whatever a
 * pooled connection happened to have before. Part C4: one schema per workspace is the only mode (the HWS_RUNTIME_ENABLED
 * switch and its off path are gone; the variable now refuses to boot, never-in-runtime-env.ts). There are exactly two
 * cases, and they are mutually exclusive — never a fallback chain like 'workspace, core':
 *   1. ctx.workspaceId is set: the trusted physical schema is resolved from the registry (SchemaResolverService — FORCE
 *      RLS, fail closed if the workspace is missing, not READY, or an unsupported version) and search_path is set to
 *      EXACTLY that schema. No core fallback: a not-READY workspace throws here, before any business query runs.
 *   2. ctx.workspaceId is null (a workspace-less actor — CEO/admin, pre-onboarding Manager, login/session resolution):
 *      search_path = 'core'. Such a caller was never routable to a workspace table in the first place
 *      (RequireWorkspaceGuard already refuses those endpoints); this only keeps core-only entity calls (ManagerProfile,
 *      ManagerWorkspace, ...) resolving exactly as before.
 *
 * Core entities (explicit `schema: 'core'`) and explicitly `core.`-qualified raw SQL are never affected by any of this.
 *
 * Part C2-1: the manager handed to the callback is SCHEMA-BOUND (schema-bound-entity-manager.ts): its entity metadata carries
 * the schema just recorded for businessTables() and bound as search_path, so the 14 workspace entities issue
 * `"<schema>"."<table>"` themselves instead of relying on search_path. Same connection, same transaction, same GUCs; only the
 * entity SQL text changes. Raw SQL through `manager.query` still resolves bare table names through search_path until its
 * own C2 PR (or uses businessTables(), which is bound on the handed-out manager too).
 *
 * `runInTenantContext` is the general-purpose entry point (core/global services, and anything that may legitimately
 * run with no workspace bound). `runInWorkspaceContext` (below) is the stricter boundary for the 15 physical
 * workspace-business tables: it requires a workspace and fails closed if one isn't bound, so a workspace-domain
 * service can never silently fall through to case 2 and operate on `core` because no workspace happened to be set.
 *
 * Phase B (B4/P5) — `{ useReplica: true }` (both entry points). Opt-in ONLY for the reads in the replica register
 * (src/database/runtime/replica/replica-read-register.ts; its spec fails on any other call site). Such a read:
 *   - runs in a READ ONLY transaction (M7: set by the binding SELECT, its first statement) on the replica when PgReplicaService
 *     says it is validated and fresh, otherwise on the PRIMARY — also READ ONLY, so a hidden write in a registered read
 *     fails with 25006 everywhere (development without a replica included), never only in production;
 *   - binds exactly the same transaction-local GUCs (set_config(..., true)) and search_path, so RLS (FORCE) applies on
 *     the replica exactly as on the primary; nothing session-scoped is ever set;
 *   - with a workspace, resolves the workspace schema on the PRIMARY first (a short read-only
 *     transaction, finished before the replica one opens — sequential, never nested), so a replica-lagged registry row is
 *     never what fills the workspace-metadata cache or picks the schema;
 *   - is re-run once on the primary when the replica transaction fails with a connection, recovery-conflict or
 *     not-yet-replayed-relation error (safe: the failed attempt was read-only).
 * Writes, auth/session/MFA/permission resolution, payroll, audit log, admin panel and read-your-writes paths never pass
 * the option (the register lists why).
 */
/**
 * Owner-login pool safety (M0 §6.4 control 3, G-09): the session acted as another role when a tenant transaction started —
 * a session-level SET ROLE survived from an earlier request, or something re-set it. Thrown before the tenant is bound, so
 * nothing runs.
 */
export class TenantSessionRoleError extends Error {
  constructor(currentUser: string, sessionUser: string) {
    super(`refusing the tenant transaction: the session acts as "${currentUser}", not its login "${sessionUser}" (pool safety)`);
    this.name = 'TenantSessionRoleError';
  }
}

export interface TenantContextOptions {
  /** Route this read to the read replica when it is validated and fresh. Register-listed reads only. */
  useReplica?: boolean;
  /**
   * T-1 / ST-02: make this transaction READ ONLY from the binding SELECT on, in the same round trip
   * (`set_config('transaction_read_only', 'on', true)`, the documented equivalent of SET TRANSACTION READ ONLY; read-write
   * to read-only may happen at any point in a transaction). Any later INSERT/UPDATE/DELETE fails with 25006. For the
   * Worker's hot read-only scans; such a caller no longer sends its own `SET TRANSACTION READ ONLY` (that is the round trip
   * this removes). Admin Inspect (CF-02) keeps its own first-statement `SET TRANSACTION READ ONLY`; `useReplica` reads use
   * this same form since M7.
   */
  readOnly?: boolean;
}

/** What bindGucs folds into its one SELECT besides the identity GUCs (T-1). Absent = not bound there. */
export interface BindExtras {
  /** ST-01: a schema already known BEFORE the bind ('core', or a schema validated before this transaction opened). */
  searchPath?: string;
  /** ST-02: switch the transaction to READ ONLY in the same SELECT. */
  readOnly?: boolean;
  /**
   * TO-1 (owner 2026-12-17; G-09 layer 2): reset the role transaction-locally in the same statement, before current_user /
   * session_user are read. TenantContextService's own binder always sets it; bindMaintenanceSessionGucs never does.
   */
  resetRole?: boolean;
}

/**
 * TO-1: G-09 layer 2's role reset, folded into the binding statement. A NULL value is set_config's reset request (the
 * function is not strict): the role goes back to its DEFAULT, exactly what RESET ROLE did, so a login started with a role
 * of its own (`-c role=…`, ALTER ROLE … SET role) still acts as that role and is still refused by the current_user =
 * session_user check, while a session-level SET ROLE is undone. Transaction-local (is_local = true): it reverts at
 * COMMIT / ROLLBACK, so the connection goes back to the pool with whatever it had; layer 1 (RESET ROLE on every checkout,
 * session-role-reset.ts, fail closed) cleans that. Measured identical on PostgreSQL 16.15, 17.12 and 18.6.
 */
export const TX_ROLE_RESET_ITEM = `set_config('role', NULL, true)`;

/**
 * The identity items every binding SELECT sets, with $1..$5 = organisation, workspace, user, role, actor type. The ONE
 * place the rab.* identity GUCs are spelled (worker-actor-type-trusted-only.spec.ts counts them); MEMBERSHIP_BIND_SQL
 * reuses it with its own value expressions.
 */
// sql-injection-reviewed: the only interpolation is JIT_OFF_SET_CONFIG, a code constant (engine/worker-shared/jit-off.constants.ts); every value is a $n placeholder.
const IDENTITY_BIND_ITEMS = `set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true), set_config('rab.role', $4, true), set_config('rab.actor_type', $5, true), set_config('rab.team_shift_id', '', true), set_config('rab.team_staff_id', '', true), set_config('rab.admin_scope', '', true), set_config('rab.upgrade_scope', '', true), ${JIT_OFF_SET_CONFIG}`;

/**
 * T-1: the one binding statement. The GUC names and the `'on'` literal are constants; every request-derived value is a
 * bound parameter ($1-$5, and $6 = the search_path when it is folded in). Exported for the exact-text tests.
 * `jit = off` (engine/worker-shared/jit-off.constants.ts; M9 load test §4.1, owner decision 49 and 2026-12-09): the RLS sub-plans push
 * list queries past jit_above_cost, and PostgreSQL then JIT-compiles them on every execution (up to 7 s of an 11 s attendance
 * page; it saturated the 2 database CPUs). Transaction-local like every GUC here, so it never outlives the transaction on a
 * pooled connection. Every caller of this statement gets it: runInTenantContext / runInWorkspaceContext (read-only and
 * replica reads included), bindCoreIdentityGucs and bindMaintenanceSessionGucs.
 */
export function bindGucsSql(extras: BindExtras = {}): string {
  const items =
    IDENTITY_BIND_ITEMS +
    (extras.searchPath !== undefined ? `, set_config('search_path', $6, true)` : '') +
    (extras.readOnly ? `, set_config('transaction_read_only', 'on', true)` : '');
  // TO-1: the role reset and every set_config run inside a fenced subquery (OFFSET 0 is never flattened), and current_user /
  // session_user are read by the outer query, after it. Were that order ever reversed, the outer query would see the
  // un-reset role and the caller refuses the transaction (fail closed), never the opposite.
  // sql-injection-reviewed: interpolates TX_ROLE_RESET_ITEM (a code constant) and `items` (built above from code constants and $n placeholders only).
  if (extras.resetRole) return `SELECT current_user::text AS cu, session_user::text AS su FROM (SELECT ${TX_ROLE_RESET_ITEM}, ${items} OFFSET 0) AS bind`;
  // sql-injection-reviewed: `items` is built above from code constants and $n placeholders only.
  return `SELECT ${items}, current_user::text AS cu, session_user::text AS su`;
}

/**
 * M2 (SQL-2): the auth security snapshot's membership resolution, transaction-local role reset (TO-1) and identity bind in
 * ONE statement. `$1` is the session id; `$2` / `$3` are the token's claimed user and organisation, used only as a filter:
 * a membership row that disagrees with them is dropped before any set_config runs, so nothing is bound and no row comes
 * back (the caller answers 401). core.resolve_membership_for_session (plpgsql, SECURITY DEFINER) runs to completion before
 * any outer expression (a set-returning plpgsql function is materialised), returns at most one row (it raises 55000 when
 * ambiguous) and restores the rab.* settings it sets itself before it returns, so the set_config calls here are the last
 * writers. The bound values come from the function's row, never from the token: rab.role and rab.actor_type are '' and the
 * team / admin / upgrade scopes are reset, exactly as bindCoreIdentityGucs binds them.
 */
/** M2: the value expressions MEMBERSHIP_BIND_SQL binds in place of IDENTITY_BIND_ITEMS' $1..$5 (all from the membership row). */
const MEMBERSHIP_BIND_VALUES: Record<string, string> = {
  '1': 'm.organisation_id::text',
  '2': "COALESCE(m.workspace_id::text, '')",
  '3': 'm.user_id::text',
  '4': "''",
  '5': "''",
};
export const MEMBERSHIP_BIND_SQL =
  // sql-injection-reviewed: interpolates TX_ROLE_RESET_ITEM and IDENTITY_BIND_ITEMS (code constants) with $1..$5 replaced by the code constants above; every value is a bound $n parameter.
  `SELECT b.user_id, b.organisation_id, b.workspace_id, current_user::text AS cu, session_user::text AS su FROM (SELECT m.user_id, m.organisation_id, m.workspace_id, ${TX_ROLE_RESET_ITEM}, ${IDENTITY_BIND_ITEMS.replace(/\$([1-5])\b/g, (_, n: string) => MEMBERSHIP_BIND_VALUES[n]!)} FROM core.resolve_membership_for_session($1) AS m WHERE m.user_id::text = $2 AND m.organisation_id::text = $3 OFFSET 0) AS b`;

/** The search_path statement used when the schema was not bound in the registry read (cache hit). Exported for tests. */
export const SEARCH_PATH_SQL = `SELECT set_config('search_path', $1, true)`;

/**
 * M5 (SQL-5): the workspace registry read that also sets search_path, run by this binder and validated by
 * SchemaResolverService.resolve() exactly like its own read. `$2` is businessSearchPath() of the name DERIVED from the
 * server-side workspace id, computed (and validated) before the statement. set_config runs per returned row: a workspace
 * the caller's tenant cannot see (FORCE RLS) returns no row and sets nothing ('registry-missing', 404).
 */
export const REGISTRY_READ_WITH_SEARCH_PATH_SQL =
  // sql-injection-reviewed: ROUTING_COLUMNS_SQL is a code constant (schema-resolver.service.ts); the values are $1 and $2.
  `SELECT ${ROUTING_COLUMNS_SQL},
              set_config('search_path', $2, true) AS search_path
         FROM core.workspace_schema_registry r WHERE r.workspace_id = $1`;

/** A session's live membership, as core.resolve_membership_for_session returned it (and as it is now bound). */
export interface SessionMembership {
  userId: string;
  organisationId: string;
  workspaceId: string | null;
}

/** The identity a binding statement carries. `actorType` is set only by trusted server code (auth-context.interface.ts). */
export type BindIdentity = Pick<AuthContext, 'organisationId' | 'workspaceId' | 'userId' | 'role' | 'actorType'>;

/** Runs one statement with bound parameters and returns its rows (a TypeORM EntityManager, or a pg Client adapted to it). */
export type BindQuery = (sql: string, params: unknown[]) => Promise<unknown>;

/**
 * The binding statement itself (bindGucsSql), with its parameters built in exactly one place. Shared by TenantContextService's
 * own binder and bindMaintenanceSessionGucs below, so there is still only ONE statement that writes the identity GUCs
 * (rab.actor_type included) and one place that maps a context onto its parameters.
 */
async function runBindStatement(query: BindQuery, ctx: BindIdentity, extras: BindExtras): Promise<{ cu: string; su: string } | undefined> {
  const params: string[] = [ctx.organisationId ?? '', ctx.workspaceId ?? '', ctx.userId, ctx.role, ctx.actorType ?? ''];
  if (extras.searchPath !== undefined) params.push(extras.searchPath);
  const rows = (await query(bindGucsSql(extras), params)) as Array<{ cu: string; su: string }> | undefined;
  return rows?.[0];
}

/**
 * The trusted binder for a MAINTENANCE session that cannot go through a TenantContextService transaction: a dedicated pg Client
 * or a transaction a maintenance job already holds (the Worker's workspace -> core orphan check, the account-invite cleanup's
 * level-22 pass). Binds the same nine transaction-local GUCs with the same one statement and the same parameter mapping as
 * every tenant-context transaction (bindGucsSql: rab.organisation_id, workspace_id, user_id, role, actor_type, and
 * team_shift_id / team_staff_id / admin_scope / upgrade_scope reset to ''). The caller must be inside a transaction (the
 * values are transaction-local and vanish on COMMIT / ROLLBACK, or on ROLLBACK TO SAVEPOINT).
 *
 * Unlike TenantContextService's own binder it does NOT reset the role (no TO-1 item: bindGucsSql without resetRole, the
 * statement text is unchanged) and does not require current_user = session_user:
 * those sessions are not pooled request connections, and the orphan check's connection deliberately acts as `crewflow`
 * through a session-level SET ROLE on the owner login (rab-worker workspace-daily-checks.loops.ts actAsProvisioningRole) that RESET
 * ROLE would silently drop for the rest of the connection. It changes no role, opens no transaction and sets no search_path.
 * Never call it from a request path: those use runInTenantContext / runInWorkspaceContext.
 */
export async function bindMaintenanceSessionGucs(query: BindQuery, ctx: BindIdentity): Promise<void> {
  await runBindStatement(query, ctx, {});
}

@Injectable()
export class TenantContextService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly schemaResolver: SchemaResolverService,
    @Optional() private readonly replica?: PgReplicaService,
  ) {
    // Owner login: RESET ROLE on every checkout of this DataSource's pool (database/postgres/session-role-reset.ts). The
    // per-transaction reset + assertion in bindGucs is the second layer; it also covers DataSources built elsewhere.
    if (this.dataSource.isInitialized) installSessionRoleResetOnDataSource(this.dataSource);
  }

  /**
   * Part D (owner D2/D3): whether a workspace is blocked by a failed upgrade step, read inside the caller's tenant transaction
   * (the registry row is visible only to its organisation). Same rule as SchemaResolverService. For Worker jobs that must
   * DEFER (not fail) before they claim anything.
   */
  async isWorkspaceUpgradeBlocked(manager: EntityManager, workspaceId: string): Promise<boolean> {
    // Part C3 (review H-1b): same fail-closed cutover rule as SchemaResolverService (hws-cutover-routing.ts).
    const rows: Array<{ migration_error: string | null; cutover_state: string | null; cutover_active: boolean }> = await manager.query(
      // sql-injection-reviewed: CUTOVER_ROUTING_COLUMNS_SQL is a code constant (hws-cutover-routing.ts); the only value is $1
      `SELECT r.migration_error, ${CUTOVER_ROUTING_COLUMNS_SQL}
         FROM core.workspace_schema_registry r WHERE r.workspace_id = $1`,
      [workspaceId],
    );
    return isUpgradeBlocked(rows[0]?.migration_error) || cutoverStateRefused(rows[0]?.cutover_state, rows[0]?.cutover_active);
  }

  async runInTenantContext<T>(
    ctx: AuthContext,
    fn: (manager: EntityManager) => Promise<T>,
    options?: TenantContextOptions,
  ): Promise<T> {
    if (options?.useReplica) return this.runRoutedRead(ctx, (manager) => fn(manager));
    const readOnly = options?.readOnly === true;
    return this.observe('primary', () => this.dataSource.transaction((manager) => withBusinessSchemaScope(manager, async () => {
      // ST-05: this stage times the in-transaction binding only. The pool checkout (with its RESET ROLE) and TypeORM's
      // START TRANSACTION run before it, and COMMIT after the callback; none of them is inside it.
      await timeStage('tenant_context_setup', async () => {
        await this.enforceInspectReadOnly(manager, ctx);
        if (ctx.workspaceId) {
          // With a workspace: the registry is FORCE RLS and needs the GUCs bound first; M5: search_path is set by the
          // registry read itself (or its own statement on a routing-cache hit).
          await this.bindGucs(manager, ctx, { readOnly });
          await this.resolveAndBindWorkspaceSchema(manager, ctx);
          return;
        }
        // ST-01: no workspace, the schema is the constant 'core', bound in the same SELECT as the identity GUCs (C2-0:
        // recorded first).
        bindBusinessSchema(manager, CORE_BUSINESS_SCHEMA, ctx.workspaceId);
        await this.bindGucs(manager, ctx, { searchPath: businessSearchPath(CORE_BUSINESS_SCHEMA), readOnly });
      });
      return this.handOut(manager, ctx, (bound) => fn(bound));
    })));
  }

  /**
   * The one canonical boundary for a WORKSPACE-BUSINESS operation (the 15 physical tables — staff, venue, shift,
   * offer, attendance, ... — see rab-workforce-architecture.md). Unlike `runInTenantContext`, this method REQUIRES
   * `ctx.workspaceId` and throws `WorkspaceRoutingError('missing-context')` if it is null — a workspace-domain
   * service calling this with no workspace bound is a bug or an attack (an endpoint that should have been behind
   * `RequireWorkspaceGuard` wasn't, or a worker job forgot to pass a discovered workspace id), and it fails closed
   * here rather than silently defaulting to 'core' and running the mutation against the legacy table instead of the
   * caller's actual physical schema.
   *
   * Unlike `runInTenantContext`, the business/core split for workspace-domain services never falls through to case 2
   * (no-workspace → core) — that case doesn't exist here, by construction: search_path = the resolved physical workspace
   * schema, fail-closed via `SchemaResolverService` (missing registry row, not-READY, unsupported version all throw before
   * `fn` runs).
   *
   * Returns the resolved schema alongside the manager so callers that need it (e.g. to build a schema-qualified
   * reference for a cross-schema audit log entry) don't have to re-derive it.
   */
  async runInWorkspaceContext<T>(
    ctx: AuthContext,
    fn: (manager: EntityManager, schema: string) => Promise<T>,
    options?: TenantContextOptions,
  ): Promise<T> {
    if (!ctx.workspaceId) throw new WorkspaceRoutingError('missing-context');
    if (options?.useReplica) return this.runRoutedRead(ctx, fn);
    const readOnly = options?.readOnly === true;
    return this.observe('primary', () => this.dataSource.transaction((manager) => withBusinessSchemaScope(manager, async () => {
      const schema = await timeStage('tenant_context_setup', async () => {
        await this.enforceInspectReadOnly(manager, ctx);
        // The registry is FORCE RLS and needs the GUCs bound first; M5: the registry read sets search_path itself.
        await this.bindGucs(manager, ctx, { readOnly });
        return this.resolveAndBindWorkspaceSchema(manager, ctx);
      });
      return this.handOut(manager, ctx, (bound) => fn(bound, schema));
    })));
  }

  /**
   * B4: the read path for `{ useReplica: true }` (see the class comment). Never nests: the optional primary schema
   * resolution finishes before the replica transaction opens, and the primary retry starts after the replica
   * transaction has ended.
   */
  private async runRoutedRead<T>(ctx: AuthContext, fn: (manager: EntityManager, schema: string) => Promise<T>): Promise<T> {
    const route = this.replica?.routeRead() ?? ({ dataSource: null, reason: 'not-configured' } as const);
    if (route.dataSource) {
      const replicaDataSource = route.dataSource;
      const schema = ctx.workspaceId ? await this.resolveSchemaOnPrimary(ctx) : CORE_BUSINESS_SCHEMA;
      try {
        const value = await this.observe('replica', () => this.readOnlyTransaction(replicaDataSource, ctx, schema, fn));
        databaseMetrics.recordReplicaRead();
        return value;
      } catch (error) {
        if (!this.replica!.shouldRetryOnPrimary(error)) throw error;
        databaseMetrics.recordReplicaFallback('replica-error');
      }
    } else if (route.reason !== 'not-configured') {
      databaseMetrics.recordReplicaFallback(route.reason);
    }
    return this.observe('primary', () => this.readOnlyTransaction(this.dataSource, ctx, null, fn));
  }

  /**
   * A READ ONLY tenant transaction on `dataSource`. `schema` null = resolve inside (primary), else bind as given.
   * M7: READ ONLY is set by the binding SELECT (ST-02, `set_config('transaction_read_only', 'on', true)`), which is this
   * transaction's first statement, so the transaction is read-only before any read; no separate SET TRANSACTION READ ONLY.
   */
  private readOnlyTransaction<T>(
    dataSource: DataSource,
    ctx: AuthContext,
    schema: string | null,
    fn: (manager: EntityManager, schema: string) => Promise<T>,
  ): Promise<T> {
    return dataSource.transaction((manager) => withBusinessSchemaScope(manager, async () => {
      const bound = await timeStage('tenant_context_setup', async () => {
        // ST-01: a schema known before the bind (resolved and validated on the primary already, or 'core') is folded into
        // the binding SELECT; one resolved here (a workspace, on the primary) needs the GUCs first.
        const known = schema ?? (ctx.workspaceId ? null : CORE_BUSINESS_SCHEMA);
        if (known !== null) {
          bindBusinessSchema(manager, known, ctx.workspaceId); // C2-0: validated and recorded before it reaches set_config
          await this.bindGucs(manager, ctx, { searchPath: businessSearchPath(known), readOnly: true });
          return known;
        }
        await this.bindGucs(manager, ctx, { readOnly: true });
        return this.resolveAndBindWorkspaceSchema(manager, ctx);
      });
      return this.handOut(manager, ctx, (boundManager) => fn(boundManager, bound));
    }));
  }

  /**
   * The trusted workspace schema, resolved on the primary in its own short read-only transaction (same RLS binding).
   * M7: READ ONLY comes from the binding SELECT, the transaction's first statement (as in readOnlyTransaction).
   */
  private resolveSchemaOnPrimary(ctx: AuthContext): Promise<string> {
    return this.dataSource.transaction(async (manager) => {
      await this.bindGucs(manager, ctx, { readOnly: true });
      return this.schemaResolver.resolve(manager, ctx.workspaceId);
    });
  }

  /** Counts timeout-class failures per pool (B5 metrics); the error itself is rethrown untouched. */
  private async observe<T>(pool: DbPoolName, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      databaseMetrics.recordQueryError(pool, error);
      throw error;
    }
  }

  /**
   * P1C: exposes GUC binding alone — no search_path, no new transaction — for a caller that
   * already holds an open transaction's manager and needs ONLY the core RLS identity bound,
   * never a physical workspace schema. `AuthSecuritySnapshotService` is the canonical caller: it
   * must call a pre-auth SECURITY DEFINER function (`resolve_membership_for_session`) BEFORE
   * `ctx` is even fully known, inside the SAME transaction its later reads need to stay
   * consistent with (one coherent snapshot) — `runInTenantContext` can't be used there, since it
   * always requires a complete, already-resolved `ctx` up front and always opens its own fresh
   * transaction. This is a thin public wrapper around the exact same private `bindGucs` every
   * other tenant-context entry point already uses — not a second binding implementation.
   *
   * Every query run against these bound GUCs must schema-qualify its own tables explicitly
   * (`core.xxx`) or use an entity with an explicit `schema: 'core'` option — deliberately no
   * search_path is bound here, since the security snapshot never touches a physical workspace
   * schema by design (HWS routing boundary, P1C §11).
   */
  async bindCoreIdentityGucs(manager: EntityManager, ctx: BindIdentity): Promise<void> {
    await this.bindGucs(manager, ctx);
  }

  /**
   * M2 (SQL-2): for AuthSecuritySnapshotService, inside its own open transaction. Resolves the session's live membership,
   * resets the role transaction-locally (TO-1) and binds the core identity (exactly what bindCoreIdentityGucs binds for that
   * membership: rab.role and rab.actor_type '', no search_path) in ONE statement. `claim` is the token's own user and
   * organisation, a lookup filter only: a membership that disagrees with it binds nothing and returns null, as does an
   * unknown session. Fails closed with TenantSessionRoleError (nothing else runs) when the session still acts as another
   * role after the reset, exactly like every other binder here.
   */
  async resolveMembershipAndBindCoreIdentity(
    manager: EntityManager,
    sid: string,
    claim: { userId: string; organisationId: string },
  ): Promise<SessionMembership | null> {
    const rows = (await manager.query(MEMBERSHIP_BIND_SQL, [sid, claim.userId, claim.organisationId])) as
      | Array<{ user_id: string; organisation_id: string; workspace_id: string | null; cu: string; su: string }>
      | undefined;
    const row = rows?.[0];
    if (!row) return null;
    if (row.cu !== row.su) throw new TenantSessionRoleError(String(row.cu), String(row.su));
    // Belt and braces: the WHERE clause already guarantees this; never return a membership the claim does not name.
    if (row.user_id !== claim.userId || row.organisation_id !== claim.organisationId) return null;
    return { userId: row.user_id, organisationId: row.organisation_id, workspaceId: row.workspace_id ?? null };
  }

  // SET LOCAL (via set_config's third arg = true) is transaction-scoped, so a pooled connection can never leak one
  // request's tenant context into the next. Parameterised, never interpolated — these values reach SQL, and `role`
  // in particular is a client-influenced string. All four in one round trip, not four — this wrapper runs on every
  // tenant-scoped call in the app (guards included), so four separate awaits here means four Neon round trips paid
  // repeatedly per request; a single SELECT with all four set_config() calls in its target list sets the same four
  // values with the same transaction-scoped semantics, in one round trip.
  /**
   * CF-02, database layer: a transaction that runs AS an inspected user (Admin Inspect) is READ ONLY in PostgreSQL. It
   * must be the transaction's first statement. Any INSERT/UPDATE/DELETE then fails with 25006 however it was reached,
   * so read-only no longer depends on every route or service remembering a check.
   */
  private async enforceInspectReadOnly(manager: EntityManager, ctx: AuthContext): Promise<void> {
    if (ctx.inspectedBy) await manager.query('SET TRANSACTION READ ONLY');
  }

  private async bindGucs(manager: EntityManager, ctx: BindIdentity, extras: Omit<BindExtras, 'resetRole'> = {}): Promise<void> {
    // Owner-login pool safety (G-09): a session-level SET ROLE / set_config('role', …, false) left behind by an earlier
    // request on this pooled connection must not carry into this tenant transaction. TO-1 (owner 2026-12-17): the binding
    // SELECT itself resets the role transaction-locally (set_config('role', NULL, true), inside a fenced subquery; allowed
    // in READ ONLY transactions, never DISCARD ALL), then returns current_user / session_user, and the transaction fails
    // closed if they differ. Layer 1 (RESET ROLE on every pool checkout) is unchanged and cleans the connection itself.
    // Reset the optional read-only roster capability and the org-admin Assigned Staff scope (VenueManagerService) on every
    // transaction; only the service method that needs one binds it, after this.
    // T-1: when the schema is already known (ST-01) search_path is set in this same SELECT, and when the caller asked for a
    // read-only transaction (ST-02) so is transaction_read_only; both transaction-local, like the identity GUCs.
    // The search_path value is a bound parameter, which stops SQL injection but NOT a comma-separated list ('a, core' would
    // be two schemas). C2-0: every caller now passes it through businessSearchPath(), which refuses anything but 'core' or
    // `workspace_` + 32 lowercase hex (and returns '' under the test-only trap); provenance is still decided where it comes
    // from, and only there:
    //   - the literal constant 'core' in the callers above; or
    //   - a schema returned by SchemaResolverService.resolve(): `workspaceSchemaName()` (`workspace_` + 32 lowercase hex, from
    //     a UUID) plus an exact match with the registry row, and, for a cached value, the same exact-name comparison (ST-07).
    // Never pass anything else here (no request field, header, claim or other string).
    const identity = await runBindStatement((sql, params) => manager.query(sql, params), ctx, { ...extras, resetRole: true });
    if (!identity || identity.cu !== identity.su) throw new TenantSessionRoleError(String(identity?.cu), String(identity?.su));
  }

  /**
   * C2-1: the callback gets the SCHEMA-BOUND manager for the schema C2-0 just recorded (and validated: 'core' or exactly the
   * canonical name of ctx.workspaceId) on `manager` — the real schema, never the trap's ''. businessTables() is recorded on
   * the bound manager too, for the callback only; nested transactions get the same manager (queryRunner.manager).
   */
  private async handOut<T>(manager: EntityManager, ctx: Pick<AuthContext, 'workspaceId'>, run: (bound: EntityManager) => Promise<T>): Promise<T> {
    // Fail closed: every binder path records the schema before it reaches here. (bindEntityManagerToSchema itself refuses a
    // manager outside an open transaction.)
    const schema = peekBusinessSchema(manager);
    if (schema === undefined) throw new BusinessTablesError('unbound');
    const bound = await bindEntityManagerToSchema(manager, schema);
    return withBusinessSchema(bound, schema, ctx.workspaceId, () => run(bound));
  }

  /**
   * Resolves the workspace's trusted schema (SchemaResolverService, fail closed), records it for businessTables(manager) and
   * binds search_path to it — or to '' under the test-only trap (business-tables.ts).
   *
   * M5 (SQL-5): when the registry is read (routing cache off or missed), that same statement sets search_path. Its value is
   * businessSearchPath() of the name DERIVED from the server-side workspace id (workspaceSchemaName: `workspace_` + 32 hex;
   * businessSearchPath refuses anything else before the statement runs), and the resolver only succeeds when the registry
   * row names exactly that schema. Any failed check still throws before the callback runs, and the transaction rolls back
   * (search_path is transaction-local). Another tenant's workspace still returns no row, so nothing is set and the answer is
   * 'registry-missing' (404). On a routing-cache hit the registry is not read and search_path is its own statement, as before.
   * C2-0: bindBusinessSchema validates the schema ('core' or exactly the canonical name of ctx.workspaceId) before the
   * separate statement; in the folded case the value was validated by businessSearchPath before the read, and is the canonical
   * name by construction. The enclosing withBusinessSchemaScope puts the entry binding back when the callback settles.
   */
  private async resolveAndBindWorkspaceSchema(manager: EntityManager, ctx: Pick<AuthContext, 'workspaceId'>): Promise<string> {
    const folded: RegistryReadWithSearchPath = {
      used: false,
      // Called by resolve() only after it accepted the workspace id; the path is derived and validated before the statement.
      read: async (m, workspaceId) => (await m.query(REGISTRY_READ_WITH_SEARCH_PATH_SQL, [workspaceId, businessSearchPath(workspaceSchemaName(workspaceId))])) as RoutingRow[],
    };
    const schema = await this.schemaResolver.resolve(manager, ctx.workspaceId, folded);
    bindBusinessSchema(manager, schema, ctx.workspaceId);
    if (!folded.used) await manager.query(SEARCH_PATH_SQL, [businessSearchPath(schema)]);
    return schema;
  }
}
