import { assertSafePence, formatPence, NotificationType } from '@rab/shared';
import { Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '@rab/server/engine/core-modules/audit/audit.service';
import { FileKind } from '@rab/server/engine/core-modules/storage/file-kinds';
import { FileService } from '@rab/server/engine/core-modules/storage/file.service';
import { businessTables } from '@rab/server/engine/core-modules/tenant/business-tables';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { NotificationService } from '@rab/server/modules/notification/services/notification.service';
import { assignmentTimeSql } from '@rab/server/modules/scheduling/utils/assignment-time';
import { SHIFT_STATEMENT_JOB_NAME, SHIFT_STATEMENT_MAX_ATTEMPTS, ShiftStatementJobData } from '@rab/server/modules/payroll/constants/shift-statement';
import {
  ApprovedShiftStatementData,
  breakPaidFromFigures,
  shiftStatementReference,
} from '@rab/server/modules/payroll/templates/approved-shift-statement.view-model';
import { allocateRecords, paydayLabel, periodLabel } from '@rab/server/modules/payroll/services/payroll-allocation';
import { QUEUE_RETENTION } from '@rab/server/engine/worker-shared/queue-registry';
import { discoverInWorkspaces } from '../../core/database/workspace-discovery';
import { claimWorkerEvent, completeWorkerEvent } from '../../core/database/worker-event';
import { noteLegacyBatchLimitReached } from '../../core/wake/legacy-batch-limit';
import { renderReportPdf, ReportDocument } from './render-pdf.util';
import { isWorkspaceUpgrading } from '../../core/database/workspace-routing';

const logger = new Logger('ShiftStatementJob');

/** A queued/processing claim older than this is presumed lost (dead worker, lost BullMQ job, Redis outage) and re-queued. */
export const SHIFT_STATEMENT_LEASE_MINUTES = 10;
/** Back-off before a failed attempt is retried: attempts × this. */
export const SHIFT_STATEMENT_RETRY_BACKOFF_MINUTES = 1;

const APPROVEDISH = `status IN ('approved','processing','paid')`;
/** The one eligibility rule, shared by discovery and the claim (re-evaluated under the row lock). */
const DUE_SQL = `${APPROVEDISH} AND statement_file_id IS NULL AND (
    statement_status IN ('none','pending')
    OR (statement_status IN ('queued','processing') AND COALESCE(statement_processing_at, statement_queued_at, updated_at) < now() - interval '${SHIFT_STATEMENT_LEASE_MINUTES} minutes')
    OR (statement_status = 'failed' AND statement_attempts < ${SHIFT_STATEMENT_MAX_ATTEMPTS}
        AND updated_at < now() - (interval '${SHIFT_STATEMENT_RETRY_BACKOFF_MINUTES} minute' * statement_attempts)))`;

interface Candidate { id: string; organisation_id: string; workspace_id: string; statement_status: string }

export interface ShiftStatementDispatchResult {
  claimed: number;
  published: number;
  /** Approved records that had no statement requested (e.g. approved before this pipeline) now queued. */
  reconciledMissing: number;
  /** Stale queued/processing or retryable failed rows re-queued. */
  requeued: number;
  publishFailed: number;
}

/** The per-workspace discovery bound of the per_scope sweep (the `LIMIT 200` in its SQL). */
const STATEMENT_DISCOVERY_LIMIT = 200;

const workerCtx = (organisationId: string, workspaceId: string) => ({ organisationId, workspaceId, userId: '', role: '', actorType: 'worker' as const });

/**
 * DISPATCHER (outbox → BullMQ), every few seconds. The durable event is the committed `statement_status = 'pending'`
 * written by the approval transaction itself. Each due row is claimed in its own short transaction (`queued`,
 * generation + 1) and only AFTER that commits is the BullMQ job published (jobId carries the generation). If Redis is
 * down the claim stays `queued` and the lease expiry re-queues it with a new generation: a statement is delayed, never
 * lost, and an old job can never act on a newer claim. This same scan is the reconciliation path for approved records
 * that are missing a statement.
 */
export async function runShiftStatementDispatchCycle(
  discoveryDataSource: DataSource,
  tenantContext: TenantContextService,
  publish: (data: ShiftStatementJobData) => Promise<void>,
  options: { organisationId?: string } = {},
): Promise<ShiftStatementDispatchResult> {
  const result: ShiftStatementDispatchResult = { claimed: 0, published: 0, reconciledMissing: 0, requeued: 0, publishFailed: 0 };
  const candidates = await discoverInWorkspaces(discoveryDataSource, tenantContext, async (m) => {
    const t = businessTables(m);
    // sql-injection-reviewed: interpolates a module-level SQL constant / constant fragment; every request value is a bound $n parameter.
    const rows = await m.query<Candidate[]>(`SELECT id, organisation_id, workspace_id, statement_status FROM ${t.payroll_record} WHERE ${DUE_SQL} ORDER BY approved_at, id LIMIT 200`);
    // #24: a full discovery page (200) means more due records may remain in this workspace (global-mode follow-up sweep).
    if (rows.length >= STATEMENT_DISCOVERY_LIMIT) noteLegacyBatchLimitReached();
    return rows;
  }, options.organisationId);
  await claimAndPublishCandidates(tenantContext, candidates, publish, result);
  return result;
}

/**
 * Phase D (D1, `WORKER_CLAIM_MODE=global`): ONE workspace's dispatch for the ids the global pointer claim returned.
 * The discovery scan of the per_scope walk (same DUE_SQL, order and bound, READ ONLY, worker context of the pointer's
 * own organisation + workspace — exactly what `discoverInWorkspaces` binds) restricted to those ids, then the SAME
 * per-row CAS claim (its own short transaction, generation + 1) and publication after its commit. A stale or forged id
 * matches nothing under RLS / DUE_SQL and is never claimed. Throws a WorkspaceRoutingError for a workspace that is not
 * routable yet (the global runner releases the claims).
 */
export async function dispatchStatementScope(
  tenantContext: TenantContextService,
  organisationId: string,
  workspaceId: string,
  ids: readonly string[],
  publish: (data: ShiftStatementJobData) => Promise<void>,
): Promise<ShiftStatementDispatchResult> {
  const result: ShiftStatementDispatchResult = { claimed: 0, published: 0, reconciledMissing: 0, requeued: 0, publishFailed: 0 };
  if (ids.length === 0) return result;
  // T-1 / ST-02: READ ONLY from the binding SELECT on (same round trip), not a separate SET TRANSACTION READ ONLY.
  const candidates = await tenantContext.runInTenantContext(
    workerCtx(organisationId, workspaceId),
    (m) => {
      const t = businessTables(m);
      return m.query<Candidate[]>(
        // sql-injection-reviewed: interpolates a module-level SQL constant / constant fragment; every request value is a bound $n parameter.
        `SELECT id, organisation_id, workspace_id, statement_status FROM ${t.payroll_record} WHERE ${DUE_SQL} AND id = ANY($1::uuid[]) ORDER BY approved_at, id LIMIT 200`,
        [[...ids]],
      );
    },
    { readOnly: true },
  );
  await claimAndPublishCandidates(tenantContext, candidates, publish, result);
  return result;
}

/**
 * The BullMQ `add()` arguments for one claimed statement (jobId carries the dispatch generation; attempts 1 — retries are
 * the dispatcher's; the X3.4 retention every queue shares, `QUEUE_RETENTION`). Used only by specs, as an independent
 * expectation: both publishers build the job with `shiftStatementJob` (shift-statement-enqueue.ts), which is asserted
 * identical to this (shift-statement.job.spec.ts, queue-registry-worker.spec.ts).
 */
export function shiftStatementJobOptions(data: ShiftStatementJobData) {
  return [
    SHIFT_STATEMENT_JOB_NAME,
    data,
    {
      jobId: `shift-statement.${data.payrollRecordId}.gen.${data.generation}`, attempts: 1,
      removeOnComplete: { age: QUEUE_RETENTION.completedMaxAgeSeconds, count: QUEUE_RETENTION.completedMaxCount },
      removeOnFail: { age: QUEUE_RETENTION.failedMaxAgeSeconds, count: QUEUE_RETENTION.failedMaxCount },
    },
  ] as const;
}

/** The per-row CAS claim + publish of the per_scope dispatcher (unchanged), shared by both claim modes. */
async function claimAndPublishCandidates(
  tenantContext: TenantContextService,
  candidates: readonly Candidate[],
  publish: (data: ShiftStatementJobData) => Promise<void>,
  result: ShiftStatementDispatchResult,
): Promise<void> {
  for (const c of candidates) {
    const generation = await tenantContext.runInTenantContext(workerCtx(c.organisation_id, c.workspace_id), async (m) => {
      const t = businessTables(m);
      const [rows] = (await m.query(
        // sql-injection-reviewed: interpolates a module-level SQL constant / constant fragment; every request value is a bound $n parameter.
        `UPDATE ${t.payroll_record} SET statement_status = 'queued', statement_dispatch_generation = statement_dispatch_generation + 1,
                statement_queued_at = now(), statement_processing_at = NULL, updated_at = now()
          WHERE id = $1 AND ${DUE_SQL}
          RETURNING statement_dispatch_generation AS generation`,
        [c.id],
      )) as [Array<{ generation: number }>, number];
      return rows[0]?.generation ?? null;
    });
    if (generation === null) continue; // another dispatcher claimed it, or it is no longer due
    result.claimed += 1;
    if (c.statement_status === 'none') result.reconciledMissing += 1;
    else if (c.statement_status !== 'pending') result.requeued += 1;
    try {
      await publish({ payrollRecordId: c.id, organisationId: c.organisation_id, workspaceId: c.workspace_id, generation });
      result.published += 1;
    } catch (error) {
      // The claim is committed: the lease expiry re-queues it once the queue is reachable again.
      result.publishFailed += 1;
      logger.warn(`shift statement ${c.id}: publish failed, will be re-queued after the lease: ${(error as Error).name}`);
    }
  }
}

export interface ShiftStatementProcessorDeps {
  tenantContext: TenantContextService;
  files: FileService;
  notifications: NotificationService;
  audit?: AuditService;
  /**
   * Test seam: replaces the renderer. It receives the same data-in document production passes to `renderReportPdf`
   * (owner decision D1). Production never passes it.
   */
  render?: (doc: ReportDocument) => Promise<Buffer>;
  /**
   * Idle-quiet B1: told, AFTER the failure / deferral is committed, how long until the dispatcher may hand the record out
   * again (a failed attempt: statement_attempts × SHIFT_STATEMENT_RETRY_BACKOFF_MINUTES; a deferred one: the
   * SHIFT_STATEMENT_LEASE_MINUTES lease), so the consumer can wake the dispatcher then instead of waiting for the safety
   * sweep. The retry rule itself (DUE_SQL) is unchanged. Not called when the attempt cap is reached.
   */
  onRetryDue?: (dueInMs: number) => void;
}

export type ShiftStatementOutcome = 'generated' | 'stale' | 'failed' | 'deferred';

/**
 * BullMQ CONSUMER: one job = one record at one dispatch generation. Steps: (1) row lock + generation check → mark
 * `processing`; (2) render + upload outside any transaction; (3) one transaction: row lock, re-check (same generation,
 * still no file, still approved), claim UNIQUE worker event `shift-statement:<id>`, register the file, mark `generated`,
 * notify the staff member, set `statement_notified_at` only if the in-app row really exists, audit. Any failure rolls
 * that transaction back, drops the uploaded object and records `failed` (safe code) for the dispatcher to retry.
 * Never throws for a business failure, so BullMQ does not retry on its own: retries are the dispatcher's, counted.
 */
export async function processShiftStatementJob(data: ShiftStatementJobData, deps: ShiftStatementProcessorDeps): Promise<ShiftStatementOutcome> {
  const ctx = workerCtx(data.organisationId, data.workspaceId);
  let uploaded: Awaited<ReturnType<FileService['putObject']>> | null = null;
  try {
    const prepared = await deps.tenantContext.runInTenantContext(ctx, async (m) => {
      const t = businessTables(m);
      const [locked] = await m.query(
        `SELECT statement_status, statement_dispatch_generation, statement_file_id, status FROM ${t.payroll_record} WHERE id = $1 FOR UPDATE`, [data.payrollRecordId]);
      if (!locked || locked.statement_file_id || locked.statement_dispatch_generation !== data.generation
        || !['queued', 'processing'].includes(locked.statement_status) || !['approved', 'processing', 'paid'].includes(locked.status)) return null;
      await m.query(`UPDATE ${t.payroll_record} SET statement_status = 'processing', statement_processing_at = now(), updated_at = now() WHERE id = $1`, [data.payrollRecordId]);
      return loadStatementData(m, data.payrollRecordId);
    });
    if (!prepared) return 'stale';

    // Data in, PDF out: renderReportPdf builds the ONE view-model and renders it natively.
    const doc: ReportDocument = { kind: 'approved-shift-statement', data: prepared.data };
    const buffer = deps.render ? await deps.render(doc) : await renderReportPdf(doc);
    uploaded = await deps.files.putObject({
      kind: FileKind.APPROVED_SHIFT_STATEMENT_PDF, organisationId: data.organisationId, workspaceId: data.workspaceId,
      resourceType: 'payroll_record', resourceId: data.payrollRecordId, buffer,
      filename: `approved-shift-statement-${prepared.data.statementReference}.pdf`,
    });
    const upload = uploaded;

    const done = await deps.tenantContext.runInTenantContext(ctx, async (m) => {
      const t = businessTables(m);
      const [locked] = await m.query(
        `SELECT statement_status, statement_dispatch_generation, statement_file_id, status FROM ${t.payroll_record} WHERE id = $1 FOR UPDATE`, [data.payrollRecordId]);
      if (!locked || locked.statement_file_id || locked.statement_dispatch_generation !== data.generation || locked.statement_status !== 'processing'
        || !['approved', 'processing', 'paid'].includes(locked.status)) return false;
      const eventId = await claimWorkerEvent(m, { organisationId: data.organisationId, workspaceId: data.workspaceId,
        eventKey: `shift-statement:${data.payrollRecordId}`, eventType: 'shift-statement', entityType: 'payroll_record', entityId: data.payrollRecordId });
      if (!eventId) return false;
      const file = await deps.files.registerAvailable(m, upload);
      await m.query(
        `UPDATE ${t.payroll_record} SET statement_status = 'generated', statement_file_id = $2, statement_generated_at = now(), statement_error = NULL, updated_at = now() WHERE id = $1`,
        [data.payrollRecordId, file.id]);
      const notified = await notifyStaff(m, deps.notifications, data, prepared.staffUserId, prepared.data);
      if (notified) await m.query(`UPDATE ${t.payroll_record} SET statement_notified_at = now() WHERE id = $1`, [data.payrollRecordId]);
      if (deps.audit) {
        await deps.audit.record(m, { organisationId: data.organisationId, userId: '' }, AuditAction.SHIFT_STATEMENT_GENERATED, {
          entityType: 'payroll_record', entityId: data.payrollRecordId, actorUserId: null,
          metadata: { fileId: file.id, sizeBytes: file.sizeBytes, sha256: file.sha256, notified, generation: data.generation },
        });
      }
      await completeWorkerEvent(m, eventId);
      return true;
    });
    if (!done) { await deps.files.discardUnregistered(upload); return 'stale'; }
    return 'generated';
  } catch (error) {
    if (uploaded) await deps.files.discardUnregistered(uploaded).catch(() => undefined);
    // Part D review P3: the record's workspace is blocked by a failed upgrade step: PAUSE. No failure is recorded (no attempt
    // counted); the record stays queued and the dispatcher hands it out again once the workspace is unblocked.
    if (isWorkspaceUpgrading(error)) {
      deps.onRetryDue?.(SHIFT_STATEMENT_LEASE_MINUTES * 60_000);
      return 'deferred';
    }
    logger.warn(`shift statement ${data.payrollRecordId} generation ${data.generation} failed: ${(error as Error).name}`);
    const attempts = await recordFailure(data, deps, error).catch(() => null);
    if (attempts !== null && attempts < SHIFT_STATEMENT_MAX_ATTEMPTS) deps.onRetryDue?.(attempts * SHIFT_STATEMENT_RETRY_BACKOFF_MINUTES * 60_000);
    return 'failed';
  }
}

async function loadStatementData(m: EntityManager, recordId: string): Promise<{ data: ApprovedShiftStatementData; staffUserId: string }> {
  const t = businessTables(m);
  const [r] = await m.query(
    // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
    `SELECT pr.id, pr.organisation_id, pr.workspace_id, pr.worked_minutes, pr.pay_rate_pence, pr.amount_pence, pr.approved_at,
            a.clock_in_at, a.clock_out_at, COALESCE(a.break_minutes, sa.break_minutes, s.break_minutes) AS break_minutes,
            sp.staff_ref, sp.user_id AS staff_user_id, u.first_name, u.last_name, v.name AS venue_name, jr.name AS role_name,
            ${assignmentTimeSql().start} AS starts_at, ${assignmentTimeSql().end} AS ends_at,
            (SELECT au.first_name || ' ' || au.last_name FROM core."user" au WHERE au.id = pr.approved_by) AS approved_by_name,
            o.name AS org_name, o.timezone, mw.name AS workspace_name
       FROM ${t.payroll_record} pr
       JOIN ${t.attendance} a ON a.id = pr.attendance_id
       JOIN ${t.shift_assignment} sa ON sa.id = a.shift_assignment_id
       JOIN ${t.shift} s ON s.id = pr.shift_id
       JOIN ${t.venue} v ON v.id = s.venue_id
       JOIN ${t.job_role} jr ON jr.id = s.job_role_id
       JOIN ${t.staff_profile} sp ON sp.id = pr.staff_profile_id
       JOIN core."user" u ON u.id = sp.user_id
       JOIN core.organisation o ON o.id = pr.organisation_id
       LEFT JOIN core.manager_workspace mw ON mw.id = pr.workspace_id
      WHERE pr.id = $1`,
    [recordId],
  );
  const timezone = (r.timezone as string | null) || 'Europe/London';
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  const startsAt = iso(r.starts_at)!;
  const payableMinutes = Number(r.worked_minutes);
  const breakMinutes = r.break_minutes == null ? null : Number(r.break_minutes);
  // Agency calendar allocation of the scheduled start date (Europe/London); unallocated → "To be confirmed".
  const allocation = (await allocateRecords(m, { organisationId: r.organisation_id, workspaceId: r.workspace_id }, [{ id: r.id, startsAt }])).get(r.id);
  const period = allocation?.period ?? null;
  const late = allocation?.status === 'carried_forward' && allocation.originalPeriod ? ` (late approval — work date in ${periodLabel(allocation.originalPeriod)})` : '';
  // Owner decision 4: the record's holiday pay as frozen at approval (Worker RLS reads it; no row or provider = no line).
  const [hp] = await m.query(
    `SELECT mode, rate_bps, holiday_pay_pence FROM core.payroll_record_holiday_pay WHERE payroll_record_id = $1 AND organisation_id = $2 AND workspace_id = $3`,
    [r.id, r.organisation_id, r.workspace_id],
  );
  const holidayPay = hp?.mode === 'rolled_up'
    ? { rateBps: Number(hp.rate_bps), pence: assertSafePence(Number(hp.holiday_pay_pence), 'payroll_record_holiday_pay.holiday_pay_pence') }
    : null;
  return {
    staffUserId: r.staff_user_id,
    data: {
      statementReference: shiftStatementReference(r.id, startsAt, timezone),
      employerName: r.org_name,
      workspaceName: r.workspace_name ?? null,
      staffName: `${r.first_name} ${r.last_name}`,
      staffRef: r.staff_ref ?? null,
      venueName: r.venue_name,
      roleName: r.role_name,
      scheduledStart: startsAt,
      scheduledEnd: iso(r.ends_at)!,
      clockInAt: iso(r.clock_in_at),
      clockOutAt: iso(r.clock_out_at),
      breakMinutes,
      breakPaid: breakPaidFromFigures(iso(r.clock_in_at), iso(r.clock_out_at), breakMinutes, payableMinutes),
      payableMinutes,
      // bigint columns arrive as strings: enter pence through money.ts's assertSafePence, so a value outside Number's
      // exact range fails the statement closed (retried and audited as a failure) instead of printing a rounded amount.
      payRatePence: assertSafePence(Number(r.pay_rate_pence), 'payroll_record.pay_rate_pence'),
      amountPence: assertSafePence(Number(r.amount_pence), 'payroll_record.amount_pence'),
      holidayPay,
      approvedAt: iso(r.approved_at)!,
      approvedByName: r.approved_by_name ?? null,
      payrollPeriodLabel: period ? `${periodLabel(period)}${late}` : null,
      paydayLabel: period ? paydayLabel(period.payday) : null,
      timezone,
      generatedAt: new Date().toISOString(),
    },
  };
}

/** Creates the staff notification (preference-gated, org-suspension aware) and reports whether an in-app row now exists. */
async function notifyStaff(m: EntityManager, notifications: NotificationService, job: ShiftStatementJobData, staffUserId: string, d: ApprovedShiftStatementData): Promise<boolean> {
  await notifications.notify(m, {
    organisationId: job.organisationId,
    userId: staffUserId,
    type: NotificationType.SHIFT_STATEMENT_READY,
    title: 'Approved Shift Statement available',
    message: `${d.venueName} · ${new Intl.DateTimeFormat('en-GB', { timeZone: d.timezone, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(d.scheduledStart))} · ${formatPence(d.amountPence)} approved gross`,
    relatedEntityType: 'payroll_record',
    relatedEntityId: job.payrollRecordId,
  });
  const rows = await m.query(`SELECT 1 FROM core.notification WHERE user_id = $1 AND type = $2 AND related_entity_id = $3 LIMIT 1`,
    [staffUserId, NotificationType.SHIFT_STATEMENT_READY, job.payrollRecordId]);
  return rows.length > 0;
}

/**
 * The fixed, non-personal code stored in `statement_error` and the SHIFT_STATEMENT_FAILED audit metadata for a failed
 * generation: `error_<CODE>` for an error carrying an upper-case `code` (a driver code such as "23505", or a renderer
 * code), the renderer's own code when it already has that shape (the native renderer's `error_PDF_NATIVE_*`,
 * `error_PDF_RENDER_TIMEOUT`, …: a native failure stays visible and attributable, never a silent Chromium fallback), and
 * `generation_failed` for anything else. Never a message, never caller-controlled free text.
 */
export function statementFailureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code !== 'string') return 'generation_failed';
  if (/^error_[A-Z0-9_]{1,40}$/.test(code)) return code;
  return /^[A-Z0-9_]{1,40}$/.test(code) ? `error_${code}` : 'generation_failed';
}

