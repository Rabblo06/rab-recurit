import { Injectable, Logger } from '@nestjs/common';

import { EnvironmentService } from '../environment/environment.service';
import { CoreEntityCacheService } from './core-entity-cache.service';

/**
 * Redis checkpoint — Workspace Metadata Cache. Twenty CRM's `WorkspaceCacheService` caches a
 * workspace's own metadata (object/field definitions, feature flags) scoped to that workspace;
 * this codebase's closest real equivalent is `SchemaResolverService.resolve()`'s own result — the
 * physical schema name and version a workspace routes to, re-derived from
 * `core.workspace_schema_registry` on every single HWS-mode request via `TenantContextService`.
 *
 * NON-AUTHORITATIVE, exactly as required: this cache is consulted ONLY from inside
 * `SchemaResolverService.resolve()`, strictly AFTER the caller has already bound its own
 * organisation/session context (`TenantContextService.bindGucs` runs first, unconditionally, cache
 * hit or miss) — it never decides whether a caller may access a workspace, only which already-
 * authorised schema name to route to. It caches ONLY the successful, `READY` outcome; every
 * failure path (`missing-context`, `registry-missing`, `name-mismatch`, `not-ready`,
 * `unsupported-version`) is untouched by this cache and always re-evaluated against Postgres —
 * a cache HIT can therefore never let a request route to a workspace that isn't (or is no longer)
 * actually ready. Workspace suspension/deletion does not change this analysis: confirmed by direct
 * investigation (cache safety review, Phase 0B) that no code path currently changes
 * `manager_workspace.status`, and — independently of whether one ever does — the actual
 * "is this session currently allowed to use this workspace" decision is enforced entirely by
 * `core.resolve_membership_for_session`/`resolve_membership_for_user`, called live against
 * Postgres on every single request with no cache of its own (`AuthSecuritySnapshotService.build()`, through
 * `TenantContextService.resolveMembershipAndBindCoreIdentity()`), structurally outside and before this cache is ever consulted. A workspace
 * this cache still happily routes schema queries for is not the same thing as a workspace a given
 * session is still allowed to reach — those are two different questions, and only the second one
 * is a security decision; this cache only ever answers the first.
 *
 * MECHANISM (cache safety review, Phase 0B — changed from this file's original plain `SET`/`DEL`):
 * delegates to `CoreEntityCacheService`'s shared epoch-keyed mechanism (kind
 * `'workspace_schema_resolution'`), not a bespoke `SET`/`DEL` pair. The original plain-`DEL`
 * design had exactly the classic cache-aside race the epoch design exists to close: a reader
 * holding a Postgres snapshot taken BEFORE a (hypothetical future) re-provisioning write could
 * still be mid-flight when that write's `DEL` ran, and then write its OWN now-stale value back
 * into Redis immediately after — with nothing left to ever invalidate it again before its TTL.
 * Sharing the epoch mechanism closes that race the same way it's closed for every other cached
 * kind (see `CoreEntityCacheService`'s own top doc comment for the full argument), for free.
 * `isEnabled()` stays this service's OWN, independently-toggleable flag
 * (`WORKSPACE_METADATA_CACHE_ENABLED`) — passed explicitly into the shared mechanism rather than
 * relying on `CoreEntityCacheService`'s own `CORE_ENTITY_CACHE_ENABLED` flag, which must remain
 * free to be on or off independently of this one.
 *
 * INVALIDATION CALLERS (C2, owner decision TO-5: "add the clearing now"; the flag stays OFF). Every state change that can make
 * a cached READY resolution wrong clears it AFTER its own commit, awaited (so the very next request on every replica reads
 * the new state), best effort (a Redis failure is logged and never fails the state change):
 *   - upgrade-step block / unblock and the HWS cutover (block, lift, activation): the migrate-on-start child, which has no
 *     Nest container, bumps EVERY `entitycache` epoch (`bumpEntityCacheAfterUpgrade` in migrate-on-start.ts, the cutover's
 *     `flushBlockCache`), which includes this kind; while a block is in force or changed, a failed bump refuses to serve
 *     (WorkspaceBlockCacheError, exit 68) instead of risking a stale route;
 *   - provisioning READY / FAILED: `invalidate(workspaceId)` (WorkspaceProvisioningService);
 *   - organisation suspension: `invalidateAll()` (OrganisationSuspensionService), the routing epoch below, because the
 *     workspaces of an organisation cannot be listed without a new SQL statement;
 *   - a cached value this code would not route (ST-07, the module floors): `invalidate(workspaceId)` (SchemaResolverService).
 * The routing epoch (`workspace_schema_map:all`) is a global epoch, the same idea as WorkspaceHostResolverService's
 * `workspace_host_map`, but stamped INTO the cached value rather than folded into the key: a value whose stamp is not the
 * current routing epoch is dropped and decided from Postgres again. The per-workspace key (and so `invalidate()`, the
 * deploy-time flush and every existing probe) is unchanged, and an unreadable routing epoch only ever causes a re-read,
 * never a stale hit (fail closed): since the D-3 review (LOW-1) an unreadable routing epoch or kind epoch bypasses the cache
 * entirely (no cached read, no write-back; CoreEntityCacheService.readEpoch returns null instead of '0'). It costs one more Redis GET per lookup while the flag is ON; with the flag OFF nothing
 * here touches Redis.
 */
