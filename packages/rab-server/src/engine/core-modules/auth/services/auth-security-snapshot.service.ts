import { UserStatusType } from '@rab/shared';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import type { AuthSecuritySnapshot } from '../../tenant/auth-context.interface';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { repeatableReadTransaction } from '../../../../database/postgres/repeatable-read-transaction';
import { AuthContextCacheService } from './auth-context-cache.service';
import { SecurityVersionService } from './security-version.service';
import { LAST_SEEN_BUMP_THRESHOLD, SessionLivenessFlags, SessionValidityService } from './session-validity.service';
import { idleOverrideMsFor } from '../session-policy';
import { timeStage } from '../../../observability/request-context';
import { sessionCacheEpoch } from '../../session-snapshot-cache/session-cache-reconnect-clear';

export type { AuthSecuritySnapshot };

/**
 * P1C (FULL-ARCHITECTURE-UPGRADE-PLAN.md — P1 program): ONE canonical, request-local,
 * authoritative PostgreSQL security snapshot — the consolidation of what was previously seven
 * separate `runInTenantContext` transactions chained through `JwtAuthGuard` (session validity,
 * role resolution, platform-admin, active-account, must-reset-password, maintenance-mode) plus
 * `PermissionGuard`'s own per-route transaction, each re-paying its own `bindGucs`/
 * `bindSearchPath` overhead for the exact same identity within the exact same request.
 *
 * Reuses, never reimplements:
 *   - `core.resolve_membership_for_session` (the existing, unmodified SECURITY DEFINER
 *     function `WorkspaceResolverService` already called) — live workspace/org/user resolution,
 *     never from the JWT claim or `user_session.workspace_id` alone.
 *   - `SessionValidityService.assertActive` (the existing, unmodified P1B/P1B.1 service) — same
 *     family-liveness check, same `UserSession` revocation/cutover semantics, same bounded
 *     5-minute `last_seen_at` bump. Called with THIS transaction's own manager, not a fresh one.
 *     Layer 1 (2026-12-17, M3): its liveness flags are read in the security statement itself and decided by
 *     `SessionValidityService.assertLivenessFlags` (the same decision assertActive makes); assertActive itself then runs
 *     only when the bump is due and the request is not background traffic.
 *   - `TenantContextService.resolveMembershipAndBindCoreIdentity` (layer 1, M2): the membership function, the
 *     transaction-local role reset (TO-1) and the core identity bind in one statement, defined next to every other
 *     binding statement in tenant-context.service.ts — not a second tenant-context implementation.
 *
 * AUTHORIZATION LINEARIZATION POINT (P1C §9): this transaction's `REPEATABLE READ` snapshot,
 * acquired at its first statement, IS the point in time this request's authorization decision is
 * considered to have observed authoritative state. A revocation (session, role, permission,
 * membership) that COMMITTED before this snapshot's first statement is always observed here
 * (fail-closed). A revocation that commits AFTER this snapshot was acquired is NOT retroactively
 * visible to an already-in-progress request holding this snapshot — that request completes under
 * the state it already captured, and the VERY NEXT request (a fresh snapshot) observes the new
 * state immediately. This is not a "time travel" revocation guarantee; it is the explicit,
 * deliberately narrow boundary P1D's future security-version-vector work is designed to build on.
 *
 * ONE short-lived `REPEATABLE READ` transaction (not the global default) — every statement inside
 * sees the SAME consistent point-in-time snapshot, so "session live" + "roles" + "platform-admin"
 * + "effective permissions" can never observably disagree about when they were each true, which a
 * sequence of separate READ-COMMITTED transactions (the previous design) could never guarantee.
 * `REPEATABLE READ` can raise a `40001` serialization failure on the `last_seen_at` bump UPDATE
 * under genuine same-row concurrent writers (two requests for the same session landing at nearly
 * the same instant) — retried a bounded number of times below; this is the standard, documented
 * Postgres pattern for this isolation level, not a new correctness risk.
 *
 * Request-local ONLY: built once per request by `JwtAuthGuard`, attached to `request.authContext
 * .security`, read (never recomputed, never DB-queried again) by every later guard in the SAME
 * request (`ActiveAccountGuard`, `MustResetPasswordGuard`, `MaintenanceModeGuard`,
 * `PermissionGuard`). Never stored globally, in a module singleton, or across requests — that
 * would be a cache, which P1C is explicitly scoped to NOT introduce (Redis or otherwise).
 */
