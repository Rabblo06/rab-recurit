import { FairPriorityAllocator, isFairQueue, URGENT_PRIORITY } from './fair-queue';
import { bullmqJobOptionsOf, BullmqJobOptions, JobNameOf, QueueName, QueueSettingsOf, queueSettingsOf, ScanQueueName } from './queue-registry';

/**
 * Phase D-Q1: the ONE way a Crewflow producer builds a BullMQ job. Pure (no Nest, no Redis, no BullMQ runtime import).
 *
 * Every enqueue DECLARES WHOSE JOB IT IS — a required tenant scope, checked against the queue registry:
 *   - `{ kind: 'organisation', organisationId }` for the consumer queues. `organisationId` must be a UUID and must
 *     equal the payload's `organisationId`. It is always taken from a committed row or the server-side tenant context
 *     (the outbox row the producer just wrote or claimed, the bound AuthContext), never from a client value — the
 *     consumer then binds exactly this id with SET LOCAL and re-reads the row under FORCE RLS, so a mismatch could only
 *     ever make the job find nothing.
 *   - `{ kind: 'system' }` for the scan queues (no tenant data at all; the payload must not name an organisation).
 * A missing, malformed or wrong-kind scope, an unknown queue or job name, an unknown payload key or a non-identifier value
 * (object, array, long string, ...) is REFUSED with QueueEnqueueRefusedError before anything reaches Redis (fail closed).
 *
 * The job options are the registry's, so no producer can drift from the pinned values. The jobId is the caller's and is
 * passed through unchanged (deterministic ids: email-outbox.<id>.attempt.<gen>, push-delivery.<id>.attempt.<gen>,
 * shift-statement.<id>.gen.<g>, ai-turn.<id>[.w<n>|.next], ai-title.<conversationId>).
 */
export type JobTenantScope = { readonly kind: 'system' } | { readonly kind: 'organisation'; readonly organisationId: string };

/** The scope type a queue requires, from its registry entry (compile-time: an organisation queue cannot take `system`). */
export type TenantScopeOf<N extends QueueName> = QueueSettingsOf<N>['tenantScope'] extends 'organisation'
  ? { readonly kind: 'organisation'; readonly organisationId: string }
  : { readonly kind: 'system' };

