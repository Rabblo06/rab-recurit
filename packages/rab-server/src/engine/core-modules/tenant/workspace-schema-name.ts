/**
 * The ONE canonical builder of a workspace schema name (Hyper Workspace Phase 3, steps 2 and 8), and the per-workspace HWS
 * cutover lock keyed by it. Nothing else may build `workspace_…` identifiers.
 *
 * - Input must be a UUID in any letter case, with or without hyphens. Anything else throws.
 * - Output is `workspace_` + the 32 lowercase hex digits (42 characters, under PostgreSQL's 63-byte limit).
 * - The database enforces the same derivation: core.workspace_schema_registry CHECK
 *   (schema_name = 'workspace_' || replace(workspace_id::text,'-','')). A test asserts both agree.
 *
 * Inputs are server-derived workspace ids only. Never a request field, route parameter, header, JWT claim or DTO.
 *
 * Pure and import-free on purpose (review A-2): the request-path resolver (schema-resolver.service.ts), the backfill service
 * and the HwsCutover upgrade command (which may value-import only approved I/O-free modules) all take the name and the lock
 * statement from here, so the lock key cannot drift between them.
 */
export const WORKSPACE_SCHEMA_PREFIX = 'workspace_';

const UUID_PATTERN = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const SCHEMA_NAME_PATTERN = /^workspace_[0-9a-f]{32}$/;

export function workspaceSchemaName(workspaceId: unknown): string {
  if (typeof workspaceId !== 'string' || !UUID_PATTERN.test(workspaceId)) {
    throw new Error('Workspace id must be a UUID.');
  }
  const name = WORKSPACE_SCHEMA_PREFIX + workspaceId.replace(/-/g, '').toLowerCase();
  if (!SCHEMA_NAME_PATTERN.test(name)) {
    // Unreachable when the input passed UUID_PATTERN; kept as a fail-closed backstop.
    throw new Error('Derived workspace schema name failed canonical check.');
  }
  return name;
}

/**
 * The per-workspace cutover lock: HwsCutover's enter() takes it (the backfill's cutover-copy route that shared it went in C4), with
 * `$1 = workspaceSchemaName(workspaceId)`, so they serialise on one transaction-scoped advisory lock per workspace.
 */
export const HWS_CUTOVER_WORKSPACE_LOCK_SQL = 'SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext($1))';