interface SecurityRow {
  status: UserStatusType;
  must_reset_password: boolean;
  roles: string[] | null;
  is_platform_admin: boolean;
  maintenance_enabled: boolean;
  organisation_suspended: boolean;
  effective_permissions: string[] | null;
}

/** M3: the security row plus the session-liveness flags and whether the `last_seen_at` bump is due, from ONE statement. */
interface SecurityAndLivenessRow extends SecurityRow, SessionLivenessFlags {
  bump_due: boolean;
  /** S6-1 (owner H47 Y9): PostgreSQL's own clock and the session's deadlines, read only to bound a session-snapshot cache TTL. */
  db_now: Date | string | null;
  idle_expires_at: Date | string | null;
  absolute_expires_at: Date | string | null;
}

/**
 * S6-1 (recruit §7, owner H47 Y9): the session's deadlines and PostgreSQL's `now()`, from the same statement and snapshot as
 * the security row. Used only to bound the session-snapshot cache entry's TTL by DATABASE time (never the app clock); never
 * to decide liveness (the flags above decide that, unchanged). Null when the statement did not run (an AUTH_CONTEXT_CACHE hit)
 * or a deadline is missing (a pre-P2.2 row, or no session row): the entry is then not cached.
 */
export interface SessionDeadlines {
  dbNowMs: number;
  idleExpiresAtMs: number;
  absoluteExpiresAtMs: number;
}

