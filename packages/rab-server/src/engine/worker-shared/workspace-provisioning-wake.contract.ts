/**
 * Idle-quiet G: the WORKSPACE PROVISIONING WAKE. Pure constants and pure functions (no Nest, no Redis, no BullMQ runtime
 * import, no `modules/` import), shared by the API producer
 * (engine/core-modules/workspace-provisioning-wake/workspace-provisioning-wake.service.ts), the queue registry and the
 * Worker consumer (rab-worker queues/rab-maintenance/workspace-provisioning-wake.processors.ts).
 *
 * Before: the Worker polled for CREATING / FAILED workspaces every WORKSPACE_PROVISIONER_INTERVAL_SECONDS (production 5 s),
 * reading the whole migration ledger and the 165 KB body of core.provision_workspace(uuid) on every tick, on a session it
 * kept open for ever. Now:
 *   1. ManagerWorkspaceService writes the workspace (CREATING) exactly as before, inside its tenant transaction.
 *   2. AFTER the outermost commit (the engine AfterCommitPublisher; a rollback publishes nothing) one job is added to
 *      `crewflow-workspace-provisioning`. The payload is two identifiers, both server-derived: the organisation from the
 *      verified session, the workspace from the row the transaction just wrote. Never a client value.
 *   3. The Worker treats the job as a HINT ONLY. It never builds the workspace the payload names: it runs its ordinary,
 *      unchanged provisioning cycle (identity re-check, schema-compatibility check, bounded advisory lock, discovery of every
 *      pending workspace through core.worker_list_pending_workspace_schemas, provisionWorkspaceSchema), which re-reads the
 *      database and decides what to build. A forged or replayed job can at most cause one more cycle that finds nothing.
 *   4. A lost job (Redis down, the process died between commit and publish, a full in-flight bound) is picked up by the
 *      Worker's long safety sweep (WORKSPACE_PROVISIONER_INTERVAL_SECONDS, default 300 s, backing off while nothing is
 *      pending). Nothing durable depends on the job: the CREATING / FAILED row is the record.
 *
 * Delayed by WORKSPACE_PROVISIONING_WAKE_DELAY_MS: `ManagerWorkspaceService.create()` provisions the schema itself, on the
 * same request, right after the commit (server-path provisioning). The wake exists for the cases that path leaves pending
 * (DEFERRED: a lost connection or a timeout; a crash between the two steps), so it arrives after the server path normally
 * finished and the Worker usually finds nothing to build instead of racing the request.
 */

/** Legacy `bull` prefix like every consumer queue (the API produces with no prefix configuration). A NEW queue name. */
export const WORKSPACE_PROVISIONING_QUEUE_NAME = 'crewflow-workspace-provisioning';

/** The one job name. */
export const WORKSPACE_PROVISIONING_WAKE_JOB_NAME = 'workspace-provisioning-wake';

/** Every top-level payload key a job may carry: two identifiers, nothing else. */
export const WORKSPACE_PROVISIONING_WAKE_PAYLOAD_KEYS = Object.freeze(['organisationId', 'workspaceId'] as const);

/** How long after the commit the Worker is woken (see the module comment). */
export const WORKSPACE_PROVISIONING_WAKE_DELAY_MS = 10_000;

export interface WorkspaceProvisioningWakeJobData {
  /** From the verified session (AuthContext), never the request. */
  organisationId: string;
  /** `core.manager_workspace.id` of the committed row. */
  workspaceId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The width of a wake's dedup bucket. Never wider than the wake's delay (see workspaceProvisioningWakeJobId). */
export const WORKSPACE_PROVISIONING_WAKE_BUCKET_MS = 10_000;

/**
 * One job per workspace per 10 s bucket (security review of #388, I3): BullMQ ignores an add whose jobId it already holds,
 * so repeated requests for one workspace within a bucket enqueue one wake. Nothing is lost: the bucket is no wider than
 * the wake's delay, so the first job of a bucket runs at least WORKSPACE_PROVISIONING_WAKE_DELAY_MS after its own request,
 * i.e. after every later request of the same bucket committed. A later bucket gets a new id (the queue keeps completed jobs
 * for 4 h, so a reused id would swallow a later request). `.` separators only: BullMQ refuses `:`.
 */
export const workspaceProvisioningWakeJobId = (workspaceId: string, atEpochMs: number): string =>
  `workspace-provisioning.${workspaceId}.${Math.floor(Math.trunc(atEpochMs) / WORKSPACE_PROVISIONING_WAKE_BUCKET_MS)}`;

/**
 * The consumer's payload check: exactly the two keys, each a UUID. Null for anything else (the consumer fails such a job
 * closed). Even a valid payload only ever wakes the cycle; the ids choose nothing.
 */
export function parseWorkspaceProvisioningWake(data: unknown): WorkspaceProvisioningWakeJobData | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const keys = Object.keys(data);
  if (keys.length !== WORKSPACE_PROVISIONING_WAKE_PAYLOAD_KEYS.length || !keys.every((k) => (WORKSPACE_PROVISIONING_WAKE_PAYLOAD_KEYS as readonly string[]).includes(k))) {
    return null;
  }
  const { organisationId, workspaceId } = data as Record<string, unknown>;
  if (typeof organisationId !== 'string' || !UUID.test(organisationId)) return null;
  if (typeof workspaceId !== 'string' || !UUID.test(workspaceId)) return null;
  return { organisationId, workspaceId };
}