export class QueueEnqueueRefusedError extends Error {
  constructor(queue: string, reason: string) {
    // The reason names a rule, never a payload value.
    super(`enqueue on ${queue} refused: ${reason}`);
    this.name = 'QueueEnqueueRefusedError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An identifier or a short scalar (`v`, `kind`, `cause`, `generation`); never content. */
const MAX_PAYLOAD_STRING = 128;

export interface RegisteredJob<N extends QueueName = QueueName, D = Record<string, unknown>> {
  readonly queue: N;
  readonly name: JobNameOf<N>;
  readonly data: D;
  readonly opts: BullmqJobOptions & { jobId: string; delay?: number };
}

/** Validates a scope against the queue's declared tenant scope. Throws QueueEnqueueRefusedError (fail closed). */
export function assertTenantScope(queue: string, scope: unknown): JobTenantScope {
  const settings = queueSettingsOf(queue);
  if (!scope || typeof scope !== 'object') throw new QueueEnqueueRefusedError(queue, 'a tenant scope is required');
  const s = scope as { kind?: unknown; organisationId?: unknown };
  if (s.kind === 'system') {
    if (Object.keys(s).length !== 1) throw new QueueEnqueueRefusedError(queue, 'a system scope carries no other field');
  } else if (s.kind === 'organisation') {
    if (typeof s.organisationId !== 'string' || !UUID.test(s.organisationId)) throw new QueueEnqueueRefusedError(queue, 'an organisation scope needs a UUID organisationId');
    if (Object.keys(s).length !== 2) throw new QueueEnqueueRefusedError(queue, 'an organisation scope carries only organisationId');
  } else {
    throw new QueueEnqueueRefusedError(queue, 'the tenant scope kind must be system or organisation');
  }
  if (s.kind !== settings.tenantScope) throw new QueueEnqueueRefusedError(queue, `this queue requires a ${settings.tenantScope} scope`);
  return s as JobTenantScope;
}

/** X1.1: a system-scoped job name of an organisation queue (registry `systemScopedJobs`) takes exactly `{ kind: 'system' }`. */
function assertSystemScope(queue: string, scope: unknown): JobTenantScope {
  if (!scope || typeof scope !== 'object' || (scope as { kind?: unknown }).kind !== 'system' || Object.keys(scope).length !== 1) {
    throw new QueueEnqueueRefusedError(queue, 'this job requires a system scope');
  }
  return scope as JobTenantScope;
}

/**
 * X1.1: builds (and validates) one SYSTEM-scoped job of an organisation queue — a job name the registry lists under
 * `systemScopedJobs` (the audit queue's pre-auth failed login). Same checks as `registeredJob` with that job's own keys.
 */
export function registeredSystemScopedJob<N extends QueueName, D extends object>(queue: N, name: JobNameOf<N>, data: D, opts: { jobId: string }): RegisteredJob<N, D> {
  if (!Object.prototype.hasOwnProperty.call(queueSettingsOf(queue).systemScopedJobs ?? {}, name)) throw new QueueEnqueueRefusedError(queue, 'not a system-scoped job of this queue');
  assertRegisteredPayload(queue, name, { kind: 'system' }, data);
  if (typeof opts?.jobId !== 'string' || !opts.jobId || opts.jobId.length > 200) throw new QueueEnqueueRefusedError(queue, 'a deterministic jobId is required');
  return { queue, name, data, opts: { jobId: opts.jobId, ...bullmqJobOptionsOf(queue) } };
}

/**
 * Builds (and validates) one job for `queue`: the declared scope, an accepted job name, an ids-only payload whose keys
 * the registry lists, and the registry's job options plus the caller's deterministic jobId (and optional delay).
 */
export function registeredJob<N extends QueueName, D extends object>(
  queue: N,
  name: JobNameOf<N>,
  scope: TenantScopeOf<N>,
  data: D,
  opts: { jobId: string; delayMs?: number },
): RegisteredJob<N, D> {
  assertRegisteredPayload(queue, name, scope, data);
  if (typeof opts?.jobId !== 'string' || !opts.jobId || opts.jobId.length > 200) throw new QueueEnqueueRefusedError(queue, 'a deterministic jobId is required');
  const delay = opts.delayMs && opts.delayMs > 0 ? Math.trunc(opts.delayMs) : undefined;
  return { queue, name, data, opts: { jobId: opts.jobId, ...(delay ? { delay } : {}), ...bullmqJobOptionsOf(queue) } };
}

/**
 * The job template of a scan queue's job scheduler (bullmq scheduler mode): a `system` scope, an accepted scan job name,
 * the metadata-only payload and the registry's scan job options. BullMQ mints the job ids itself (`repeat:<scheduler>:…`).
 */
export function scanJobTemplate<N extends ScanQueueName, D extends object>(
  queue: N,
  name: JobNameOf<N>,
  scope: TenantScopeOf<N>,
  data: D,
): { name: JobNameOf<N>; data: D; opts: BullmqJobOptions } {
  if (queueSettingsOf(queue).kind !== 'scan') throw new QueueEnqueueRefusedError(queue, 'not a scan queue');
  assertRegisteredPayload(queue, name, scope, data);
  return { name, data, opts: bullmqJobOptionsOf(queue) };
}

/** Name, scope and ids-only payload checks shared by every registered job. Throws QueueEnqueueRefusedError. */
function assertRegisteredPayload(queue: QueueName, name: string, scope: unknown, data: unknown): void {
  const settings = queueSettingsOf(queue);
  if (!settings.jobNames.includes(name)) throw new QueueEnqueueRefusedError(queue, 'unknown job name');
  const systemKeys = Object.prototype.hasOwnProperty.call(settings.systemScopedJobs ?? {}, name) ? settings.systemScopedJobs![name]! : null;
  const checked = systemKeys ? assertSystemScope(queue, scope) : assertTenantScope(queue, scope);
  const payloadKeys = systemKeys ?? settings.payloadKeys;
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.getPrototypeOf(data) !== Object.prototype) {
    throw new QueueEnqueueRefusedError(queue, 'the payload must be a plain object');
  }
  const entries = Object.entries(data);
  for (const [key, value] of entries) {
    if (!payloadKeys.includes(key)) throw new QueueEnqueueRefusedError(queue, `payload key ${JSON.stringify(key).slice(0, 40)} is not an identifier this queue carries`);
    const scalar = value === null || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= MAX_PAYLOAD_STRING);
    if (!scalar) throw new QueueEnqueueRefusedError(queue, `payload key ${key} must be an identifier or short scalar`);
  }
  const payloadOrg = (data as { organisationId?: unknown }).organisationId;
  if (checked.kind === 'organisation' ? payloadOrg !== checked.organisationId : payloadOrg !== undefined) {
    throw new QueueEnqueueRefusedError(queue, 'the payload organisationId does not match the declared tenant scope');
  }
}