function toMs(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function deadlinesOf(row: SecurityAndLivenessRow): SessionDeadlines | null {
  const dbNowMs = toMs(row.db_now);
  const idleExpiresAtMs = toMs(row.idle_expires_at);
  const absoluteExpiresAtMs = toMs(row.absolute_expires_at);
  if (dbNowMs === null || idleExpiresAtMs === null || absoluteExpiresAtMs === null) return null;
  return { dbNowMs, idleExpiresAtMs, absoluteExpiresAtMs };
}

const MAX_SERIALIZATION_RETRIES = 3;

@Injectable()
export class AuthSecuritySnapshotService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tenantContext: TenantContextService,
    private readonly sessionValidity: SessionValidityService,
    private readonly securityVersion: SecurityVersionService,
    private readonly authContextCache: AuthContextCacheService,
  ) {}

  /**
   * `sid`/`sub`/`org` are the JWT's own already-cryptographically-verified claims — used here
   * purely as bounded LOOKUP INPUTS (P1C §7), never as live authority. Every field on the returned
   * snapshot comes from this one PostgreSQL transaction; the JWT claims are only ever compared
   * against the resolved row (`sub`/`org` must agree), never substituted for it.
   *
   * Returns `null` when the session cannot be resolved at all (unknown/foreign `sid`, or the
   * resolved family's own user/org disagrees with what the token claims) — the caller (JwtAuthGuard)
   * treats that identically to today's existing failure path: a 401, fail closed.
   *
   * Throws whatever `SessionValidityService.assertActive` throws (always `UnauthorizedException`)
   * when the session itself is not currently active — propagated unchanged, exactly as today.
   */
  async build(params: { sid: string; sub: string; org: string; webSessionTokenHash?: string | null; background?: boolean }): Promise<AuthSecuritySnapshot | null> {
    return (await this.buildReportingDeadlines(params, { useAuthContextCache: true })).snapshot;
  }

  /**
   * `build`, plus the S6-1 deadlines read by the same statement (recruit §7: the session-snapshot cache's TTL). Same
   * transaction, same statements, same decisions; the deadlines are only reported, never used to allow anything.
   *
   * L2: this path never reads or fills the AUTH_CONTEXT cache. The guard calls it only while the session-snapshot cache is
   * active (jwt-auth.guard.ts), and that cache needs the deadlines the full PostgreSQL statement reads: an AUTH_CONTEXT hit
   * reports none, so the session-snapshot cache never filled and its S6-2 re-check never ran (#636 review M-1 (3)). The two
   * caches are therefore never stacked: the session-snapshot cache is the one in front when it is active.
   */
  async buildWithDeadlines(params: {
    sid: string;
    sub: string;
    org: string;
    webSessionTokenHash?: string | null;
    background?: boolean;
  }): Promise<{ snapshot: AuthSecuritySnapshot | null; deadlines: SessionDeadlines | null }> {
    return this.buildReportingDeadlines(params, { useAuthContextCache: false });
  }

  private async buildReportingDeadlines(
    params: { sid: string; sub: string; org: string; webSessionTokenHash?: string | null; background?: boolean },
    options: { useAuthContextCache: boolean },
  ): Promise<{ snapshot: AuthSecuritySnapshot | null; deadlines: SessionDeadlines | null }> {
    let deadlines: SessionDeadlines | null = null;
    const snapshot = await this.withSerializationRetry(() => {
      deadlines = null;
      return this.buildOnce(params, (d) => (deadlines = d), options);
    });
    return { snapshot, deadlines };
  }

  private async buildOnce(
    params: { sid: string; sub: string; org: string; webSessionTokenHash?: string | null; background?: boolean },
    reportDeadlines: (deadlines: SessionDeadlines | null) => void,
    options: { useAuthContextCache: boolean },
  ): Promise<AuthSecuritySnapshot | null> {
    return (
      // M4 (SQL-4): the same REPEATABLE READ transaction, opened with ONE statement.
      repeatableReadTransaction(this.dataSource, async (manager) => {
        // M2 (SQL-2): membership resolution, the transaction-local role reset (TO-1) and the core identity bind in ONE
        // statement. Same function, same snapshot; the token's sub/org are only a filter (a disagreeing membership binds
        // nothing and comes back as null → 401, exactly as before). Binds what bindCoreIdentityGucs bound (role '').
        const resolved = await timeStage('security_membership', () =>
          this.tenantContext.resolveMembershipAndBindCoreIdentity(manager, params.sid, { userId: params.sub, organisationId: params.org }),
        );
        if (!resolved || resolved.userId !== params.sub || resolved.organisationId !== params.org) {
          return null;
        }

        // P2.2 — roles/isPlatformAdmin are resolved BEFORE the session-liveness check now (moved
        // up from after it), specifically so the idle-timeout policy's privileged override (owner
        // correction, overnight P2/P3 mandate: "a platform administrator must receive the stricter
        // 30-minute inactivity policy regardless of... application target") can use THIS request's
        // own freshly-resolved role data, never a value frozen at session creation — see
        // `isPrivilegedIdleClass()`'s own doc comment in session-policy.ts. The one cost of this
        // reordering: an already-dead session now also pays for a cache lookup (or `loadSecurityAndLivenessRow`
        // on a cache miss) before being rejected, where it previously failed fast — accepted
        // deliberately, since correctness here matters more than that one rare-path cost.
        //
        // P1E: entirely skipped when AUTH_CONTEXT_CACHE_ENABLED is false (the emergency off) — the
        // disabled path below is byte-for-byte what P1C already shipped, with zero added queries,
        // never just a no-op cache lookup bolted onto the same cost. `cacheKey` stays null, `get`
        // is never called, and the single `loadSecurityAndLivenessRow` below is unchanged.
        let cacheKey: string | null = null;
        let cachedSnapshot: Omit<AuthSecuritySnapshot, 'userId' | 'organisationId' | 'workspaceId'> | null = null;
        // Review of #643 (Low 3): the H153 reconnect generation, captured BEFORE readVector; it is part of the key, and get /
        // set refuse once it has moved (a reconnect since), so no pre-outage entry is read and no straddling fill is stored.
        let reconnectEpoch = 0;
        if (options.useAuthContextCache && this.authContextCache.isEnabled()) {
          reconnectEpoch = sessionCacheEpoch();
          const versions = await timeStage('security_versions', () =>
            this.securityVersion.readVector(manager, {
              sessionId: params.sid,
              userId: resolved.userId,
              organisationId: resolved.organisationId,
              workspaceId: resolved.workspaceId,
            }),
          );
          cacheKey = this.authContextCache.buildKey({
            sid: params.sid,
            organisationId: resolved.organisationId,
            workspaceId: resolved.workspaceId,
            versions,
            reconnectEpoch,
          });
          const cached = await timeStage('security_cache_get', () => this.authContextCache.get(cacheKey!, reconnectEpoch));
          if (cached) {
            cachedSnapshot = {
              accountStatus: cached.accountStatus,
              mustResetPassword: cached.mustResetPassword,
              roles: cached.roles,
              isPlatformAdmin: cached.isPlatformAdmin,
              maintenanceModeEnabled: cached.maintenanceModeEnabled,
              organisationSuspended: cached.organisationSuspended,
              effectivePermissions: new Set(cached.effectivePermissions),
            };
          }
        }

        // M3 (SQL-3): with no cached snapshot, the security row and the session-liveness flags come from ONE statement
        // (same snapshot). The flags are decided by SessionValidityService.assertLivenessFlags, the same decision
        // assertActive makes, on every request.
        let bumpDue = true;
        let security: Omit<AuthSecuritySnapshot, 'userId' | 'organisationId' | 'workspaceId'>;
        if (cachedSnapshot) {
          security = cachedSnapshot;
        } else {
          const row = await timeStage('security_roles_permissions', () =>
            this.loadSecurityAndLivenessRow(manager, resolved.userId, resolved.organisationId, params.sid, params.webSessionTokenHash ?? null),
          );
          this.sessionValidity.assertLivenessFlags(row);
          bumpDue = row.bump_due === true;
          reportDeadlines(deadlinesOf(row));
          security = {
            accountStatus: row.status,
            mustResetPassword: row.must_reset_password,
            roles: row.roles ?? [],
            isPlatformAdmin: row.is_platform_admin,
            maintenanceModeEnabled: row.maintenance_enabled,
            organisationSuspended: row.organisation_suspended,
            effectivePermissions: new Set(row.effective_permissions ?? []),
          };
        }

        // Reused, unmodified family-liveness/UserSession-revocation/cutover/last_seen logic — same
        // as every other caller of this service — PLUS the idle-timeout privileged override,
        // computed from the roles/isPlatformAdmin just resolved above. Throws UnauthorizedException
        // on failure; propagated as-is, never caught/reinterpreted here.
        // M3: after the merged statement this runs only when it can change something: the `last_seen_at` bump is due (last
        // seen more than LAST_SEEN_BUMP_THRESHOLD ago, not revoked) and the request is not background traffic (CF-20: a
        // background request never bumps). It then re-checks and bumps exactly as before. With a cached snapshot (the
        // AUTH_CONTEXT_CACHE path) it always runs, as before.
        if (cachedSnapshot || (bumpDue && params.background !== true)) {
          await timeStage('security_session', () =>
            this.sessionValidity.assertActive(manager, {
              userId: resolved.userId,
              organisationId: resolved.organisationId,
              sid: params.sid,
              idleOverrideMs: idleOverrideMsFor(security.roles, security.isPlatformAdmin),
              webSessionTokenHash: params.webSessionTokenHash ?? null,
              background: params.background === true,
            }),
          );
        }

        if (cacheKey && !cachedSnapshot) {
          // Fire-and-forget from the caller's point of view (awaited here only so the write
          // completes before this transaction commits and the manager becomes unusable — `set()`
          // itself never throws and never blocks on a slow/unreachable Redis beyond its own
          // bounded client timeout, see AuthCacheRedisClientProvider).
          await timeStage('security_cache_set', () =>
            this.authContextCache.set(cacheKey!, {
              accountStatus: security.accountStatus,
              mustResetPassword: security.mustResetPassword,
              roles: security.roles,
              isPlatformAdmin: security.isPlatformAdmin,
              maintenanceModeEnabled: security.maintenanceModeEnabled,
              organisationSuspended: security.organisationSuspended,
              effectivePermissions: [...security.effectivePermissions],
            }, { userId: resolved.userId, organisationId: resolved.organisationId, sessionId: params.sid }, reconnectEpoch),
          );
        }

        return {
          userId: resolved.userId,
          organisationId: resolved.organisationId,
          workspaceId: resolved.workspaceId,
          ...security,
        } satisfies AuthSecuritySnapshot;
      })
    );
  }

  /**
   * ONE statement for every remaining security input: account status/must-reset (`core."user"`),
   * roles (`core.user_role`/`core.role`), platform-admin (the existing, unmodified
   * `core.is_active_platform_admin` SECURITY DEFINER function), maintenance mode
   * (`core.platform_config`), and effective permissions (`core.effective_permission_keys`, §76a: the
   * one definition `PermissionsService` also calls — role grants, the CEO role's role-wide categories,
   * per-user overrides — so the guard and the service can never disagree).
   *
   * M3 (SQL-3): plus the session-liveness flags SessionValidityService.assertActive reads (same definitions: a live,
   * unexpired refresh-token family for this user AND organisation; the `core.user_session` row's existence, revocation,
   * idle expiry and, for a cookie, its token hash, F-06) and `bump_due` (the row is not revoked and was last seen more
   * than LAST_SEEN_BUMP_THRESHOLD ago, the bump UPDATE's own condition). Read only: the bump stays assertActive's UPDATE.
   *
   * CTEs purely for readability — this is one SQL statement, not several round trips. Kept as a
   * single query deliberately (P1C §8: "do not create an unreadable giant query simply to reach
   * '1 SQL' — correctness and maintainability outrank an artificial statement-count target"); each
   * named CTE below is independently as simple as the single-purpose query it replaces.
   */
  private async loadSecurityAndLivenessRow(
    manager: EntityManager,
    userId: string,
    organisationId: string,
    sid: string,
    webSessionTokenHash: string | null,
  ): Promise<SecurityAndLivenessRow> {
    const [row] = await manager.query<SecurityAndLivenessRow[]>(
      // sql-injection-reviewed: the only interpolation is LAST_SEEN_BUMP_THRESHOLD, a code constant (session-validity.service.ts); every value is a bound $n parameter.
      `WITH user_row AS (
         -- Owner 0g: a soft-deleted account has no security row (status NULL → 401 below), whatever its status column says.
         SELECT status, must_reset_password FROM core."user" WHERE id = $1 AND deleted_at IS NULL LIMIT 1
       ),
       role_keys AS (
         SELECT array_agg(DISTINCT r.key) AS keys
           FROM core.user_role ur
           JOIN core.role r ON r.id = ur.role_id
          WHERE ur.user_id = $1
       ),
       platform_admin AS (
         SELECT core.is_active_platform_admin($1) AS is_admin
       ),
       maintenance AS (
         SELECT maintenance_mode_enabled FROM core.platform_config WHERE organisation_id = $2
       ),
       org_suspension AS (
         SELECT suspended_at FROM core.organisation WHERE id = $2
       ),
       effective AS (
         -- §76a: THE single definition (core.effective_permission_keys, SECURITY INVOKER: this transaction's RLS applies):
         -- role grants visible under RLS (G5) plus the CEO role's role-wide category keys, minus revokes (a revoke in a
         -- category also switches that category's role-wide expansion off), plus grants.
         SELECT array_agg(k) AS keys FROM core.effective_permission_keys($1) AS k
       ),
       live AS (
         SELECT 1 FROM core.refresh_token
          WHERE family_id = $3
            AND user_id = $1
            AND organisation_id = $2
            AND revoked_at IS NULL
            AND family_expires_at > now()
          LIMIT 1
       ),
       session_row AS (
         SELECT revoked_at, idle_expires_at, last_seen_at, web_session_token_hash, absolute_expires_at FROM core.user_session WHERE id = $3 LIMIT 1
       )
       SELECT
         (SELECT status FROM user_row) AS status,
         COALESCE((SELECT must_reset_password FROM user_row), false) AS must_reset_password,
         (SELECT keys FROM role_keys) AS roles,
         COALESCE((SELECT is_admin FROM platform_admin), false) AS is_platform_admin,
         COALESCE((SELECT maintenance_mode_enabled FROM maintenance), false) AS maintenance_enabled,
         (SELECT suspended_at FROM org_suspension) IS NOT NULL AS organisation_suspended,
         (SELECT keys FROM effective) AS effective_permissions,
         EXISTS (SELECT 1 FROM live) AS live,
         EXISTS (SELECT 1 FROM session_row) AS session_exists,
         EXISTS (SELECT 1 FROM session_row WHERE revoked_at IS NOT NULL) AS session_revoked,
         EXISTS (SELECT 1 FROM session_row WHERE idle_expires_at IS NOT NULL AND idle_expires_at <= now()) AS idle_expired,
         ($4::text IS NOT NULL AND NOT EXISTS (SELECT 1 FROM session_row WHERE web_session_token_hash = $4::text)) AS credential_mismatch,
         EXISTS (SELECT 1 FROM session_row WHERE revoked_at IS NULL AND last_seen_at < now() - interval '${LAST_SEEN_BUMP_THRESHOLD}') AS bump_due,
         now() AS db_now,
         (SELECT idle_expires_at FROM session_row) AS idle_expires_at,
         (SELECT absolute_expires_at FROM session_row) AS absolute_expires_at`,
      [userId, organisationId, sid, webSessionTokenHash],
    );
    if (!row || row.status === undefined || row.status === null) {
      // The user row vanished between session resolution and here within the SAME snapshot —
      // structurally shouldn't happen (FK CASCADE would have already torn down the session too),
      // but fail closed rather than return a snapshot with no account status at all.
      throw new UnauthorizedException('Please sign in again.');
    }
    return row;
  }

  /**
   * `REPEATABLE READ`'s documented failure mode: a concurrent, already-committed write to a row
   * this transaction also tries to write (the `last_seen_at` bump, via `assertActive`) raises
   * SQLSTATE 40001. Retried a bounded number of times, same as Postgres's own recommended pattern
   * for this isolation level — never silently swallowed, never retried unboundedly.
   */
  private async withSerializationRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_SERIALIZATION_RETRIES; attempt++) {
      try {
        return await fn();
      } catch (error) {
        lastError = error;
        if ((error as { code?: string })?.code !== '40001') throw error;
      }
    }
    throw lastError;
  }
}
