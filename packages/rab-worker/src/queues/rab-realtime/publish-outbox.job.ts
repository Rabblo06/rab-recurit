import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { validateAndBuildEnvelope } from '@rab/server/engine/core-modules/realtime/realtime-envelope';
import { storageScopes, MaintenanceScope } from '@rab/server/engine/worker-shared/maintenance-catalogue';
import { runScopedForOrg } from '../../core/database/scoped-job';
import { isNotYetRoutableWorkspace } from '../../core/database/workspace-routing';
import { ClaimedRealtimeEvent, claimRealtimeEvents, completeRealtimeEvent, markRealtimeEventRetry, cancelRealtimeEvent, renewRealtimeEventLeases } from '../../core/database/realtime-event';
import { noteLegacyBatchLimitReached } from '../../core/wake/legacy-batch-limit';

/**
 * Stage 2 — the Redis Pub/Sub publisher for `core.realtime_event`
 * (Stage 1's durable outbox). Reuses Stage 1's `claimRealtimeEvents` and
 * its `MATERIALIZED` claim query unchanged — this file adds nothing to the
 * claim SQL, only what happens to a claimed row afterward. Never duplicates
 * the outbox: no second table, no second claim query.
 *
 * DISCOVERY, not a single global claim: `core.realtime_event` has the same
 * RLS shape as `core.worker_event` (`organisation_id = current_org() AND
 * (workspace_id IS NULL OR workspace_id = current_workspace())`), and this
 * codebase's own worker jobs have no mechanism to bind "every org/workspace
 * at once" — confirmed against `late-clock-in.job.ts`/`workspace-
 * discovery.ts`: every existing cross-tenant job loops organisation-by-
 * organisation (and workspace-by-workspace) via the same SECURITY DEFINER
 * enumeration functions used here (`core.worker_list_organisations`,
 * `core.worker_list_workspaces`), binding a real `crewflow_app`-role
 * transaction to each scope in turn via `runScopedForOrg`. A single claim
 * ACROSS every tenant in one query would require bypassing RLS, which
 * nothing in this codebase does and this file does not either.
 *
 * Scope enumeration reuses `storageScopes()` (`engine/worker-shared/
 * maintenance-catalogue.ts`) verbatim — the SAME generator
 * `storage-reconcile.command.ts` and `secret-rotation.service.ts` already
 * use for this exact "every org, then every workspace" cross-tenant walk,
 * never reimplemented here. It yields `{organisationId, workspaceId: null}`
 * once per organisation (catches `workspace_id IS NULL` rows — binding a
 * NULL workspace makes `core.current_workspace()` resolve to NULL, under
 * which the policy's `workspace_id = current_workspace()` branch is never
 * true, so this scope sees EXACTLY the org-wide rows), then
 * `{organisationId, workspaceId}` once per workspace (catches workspace-
 * scoped rows; also re-matches org-wide rows, which is harmless —
 * `claimRealtimeEvents`'s own `FOR UPDATE SKIP LOCKED` means whichever
 * scope gets there first claims it, the other sees nothing left).
 *
 * Every claimed row is independently validated (`validateAndBuildEnvelope`)
 * before anything is published — an invalid/unknown-type row is a POISON
 * event (will never become valid by retrying) and goes straight to
 * `cancelRealtimeEvent`, never through the bounded-retry counter.
 *
 * Mark-completed happens ONLY after `publish` resolves without throwing —
 * never before, never speculatively. A worker crash between a successful
 * publish and this call leaves the row `processing` until its lease expires,
 * then another cycle reclaims and republishes it: a genuine duplicate
 * delivery, which this stage explicitly does not try to prevent (at-least-
 * once, not exactly-once — see this job's own test file for the proof).
 */

const DEFAULT_PER_SCOPE_LIMIT = 25;
const DEFAULT_LEASE_SECONDS = 60;
/** Exported for idle-quiet B1: the processor wakes the publisher again when a retried row becomes due. */
export const DEFAULT_RETRY_BACKOFF_SECONDS = 15;