/** The structural part of a BullMQ `Queue` a producer needs (no runtime import of bullmq here). */
export interface QueueProducerLike<D> {
  readonly name: string;
  add(name: string, data: D, opts: RegisteredJob['opts'] & { priority?: number }): Promise<unknown>;
  /** Recruit §9: the producer's fair-ticket allocator (BoundedProducerQueue carries one); used when none is passed. */
  readonly fairness?: FairPriorityAllocator;
}

/**
 * Adds a registered job to its queue. Refuses (synchronously, before Redis) a queue object whose name is not the job's
 * queue. Returns the add promise, so callers can wrap it in `boundedPublish` unchanged.
 *
 * Recruit §9: on a fair queue (fair-queue.ts FAIR_QUEUES) with an allocator (the argument, else `queue.fairness`), an
 * organisation-scoped job — delayed or not — gets its organisation's fair ticket as its BullMQ `priority` (a delayed job
 * keeps it when BullMQ promotes it); everything else about the job (name, payload, jobId, attempts, backoff, retention) is
 * unchanged. `lane: 'urgent'` (only ever set by server code from a fixed allow-list, e.g. email-queue.service.ts
 * URGENT_EMAIL_KINDS) gives URGENT_PRIORITY instead, no ticket — only while the organisation's urgent bucket admits it
 * (`fairness.admitUrgent`); over the cap, on a bucket error, or with no allocator, the job takes the fair lane. An allocator that cannot answer returns `undefined` and the
 * job is added with no priority, exactly as before (fail open: never a lost or refused job; such a job lands in BullMQ's
 * `wait` list and is served ahead of the prioritized backlog — THREAT-MODEL, fair job queue, known limits).
 */
export function enqueueRegisteredJob<N extends QueueName, D extends object>(
  queue: QueueProducerLike<D>,
  job: RegisteredJob<N, D>,
  fairness: FairPriorityAllocator | undefined = queue.fairness,
  lane: 'fair' | 'urgent' = 'fair',
): Promise<unknown> {
  if (queue.name !== job.queue) throw new QueueEnqueueRefusedError(job.queue, `the producer queue is ${JSON.stringify(queue.name).slice(0, 80)}`);
  const organisationId = (job.data as { organisationId?: unknown }).organisationId;
  if (!fairness || !isFairQueue(job.queue) || typeof organisationId !== 'string') return queue.add(job.name, job.data, job.opts);
  const fair = () =>
    fairness.priorityFor(job.queue, organisationId, job.opts.jobId).then(
      (priority) => queue.add(job.name, job.data, priority === undefined ? job.opts : { ...job.opts, priority }),
      // priorityFor never rejects; a broken allocator is still never a lost job.
      () => queue.add(job.name, job.data, job.opts),
    );
  if (lane !== 'urgent' || !fairness.admitUrgent) return fair();
  return fairness.admitUrgent(job.queue, organisationId).then(
    (admitted) => (admitted ? queue.add(job.name, job.data, { ...job.opts, priority: URGENT_PRIORITY }) : fair()),
    () => fair(), // fail to fairness, never to urgent
  );
}
