import { Injectable, Logger } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION } from '../../../database/typeorm/workspace-schema/workspace-schema-modules';
import { codeWorkspaceStructureLevel } from '../upgrade/workspace-structure-level';
import { CUTOVER_ROUTING_COLUMNS_SQL, cutoverCopyRefused, cutoverStateRefused } from '../upgrade/hws-cutover-routing';
import { isUpgradeBlocked } from '../upgrade/workspace-upgrade-block';
import { CachedResolvedSchema, WorkspaceMetadataCacheService } from '../entity-cache/workspace-metadata-cache.service';
import { workspaceSchemaName } from './workspace-schema-name';

// The canonical builder lives in a pure module (review A-2) so the HwsCutover command can import it too; re-exported here.
export { WORKSPACE_SCHEMA_PREFIX, workspaceSchemaName } from './workspace-schema-name';

/** Schema versions this runtime knows how to route to. Raise deliberately when a new template version ships. */
export const SUPPORTED_WORKSPACE_SCHEMA_VERSIONS: ReadonlySet<number> = new Set([1]);

/**
 * Fail-closed routing error. The message is a fixed, non-sensitive code; no schema name, id or row content is included.
 *
 * 'incompatible-module' (Phase B schema compatibility): the workspace is READY but its `module_version` is below
 * MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION — this code would query columns/tables that schema does not have. It is an
 * availability fault, not authorisation: AllExceptionsFilter maps it to 503 (every other code stays 404).
 */
export class WorkspaceRoutingError extends Error {
  constructor(readonly code: 'missing-context' | 'registry-missing' | 'name-mismatch' | 'not-ready' | 'unsupported-version' | 'incompatible-module' | 'upgrading') {
    super('Workspace routing refused.');
    this.name = 'WorkspaceRoutingError';
  }
}

/** Throws 'incompatible-module' below the floor. Pure. */
export function assertCompatibleModuleVersion(moduleVersion: number, minimum: number = MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION): void {
  if (!Number.isInteger(moduleVersion) || moduleVersion < minimum) throw new WorkspaceRoutingError('incompatible-module');
}

/**
 * Review C-1a (lead decision): once the HWS cutover is active, a workspace is served only at this code's structure level or
 * above. HwsCutover lifts a workspace's block as soon as its copy verifies, but the workspace pass that brings it to the code
 * level (level 27: the payroll_run transition guard) runs only after a fully successful instance pass; a start that ends with
 * HwsCutover failed skips it. Until then that workspace would be served without the newer structure, so it is refused here
 * as 'upgrading' (503, never cached) instead. This narrows M-2's "served right away" to workspaces already at the code level.
 * A schema AHEAD of the code (an image rollback, c2) is still served. Before activation nothing changes (HWS off: the core
 * tables serve, and the runner's STRUCTURE_BEHIND block covers the workspace schemas).
 */
export function hwsMinServingLevel(): number {
  return codeWorkspaceStructureLevel();
}

/** Throws 'upgrading' when the cutover is active and the workspace is below hwsMinServingLevel(). Pure. */
export function assertHwsServingLevel(moduleVersion: number, cutoverActive: boolean, minimum: number = hwsMinServingLevel()): void {
  if (cutoverActive === false) return;
  // Anything but an explicit false counts as active (fail closed): a missing column is never "not active".
  if (!Number.isInteger(moduleVersion) || moduleVersion < minimum) throw new WorkspaceRoutingError('upgrading');
}

interface RoutingRow {
  schema_name: string;
  status: string;
  schema_version: number;
  module_version: number;
  migration_error: string | null;
  cutover_state: string | null;
  cutover_active: boolean;
}

@Injectable()
export class SchemaResolverService {
  private readonly logger = new Logger(SchemaResolverService.name);
  /** Workspaces already reported as ahead of this code (one warning per workspace per process, not per request). */
  private readonly warnedAhead = new Set<string>();

  constructor(private readonly workspaceMetadataCache: WorkspaceMetadataCacheService) {}

  /**
   * #356, the OWNER-LOGIN CUTOVER COPY ONLY (`hws:backfill --apply --hws-cutover`, via HwsBackfillService's 'cutover-copy'
   * route); never serving traffic. The copy runs in exactly the window serving routing refuses: block → cutover state
   * 'started' → copy → verify → 'verified'. Same validated Postgres read and the same checks as resolve() (registry row
   * visible to the bound organisation, derived name, READY, supported schema version, module-version floor), except the
   * cutover rule: cutoverCopyRefused() admits ONLY state 'started' with no block marker or the cutover's own marker, and
   * refuses everything resolve() would serve ('verified', no row). The workspace metadata cache is neither read nor written:
   * a 'started' resolution must never be cached where serving routing could pick it up.
   */
  async resolveForCutoverCopy(manager: EntityManager, workspaceId: string | null | undefined): Promise<string> {
    if (!workspaceId) throw new WorkspaceRoutingError('missing-context');
    const expected = workspaceSchemaName(workspaceId);
    const row = await this.readRoutingRow(manager, workspaceId, expected);
    if (cutoverCopyRefused(row.cutover_state, row.migration_error)) throw new WorkspaceRoutingError('upgrading');
    assertCompatibleModuleVersion(Number(row.module_version));
    return row.schema_name;
  }