/** Records the failed attempt. Returns the record's attempt count after it (idle-quiet B1: its retry time), or null when nothing was updated. */
async function recordFailure(job: ShiftStatementJobData, deps: ShiftStatementProcessorDeps, error: unknown): Promise<number | null> {
  const safe = statementFailureCode(error);
  return deps.tenantContext.runInTenantContext(workerCtx(job.organisationId, job.workspaceId), async (m) => {
    const t = businessTables(m);
    const [rows, n] = (await m.query(
      `UPDATE ${t.payroll_record} SET statement_status = 'failed', statement_attempts = statement_attempts + 1, statement_error = $3, updated_at = now()
        WHERE id = $1 AND statement_dispatch_generation = $2 AND statement_file_id IS NULL AND statement_status IN ('queued','processing')
        RETURNING statement_attempts`,
      [job.payrollRecordId, job.generation, safe],
    )) as [Array<{ statement_attempts: number }>, number];
    if (n && deps.audit) {
      await deps.audit.record(m, { organisationId: job.organisationId, userId: '' }, AuditAction.SHIFT_STATEMENT_FAILED, {
        entityType: 'payroll_record', entityId: job.payrollRecordId, actorUserId: null, metadata: { code: safe, generation: job.generation },
      });
    }
    const attempts = Number(rows?.[0]?.statement_attempts);
    return n && Number.isInteger(attempts) ? attempts : null;
  });
}
