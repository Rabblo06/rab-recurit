/**
 * OWNER-DB-ULTIMATE Part C3, fail-closed routing (security review H-1(b) + re-check N-1 / N-2, lead decisions 2026-11-15).
 *
 * The gate and the state both live in the DATABASE, so they are one-way and cannot be switched off by code:
 *   - core.hws_cutover_activation: the "cutover active" sentinel, written once by the cutover command on its first run with
 *     HWS on and never removed (no UPDATE / DELETE policy) — pruning the command from upgrade-commands/registry.ts later
 *     cannot turn enforcement off (re-check N-2);
 *   - core.hws_cutover_state: 'started' / 'verified' per workspace, written only by the cutover (role crewflow) and, for a
 *     workspace created after activation, by the AFTER INSERT trigger on core.manager_workspace — never by an application call
 *     (re-check N-1: an UPDATE that fakes a new workspace's columns cannot mark it).
 * Rule (resolver + isWorkspaceUpgradeBlocked, read in the same statement as the registry row): 'started' → refused always;
 * once active, anything that is not 'verified' — a missing row included → refused (503 "workspace is being upgraded"). This
 * holds even when the cutover never got as far as writing a block marker (e.g. its very first query failed), so an uncopied
 * workspace is never served from an empty schema. A database without the tables fails the query → refused (fail closed).
 */
import { parseUpgradeBlock } from './workspace-upgrade-block';

/** The SQL fragment both routing points add to their registry read (columns `cutover_state`, `cutover_active`). */
export const CUTOVER_ROUTING_COLUMNS_SQL = `(SELECT s.state FROM core.hws_cutover_state s WHERE s.workspace_id = r.workspace_id) AS cutover_state,
       EXISTS (SELECT 1 FROM core.hws_cutover_activation) AS cutover_active`;

/** Pure: must a workspace with this cutover state be refused, given whether the cutover is active? */
export function cutoverStateRefused(state: string | null | undefined, active: boolean | null | undefined): boolean {
  if (state === 'started') return true;
  return active === true && state !== 'verified';
}

/** The cutover step's own block-marker step name (`upgrade-blocked: HwsCutover (<class>)`); pinned equal to HWS_CUTOVER_NAME by the spec. */
export const HWS_CUTOVER_MARKER_STEP = 'HwsCutover';

/**
 * Pure (#356): may the OWNER-LOGIN CUTOVER COPY (`hws:backfill --apply --hws-cutover`, and nothing else) write into this
 * workspace's schema? The intended sequence is block → state 'started' (core fence on) → copy → verify → 'verified' (block
 * lifted). The copy belongs exactly in the 'started' window, which serving routing refuses (cutoverStateRefused). So:
 *   - only cutover state 'started' (no row, 'verified' or anything else → refused: a stale snapshot, or a schema that is
 *     already authoritative);
 *   - no block marker, or the cutover's OWN marker (the cutover blocks a workspace before it starts it); a marker of any other
 *     upgrade step (or an unparseable `upgrade-blocked: ` text) → refused (that step owns the workspace now).
 * Serving routing (SchemaResolverService.resolve, TenantContextService) never calls this.
 */
export function cutoverCopyRefused(state: string | null | undefined, migrationError: string | null | undefined): boolean {
  if (state !== 'started') return true;
  // Same block semantics as serving routing (isUpgradeBlocked): only an `upgrade-blocked: ` marker blocks; other text does not.
  const block = parseUpgradeBlock(migrationError);
  return block !== null && block.step !== HWS_CUTOVER_MARKER_STEP;
}