export interface RealtimeOutboxPublishResult {
  /** Rows this cycle successfully claimed (processing), across every scope. */
  claimed: number;
  /** Rows durably published to Redis and marked completed. */
  published: number;
  /** Rows rejected as poison (unknown type, unsupported schema version, missing required scope) — cancelled, never retried. */
  invalid: number;
  /** Claimed rows whose publish attempt threw and were scheduled for another attempt. */
  retried: number;
  /** Rows that exhausted max_attempts, or whose lease was lost between claim and the final write (logged, not retried further by this cycle). */
  failed: number;
  /** Workspace scopes skipped because the workspace's schema is not routable yet (still provisioning) — W6-E2E-07. */
  skippedNotReady: number;
  /**
   * D-Q5a: claimed rows this claimant skipped because a mid-batch lease renewal showed another claimant had already
   * reclaimed them. NOT a failure: the other claimant holds the row and publishes it (review F47-3).
   */
  lostLease: number;
}

/** A Redis `PUBLISH` call — the caller owns the connection and its lifecycle; this function only calls it. Returns the subscriber count ioredis itself returns (0 is a normal, expected outcome, never treated as failure here). */
export type RealtimePublishFn = (channel: string, message: string) => Promise<number>;

export async function runRealtimeOutboxPublishCycle(
  runtime: DataSource,
  tenantContext: TenantContextService,
  publish: RealtimePublishFn,
  env: string,
  opts: {
    perScopeLimit?: number;
    leaseSeconds?: number;
    /**
     * Restricts discovery to exactly these scopes instead of the full
     * `storageScopes()` cross-tenant walk. Production never sets this
     * (the whole point is to reach every tenant); it exists for tests
     * that would otherwise have to pay the full org+workspace scan cost
     * of whatever has accumulated in a long-lived shared database, and
     * for a future sharded-worker deployment that wants to own a fixed
     * partition of tenants. Same precedent as `discoverInWorkspaces`'s
     * own optional `organisationId` filter parameter.
     */
    scopes?: MaintenanceScope[];
  } = {},
): Promise<RealtimeOutboxPublishResult> {
  const perScopeLimit = opts.perScopeLimit ?? DEFAULT_PER_SCOPE_LIMIT;
  const leaseSeconds = opts.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const result: RealtimeOutboxPublishResult = emptyResult();

  const scopeSource = opts.scopes ?? storageScopes(runtime);
  for await (const scope of scopeSource) {
    try {
      addResult(result, await publishRealtimeScope(tenantContext, publish, env, scope, { perScopeLimit, leaseSeconds }));
    } catch (error) {
      // W6-E2E-07: a workspace listed before its schema is READY cannot be routed yet. Skip it (nothing was claimed in it;
      // its rows are published on a later cycle) instead of failing the publish for every other tenant.
      if (scope.workspaceId !== null && isNotYetRoutableWorkspace(error)) {
        result.skippedNotReady += 1;
        continue;
      }
      throw error;
    }
  }

  return result;
}

const emptyResult = (): RealtimeOutboxPublishResult => ({ claimed: 0, published: 0, invalid: 0, retried: 0, failed: 0, skippedNotReady: 0, lostLease: 0 });

function addResult(into: RealtimeOutboxPublishResult, add: RealtimeOutboxPublishResult): void {
  into.claimed += add.claimed;
  into.published += add.published;
  into.invalid += add.invalid;
  into.retried += add.retried;
  into.failed += add.failed;
  into.skippedNotReady += add.skippedNotReady;
  into.lostLease += add.lostLease;
}

/**
 * ONE scope's claim + publish (the former per-scope body of the cycle, unchanged): claim in the scope's own worker
 * transaction (`runScopedForOrg`), then validate → publish → complete (fenced on the claim token) per event, each write in
 * its own scoped transaction. `opts.ids === undefined` → the per_scope claim, byte-for-byte; `opts.ids` (Phase D, global
 * mode) → the same claim restricted to those ids, `limit` = their count. Throws a `WorkspaceRoutingError` for a
 * workspace that is not routable yet — the caller decides (per_scope: skip the scope; global: release the claims).
 */