  /** The registry row with its cutover columns, checked for presence, derived name, READY and schema version (both paths). */
  private async readRoutingRow(manager: EntityManager, workspaceId: string, expected: string): Promise<RoutingRow> {
    const rows: RoutingRow[] = await manager.query(
      // sql-injection-reviewed: CUTOVER_ROUTING_COLUMNS_SQL is a code constant (hws-cutover-routing.ts); the only value is $1
      `SELECT r.schema_name, r.status, r.schema_version, r.module_version, r.migration_error,
              ${CUTOVER_ROUTING_COLUMNS_SQL}
         FROM core.workspace_schema_registry r WHERE r.workspace_id = $1`,
      [workspaceId],
    );
    if (rows.length !== 1) throw new WorkspaceRoutingError('registry-missing');
    const row = rows[0]!;
    if (row.schema_name !== expected) throw new WorkspaceRoutingError('name-mismatch');
    if (row.status !== 'READY') throw new WorkspaceRoutingError('not-ready');
    if (!SUPPORTED_WORKSPACE_SCHEMA_VERSIONS.has(Number(row.schema_version))) throw new WorkspaceRoutingError('unsupported-version');
    return row;
  }

  /** Derived name only. Kept for callers that need the pure mapping without a database round trip. */
  schemaFor(workspaceId: string): string {
    return workspaceSchemaName(workspaceId);
  }

  /**
   * Resolve the TRUSTED physical schema for a server-derived workspace id.
   * Must run inside a transaction whose rab.organisation_id is already bound: the registry is FORCE RLS, so an unbound
   * session sees no row and the call fails closed with 'registry-missing'.
   *
   * Redis checkpoint — Workspace Metadata Cache: `resolveSchema()`'s `fetch` callback below is the
   * ENTIRE validated Postgres path, unchanged — every failure throws `WorkspaceRoutingError`
   * exactly as before, and `getOrFetch` (underneath `resolveSchema`) only ever caches a value this
   * callback actually returned, which can only be a validated, matching, `READY`, supported-version
   * success. A cache HIT therefore only ever returns a value that was ALREADY proven valid at the
   * moment it was written. See `WorkspaceMetadataCacheService`'s own doc comment for the full "why
   * this can never route to an unready/mismatched/inaccessible workspace" argument.
   *
   * ST-07 (T-1): that argument holds only for values THIS code wrote. Redis is not the authority, and the returned name
   * becomes `search_path` (now folded into a bound SELECT parameter, which stops SQL injection but not a comma-separated
   * list). So a cached name is still compared with the name derived from the server-side workspace id, in memory (no
   * round trip): anything else is dropped from the cache and decided from Postgres again, which throws on any mismatch.
   */
  async resolve(manager: EntityManager, workspaceId: string | null | undefined): Promise<string> {
    if (!workspaceId) throw new WorkspaceRoutingError('missing-context');
    const expected = workspaceSchemaName(workspaceId);

    const fetch = async (): Promise<CachedResolvedSchema> => {
      // Part C3 (review H-1b, fail closed): a workspace whose cutover copy has STARTED but not verified is refused like a
      // blocked one, even if its block marker were lost; once the cutover is active (the one-way DB sentinel), so is one with
      // NO verified state (hws-cutover-routing.ts). An unreadable state makes this query fail: refused.
      const row = await this.readRoutingRow(manager, workspaceId, expected);
      // Part D, owner decisions D2/D3: an upgrade step failed with a structure that does not match this code: the workspace is
      // blocked until the step succeeds (503 "being upgraded"; never cached). Raised only after the caller's organisation is
      // bound and the row is visible to it, so another tenant still gets 'registry-missing' (404).
      if (isUpgradeBlocked(row.migration_error) || cutoverStateRefused(row.cutover_state, row.cutover_active)) throw new WorkspaceRoutingError('upgrading');
      const moduleVersion = Number(row.module_version);
      // Phase B: below the floor is refused here, so it is never cached.
      assertCompatibleModuleVersion(moduleVersion);
      // Review C-1a: HWS on and below this code's structure level: refused here, so it is never cached either.
      // MERGE NOTE (#356): this stays in resolve() (serving) only, never in a routing-row reader shared with the cutover-copy
      // route (resolveForCutoverCopy): the copy runs before the workspace pass raises the level (fleet-wide deadlock otherwise).
      assertHwsServingLevel(moduleVersion, row.cutover_active);
      return { schemaName: row.schema_name, schemaVersion: Number(row.schema_version), moduleVersion };
    };

    let resolved = await this.workspaceMetadataCache.resolveSchema(workspaceId, fetch);
    // A cached value written by another image (no module version, or one below THIS code's floor) is never trusted:
    // drop it and decide from Postgres. A value this code wrote already passed the floor in `fetch`.
    // ST-07: nor is a cached schema name that is not exactly the derived one (planted or corrupted in Redis).
    // Review C-1a: nor one below this code's structure level: it may have been written before the cutover was activated (or
    // by an older image), and the cache does not carry the activation, so Postgres decides (fetch refuses it once active).
    if (
      resolved.schemaName !== expected ||
      typeof resolved.moduleVersion !== 'number' ||
      resolved.moduleVersion < MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION ||
      resolved.moduleVersion < hwsMinServingLevel()
    ) {
      await this.workspaceMetadataCache.invalidate(workspaceId);
      resolved = await fetch();
    }
    const codeLevel = codeWorkspaceStructureLevel();
    if ((resolved.moduleVersion ?? 0) > codeLevel && !this.warnedAhead.has(workspaceId)) {
      // c2 (image rollback after a module migration): old code on a superset schema is allowed; report it once.
      this.warnedAhead.add(workspaceId);
      this.logger.warn(
        `workspace ${workspaceId} schema is at module ${resolved.moduleVersion}, above this code's module (structure level) ${codeLevel} (an image rollback); routing continues`,
      );
    }
    // Unreachable unless fetch() itself broke its contract (it throws 'name-mismatch'); fail closed regardless.
    if (resolved.schemaName !== expected) throw new WorkspaceRoutingError('name-mismatch');
    return resolved.schemaName;
  }
}