export interface CachedResolvedSchema {
  schemaName: string;
  schemaVersion: number;
  /**
   * Phase B: the registry's `module_version` at fetch time. Optional in the type because a value written by an older
   * image lacks it; SchemaResolverService refetches from Postgres when it is missing or below its floor.
   */
  moduleVersion?: number;
  /**
   * D-3 review LOW-2: the registry row's `organisation_id` at fetch time. The cache key is the workspace id alone, so
   * SchemaResolverService compares this with the caller's bound organisation on every hit and refuses a mismatch
   * ('registry-missing', 404) exactly as the FORCE-RLS registry read would. Optional in the type because a value written by
   * an older image lacks it; such a value is dropped and decided from Postgres.
   */
  organisationId?: string;
}

/** What is stored in Redis: the resolution plus the routing epoch current when it was read from Postgres. Never returned. */
interface StampedResolvedSchema extends CachedResolvedSchema {
  routingEpoch?: string;
}

/** The global routing epoch (`crewflow:{env}:entitycache:workspace_schema_map:all:epoch`). */
export const WORKSPACE_ROUTING_EPOCH_KIND = 'workspace_schema_map' as const;
export const WORKSPACE_ROUTING_EPOCH_ID = 'all';

@Injectable()
export class WorkspaceMetadataCacheService {
  private readonly logger = new Logger(WorkspaceMetadataCacheService.name);

  constructor(
    private readonly env: EnvironmentService,
    private readonly coreEntityCache: CoreEntityCacheService,
  ) {}

  isEnabled(): boolean {
    return this.env.get('WORKSPACE_METADATA_CACHE_ENABLED');
  }

  /**
   * Read-through, exactly like `CoreEntityCacheService.getOrFetch` — `fetch` runs on a MISS and is
   * expected to throw (never return a sentinel) for every non-`READY` outcome; `resolve()`'s own
   * `WorkspaceRoutingError` propagates through this method completely unchanged, and is never
   * itself cached (`getOrFetch` only ever caches a value `fetch` actually returned).
   *
   * C2: a cached value stamped with another routing epoch (an organisation was suspended since, or the value predates the
   * stamp) is never returned: the entry is dropped and the value is read from Postgres. If the drop itself fails (Redis),
   * the Postgres answer is returned uncached.
   */
  async resolveSchema(workspaceId: string, fetch: () => Promise<CachedResolvedSchema>): Promise<CachedResolvedSchema> {
    const enabled = this.isEnabled();
    // Flag off: Postgres only, no Redis call at all (byte-for-byte the uncached path).
    if (!enabled) return this.unstamped(await this.coreEntityCache.getOrFetch('workspace_schema_resolution', workspaceId, fetch, false));
    const routingEpoch = await this.coreEntityCache.currentEpochOrNull(WORKSPACE_ROUTING_EPOCH_KIND, WORKSPACE_ROUTING_EPOCH_ID, enabled);
    // D-3 review LOW-1: an unreadable routing epoch means no cached value can be trusted: Postgres only, nothing written.
    if (routingEpoch === null) return fetch();
    const stamped = async (): Promise<StampedResolvedSchema> => ({ ...(await fetch()), routingEpoch });
    let result = await this.coreEntityCache.getOrFetch<StampedResolvedSchema>('workspace_schema_resolution', workspaceId, stamped, enabled);
    if (result !== null && result.routingEpoch !== routingEpoch) {
      await this.invalidate(workspaceId);
      result = await this.coreEntityCache.getOrFetch<StampedResolvedSchema>('workspace_schema_resolution', workspaceId, stamped, enabled);
      if (result !== null && result.routingEpoch !== routingEpoch) result = await stamped();
    }
    return this.unstamped(result);
  }

  /** Strips the routing stamp; a null would only mean fetch() broke its contract (it throws on every failure path). */
  private unstamped(result: StampedResolvedSchema | null): CachedResolvedSchema {
    // fetch() here never legitimately returns null (it throws instead on every failure path), so a
    // null result would only mean fetch() itself returned null in violation of its own contract —
    // surfacing that loudly is safer than silently asserting past it.
    if (result === null) throw new Error('WorkspaceMetadataCacheService.resolveSchema: fetch() returned null, which violates its contract.');
    const { routingEpoch: _routingEpoch, ...resolved } = result;
    return resolved;
  }

  /**
   * Drops this workspace's cached resolution. Call AFTER the write that changed its routing commits. Best-effort, never
   * throws (the shared mechanism retries the INCR and logs a failure); a no-op with the flag off.
   */
  async invalidate(workspaceId: string): Promise<void> {
    try {
      await this.coreEntityCache.invalidate('workspace_schema_resolution', workspaceId, this.isEnabled());
    } catch (error) {
      this.logger.warn(`workspace routing cache invalidation failed for ${workspaceId}: ${(error as Error)?.name ?? 'Error'}`);
    }
  }

  /**
   * C2: drops EVERY workspace's cached resolution at once (organisation suspension), by bumping the routing epoch every
   * cached value is stamped with. Call AFTER the commit. Best-effort, never throws; a no-op with the flag off.
   */
  async invalidateAll(): Promise<void> {
    try {
      await this.coreEntityCache.invalidate(WORKSPACE_ROUTING_EPOCH_KIND, WORKSPACE_ROUTING_EPOCH_ID, this.isEnabled());
    } catch (error) {
      this.logger.warn(`workspace routing cache invalidation (all workspaces) failed: ${(error as Error)?.name ?? 'Error'}`);
    }
  }
}