export async function publishRealtimeScope(
  tenantContext: TenantContextService,
  publish: RealtimePublishFn,
  env: string,
  scope: MaintenanceScope,
  opts: { perScopeLimit?: number; leaseSeconds?: number; ids?: readonly string[] } = {},
): Promise<RealtimeOutboxPublishResult> {
  const result = emptyResult();
  const { organisationId, workspaceId } = scope;
  const leaseSeconds = opts.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  if (opts.ids !== undefined && opts.ids.length === 0) return result;
  const limit = opts.ids !== undefined ? opts.ids.length : (opts.perScopeLimit ?? DEFAULT_PER_SCOPE_LIMIT);

  const claimToken = randomUUID();
  // D-Q5a: rows the claim itself ended `failed` (a lease reclaim that exhausted max_attempts) are not returned; they count
  // as `failed` here (attempts exhausted, the same bucket as markRealtimeEventRetry's 'failed') and are never published.
  let reclaimExhausted = 0;
  let leaseFrom = Date.now(); // taken BEFORE the claim: the lease can only be later than this, never earlier
  const claimed = await runScopedForOrg(tenantContext, organisationId, workspaceId, (manager) =>
    claimRealtimeEvents(manager, {
      limit,
      claimToken,
      leaseSeconds,
      ...(opts.ids !== undefined ? { ids: opts.ids } : {}),
      onReclaimExhausted: (count) => {
        reclaimExhausted = count;
      },
    }),
  );
  result.failed += reclaimExhausted;
  // #24: a full per_scope batch means more due events may remain in this scope (global-mode follow-up sweep). An
  // exhausted row was still taken by the LIMIT, so it counts toward "full" exactly as before D-Q5a.
  if (opts.ids === undefined && claimed.length + reclaimExhausted >= limit) noteLegacyBatchLimitReached();
  if (claimed.length === 0) return result;
  result.claimed += claimed.length;
  // D-Q5a (CodeRabbit on #47): the batch is processed sequentially (each publish bounded at 3 s, plus retry writes), so a
  // slow batch can outlast the lease. Once half the lease has elapsed, renew it for the rows still to do, so another
  // claimant never reclaims (and, since D-Q5a, counts an attempt against) a row this live claimant still holds. A normal
  // batch finishes long before that and issues no extra statement. A failed renewal is not fatal (pre-renewal behaviour).
  // A row the renewal did NOT keep was already reclaimed by another claimant (its lease lapsed first): it is skipped — not
  // published a second time — and counted as `lostLease` (not a failure: the other claimant has it), while the rows still
  // held carry on.
  const renewAfterMs = (leaseSeconds * 1000) / 2;
  const lost = new Set<string>();
  for (let i = 0; i < claimed.length; i += 1) {
    if (Date.now() - leaseFrom >= renewAfterMs) {
      const remaining = claimed.slice(i).map((e) => e.id).filter((id) => !lost.has(id));
      const renewFrom = Date.now();
      try {
        // eslint-disable-next-line no-await-in-loop
        const kept = new Set(await runScopedForOrg(tenantContext, organisationId, workspaceId, (manager) => renewRealtimeEventLeases(manager, remaining, claimToken, leaseSeconds)));
        for (const id of remaining) if (!kept.has(id)) lost.add(id);
        leaseFrom = renewFrom;
      } catch {
        // keep going: the rows keep their current lease, exactly as before this renewal existed
      }
    }
    const event = claimed[i]!;
    if (lost.has(event.id)) {
      result.lostLease++;
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await processOne(event);
  }
  return result;

  async function processOne(event: ClaimedRealtimeEvent): Promise<void> {
    const validation = validateAndBuildEnvelope(event, env);
    if (!validation.ok) {
      await runScopedForOrg(tenantContext, organisationId, workspaceId, (manager) => cancelRealtimeEvent(manager, event.id, `invalid:${validation.reason}`));
      result.invalid++;
      return;
    }

    try {
      await publish(validation.channel, JSON.stringify(validation.envelope));
    } catch (error) {
      const outcome = await runScopedForOrg(tenantContext, organisationId, workspaceId, (manager) =>
        markRealtimeEventRetry(manager, event.id, event.claimToken, errorCode(error), DEFAULT_RETRY_BACKOFF_SECONDS),
      );
      if (outcome === 'retry') result.retried++;
      else result.failed++; // 'failed' = attempts exhausted; 'lost_lease' = reclaimed by someone else mid-flight, also logged here
      return;
    }

    const completed = await runScopedForOrg(tenantContext, organisationId, workspaceId, (manager) => completeRealtimeEvent(manager, event.id, event.claimToken));
    // A `false` here means the lease was reclaimed between the publish call above and this write — the OTHER
    // claimant will publish (or already has) and complete it; this attempt simply doesn't get credit for it.
    if (completed) result.published++;
    else result.failed++;
  }
}

function errorCode(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200);
  return 'unknown_publish_error';
}
