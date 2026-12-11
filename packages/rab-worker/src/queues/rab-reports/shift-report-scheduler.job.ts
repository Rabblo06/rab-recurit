import { effectiveAssignmentBreakMinutes, effectiveAssignmentTime } from '@rab/server/modules/scheduling/utils/assignment-time';
import { EmailOutboxJobType, ShiftStatus } from '@rab/shared';
import { Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { EmailOutboxService } from '@rab/server/engine/core-modules/email/email-outbox.service';
import { AuditAction, AuditService } from '@rab/server/engine/core-modules/audit/audit.service';
import { FileKind } from '@rab/server/engine/core-modules/storage/file-kinds';
import { FileService } from '@rab/server/engine/core-modules/storage/file.service';
import { PermissionsService } from '@rab/server/engine/core-modules/permissions/permissions.service';
import { businessTables } from '@rab/server/engine/core-modules/tenant/business-tables';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { AttendanceQrService } from '@rab/server/modules/attendance/services/attendance-qr.service';
import { QrImageService } from '@rab/server/modules/attendance/services/qr-image.service';
import { ShiftReport } from '@rab/server/modules/attendance/entities/shift-report.entity';
import { PreShiftReportData } from '@rab/server/modules/attendance/templates/pre-shift-report.html';
import { loadDocumentShiftInfo } from '@rab/server/modules/attendance/templates/document-context';
import { Shift } from '@rab/server/modules/scheduling/entities/shift.entity';
import { withAdvisoryLock } from '../../core/locking/advisory-lock';
import { errorCodeSuffix, renderReportPdf } from './render-pdf.util';
import { discoverInWorkspaces } from '../../core/database/workspace-discovery';
import { renderRosterEmail } from './report-email-content';
import { REPORT_EMAIL_REASON_ORGANISATION_SUSPENDED, selectReportRecipients } from './report-recipients';
import { isNotYetRoutableWorkspace } from '../../core/database/workspace-routing';

const logger = new Logger('ShiftReportSchedulerJob');

/**
 * Pre-shift roster+QR report (Parts 10, 38-41). Same two-phase shape as
 * `shift-monitor.job.ts` — a read-only crewflow workspace scan finds candidates, each
 * candidate is then re-loaded and processed under its own `crewflow`-scoped
 * transaction via `runScopedForOrg`... except this job's actual work
 * (PDF render + email enqueue) needs its OWN transaction boundary
 * separate from the read that finds the assignments/venue, since a long
 * PDF render should not hold a Postgres transaction open. The scoped
 * read/write here is therefore split into two short `runInTenantContext`
 * calls per candidate (load data, then persist result) rather than one
 * long one wrapping the render — deliberate, not an oversight.
 *
 * Idempotency / multi-worker safety: the scan condition (`sr.id IS NULL OR
 * sr.status = 'pending' OR sr.pre_shift_pdf_generated_at < s.updated_at`)
 * makes a handled candidate stop matching. Discovery may overlap freely;
 * processing itself is guarded per shift by a
 * session-level advisory lock (`withAdvisoryLock`), the need is re-verified
 * after the lock is taken, and the row-locked persist transaction re-checks
 * it again before enqueueing any email — so two workers produce one PDF and
 * one set of emails.
 */


interface ScanCandidate {
  shift_id: string;
  organisation_id: string;
  workspace_id: string | null;
}

export interface ShiftReportSchedulerResult {
  generated: number;
  /** Another worker held this shift's lock — it is generating it, so this worker correctly did nothing. */
  skippedLocked: number;
  failed: number;
}

/**
 * D-Q4a (refactor only, no behaviour change): discovery for ONE workspace, then the unchanged per-shift processing
 * (`processShiftReportCandidates`: per shift the session advisory lock `shift_report:<id>` on `lockDataSource`, which the
 * Worker gives as the DIRECT DataSource, then the render/persist). The combined shift scan calls the same two functions
 * and keeps the direct DataSource for the lock; `runShiftReportSchedulerCycle` stays the separate-mode entry.
 */
export type ShiftReportCandidate = ScanCandidate;

export async function discoverShiftReportCandidates(manager: EntityManager, reportAvailableBeforeMinutes: number, organisationId?: string): Promise<ShiftReportCandidate[]> {
  // SQL-injection lint (owner login): the window is a bound integer parameter, never text spliced into the interval literal.
  if (!Number.isInteger(reportAvailableBeforeMinutes) || reportAvailableBeforeMinutes < 0) throw new Error('reportAvailableBeforeMinutes must be a non-negative integer.');
  const t = businessTables(manager);
  return await manager.query<ScanCandidate[]>(
    `
        SELECT s.id AS shift_id, s.organisation_id, s.workspace_id
        FROM ${t.shift} s
        LEFT JOIN ${t.shift_report} sr ON sr.shift_id = s.id
        WHERE s.status NOT IN ('cancelled', 'completed', 'draft')
          AND s.starts_at <= now() + make_interval(mins => $2::int)
          AND s.ends_at > now()
          AND ($1::uuid IS NULL OR s.organisation_id = $1::uuid)
          AND (
            sr.id IS NULL
            OR sr.status = 'pending'
            OR sr.pre_shift_pdf_generated_at < s.updated_at
          )
        ORDER BY s.starts_at ASC
        LIMIT 200
      `,
    [organisationId ?? null, reportAvailableBeforeMinutes],
  );
}

export async function runShiftReportSchedulerCycle(
  ownerDataSource: DataSource,
  tenantContext: TenantContextService,
  attendanceQr: AttendanceQrService,
  qrImage: QrImageService,
  emailOutbox: EmailOutboxService,
  files: FileService,
  reportAvailableBeforeMinutes: number,
  options: { organisationId?: string; audit?: AuditService } = {},
): Promise<ShiftReportSchedulerResult> {
  const candidates = await discoverInWorkspaces(
    ownerDataSource,
    tenantContext,
    (manager) => discoverShiftReportCandidates(manager, reportAvailableBeforeMinutes, options.organisationId),
    options.organisationId,
  );
  return processShiftReportCandidates(ownerDataSource, tenantContext, attendanceQr, qrImage, emailOutbox, files, candidates, options.audit);
}

export async function processShiftReportCandidates(
  lockDataSource: DataSource,
  tenantContext: TenantContextService,
  attendanceQr: AttendanceQrService,
  qrImage: QrImageService,
  emailOutbox: EmailOutboxService,
  files: FileService,
  candidates: readonly ShiftReportCandidate[],
  audit?: AuditService,
): Promise<ShiftReportSchedulerResult> {
  let generated = 0;
  let skippedLocked = 0;
  let failed = 0;

  for (const candidate of candidates) {
    // One failing shift (bad data, renderer down) must not block every shift behind it.
    try {
      const outcome = await withAdvisoryLock(lockDataSource, `shift_report:${candidate.shift_id}`, () =>
        generatePreShiftReport(candidate, tenantContext, attendanceQr, qrImage, emailOutbox, files, audit),
      );
      if (!outcome.acquired) skippedLocked += 1;
      else if (outcome.value) generated += 1;
    } catch (error) {
      // Part D review P3: a workspace blocked by a failed upgrade step pauses (picked up again once unblocked), never a failure.
      if (isNotYetRoutableWorkspace(error)) continue;
      failed += 1;
      logger.warn(`pre-shift report for shift ${candidate.shift_id} failed, will retry next tick: ${(error as Error).message}${errorCodeSuffix(error)}`);
    }
  }

  return { generated, skippedLocked, failed };
}

/**
 * Mirrors the scan predicate: never generated, still pending, or the shift
 * changed after the last generation.
 *
 * PHASE 5: the discovery scan's own WHERE clause already excludes
 * cancelled/completed/draft shifts, but neither of this job's two
 * per-candidate re-checks (before rendering, before persisting/emailing)
 * previously repeated that exclusion — a cancellation landing in the window
 * between the discovery scan and either re-check would still render and
 * email an active-looking roster+QR PDF for a shift that no longer needs
 * one. Folding the SAME status exclusion in here, the one function both
 * re-checks already call, closes that window without duplicating the
 * condition a third time.
 */
function reportNeedsGeneration(report: ShiftReport | null, shift: Shift): boolean {
  if (shift.status === ShiftStatus.CANCELLED || shift.status === ShiftStatus.COMPLETED || shift.status === ShiftStatus.DRAFT) return false;
  if (!report || report.status === 'pending') return true;
  return !!report.preShiftPdfGeneratedAt && report.preShiftPdfGeneratedAt.getTime() < shift.updatedAt.getTime();
}

async function generatePreShiftReport(
  candidate: ScanCandidate,
  tenantContext: TenantContextService,
  attendanceQr: AttendanceQrService,
  qrImage: QrImageService,
  emailOutbox: EmailOutboxService,
  files: FileService,
  audit?: AuditService,
): Promise<boolean> {
  const prepared = await tenantContext.runInTenantContext(
    { organisationId: candidate.organisation_id, workspaceId: candidate.workspace_id, userId: '', role: '', actorType: 'worker' },
    async (manager) => {
      const shift = await manager.findOne(Shift, { where: { id: candidate.shift_id } });
      if (!shift) return null;
      // Re-verified AFTER taking the shift's lock: another worker may have generated it since this worker's scan.
      const existing = await manager.findOne(ShiftReport, { where: { shiftId: candidate.shift_id } });
      if (!reportNeedsGeneration(existing, shift)) return null;

      const info = await loadDocumentShiftInfo(manager, shift, new Date());
      const venueName = info.venueName;
      const roleName = info.roleName;

      const t = businessTables(manager);
      const staffRows = await manager.query(
        `SELECT sa.period, sa.break_minutes AS assignment_break_minutes, sp.staff_ref, u.first_name, u.last_name
           FROM ${t.shift_assignment} sa
           JOIN ${t.staff_profile} sp ON sp.id = sa.staff_profile_id
           JOIN core."user" u ON u.id = sp.user_id
          WHERE sa.shift_id = $1 AND sa.status = 'confirmed'
          ORDER BY u.first_name, u.last_name, sa.id`,
        [shift.id],
      );

      const qrToken = attendanceQr.sign(shift);
      const qrPng = await qrImage.generatePng(qrToken);

      // The data, not HTML (D1): renderReportPdf derives either renderer's output from it through the shared view-model.
      const data: PreShiftReportData = {
        ...info,
        staff: staffRows.map((r: { period: string; assignment_break_minutes: number | null; staff_ref: string | null; first_name: string; last_name: string }) => ({
          name: `${r.first_name} ${r.last_name}`,
          staffRef: r.staff_ref,
          roleName,
          scheduledStart: effectiveAssignmentTime(r, shift).startsAt.toISOString(),
          scheduledEnd: effectiveAssignmentTime(r, shift).endsAt.toISOString(),
          breakMinutes: effectiveAssignmentBreakMinutes({ breakMinutes: r.assignment_break_minutes }, shift),
        })),
        qrPngBase64: qrPng.toString('base64'),
      };

      return {
        shift,
        data,
        venueName,
      };
    },
  );

  if (!prepared) return false;

  const pdfBuffer = await renderReportPdf({ kind: 'pre-shift', data: prepared.data });
  // Every generation is a NEW immutable object in shared storage; the report row points at the latest.
  const uploaded = await files.putObject({
    kind: FileKind.SHIFT_ROSTER_PDF,
    organisationId: candidate.organisation_id,
    workspaceId: candidate.workspace_id ?? null,
    resourceType: 'shift_report',
    resourceId: candidate.shift_id,
    buffer: pdfBuffer,
    filename: 'shift-attendance-sheet.pdf',
  });

  try {
    return await tenantContext.runInTenantContext(
    { organisationId: candidate.organisation_id, workspaceId: candidate.workspace_id, userId: '', role: '', actorType: 'worker' },
    async (manager) => {
      // Row-locked re-check inside the writing transaction: the emails below are enqueued at most once per generation.
      // The shift row is locked FIRST (FOR SHARE; lock order shift -> report): a concurrent rotateShiftQr (which takes the
      // row FOR UPDATE before writing) waits for this commit, so the QR version checked here is the one that gets stamped.
      const current = await manager.findOne(Shift, { where: { id: candidate.shift_id }, lock: { mode: 'pessimistic_read' } });
      let report = await manager.findOne(ShiftReport, { where: { shiftId: candidate.shift_id }, lock: { mode: 'pessimistic_write' } });
      if (!current || !reportNeedsGeneration(report, current)) {
        await files.discardUnregistered(uploaded); // someone regenerated first: this object is unreferenced
        return false;
      }
      // QR review M1: the shift changed while the PDF was rendering (e.g. a manager rotated the QR: the rendered QR is
      // already revoked). Never ship or store it: discard, and the next tick rebuilds from the current row (the report is
      // still older than the shift's updated_at, so it still needs generation).
      if (current.qrVersion !== prepared.shift.qrVersion || current.updatedAt.getTime() !== prepared.shift.updatedAt.getTime()) {
        await files.discardUnregistered(uploaded);
        return false;
      }
      if (!report) {
        report = manager.create(ShiftReport, {
          organisationId: candidate.organisation_id,
          workspaceId: candidate.workspace_id ?? undefined,
          shiftId: candidate.shift_id,
        });
      }
      report.status = 'ready';
      // The database clock, not this process's: the freshness check compares it with shift.updated_at (also database
      // time; rotateShiftQr writes clock_timestamp(), so a rotation that waited on the lock above lands strictly later).
      const [{ now: generatedAt }] = (await manager.query('SELECT now() AS now')) as Array<{ now: Date }>;
      report.preShiftPdfGeneratedAt = generatedAt;
      await manager.save(ShiftReport, report); // the report id exists from here on
      const file = await files.registerAvailable(manager, { ...uploaded, resourceId: report.id });
      report.preShiftFileId = file.id;
      await manager.save(ShiftReport, report);
      if (audit) {
        await audit.record(manager, { organisationId: candidate.organisation_id, userId: '', inspectedBy: undefined }, AuditAction.REPORT_STORED, {
          entityType: 'stored_file',
          entityId: file.id,
          metadata: { kind: file.kind, sizeBytes: file.sizeBytes, sha256: file.sha256, reportId: report.id },
          actorUserId: null,
        });
      }

      // Not calling emailOutbox.tryFastPublish here — this worker process
      // already runs email-dispatch.job.ts's own 2s poll loop, which will
      // pick up this newly-PENDING row on its very next tick regardless;
      // tryFastPublish exists for request-time latency (a human waiting
      // on an HTTP response), which doesn't apply inside a background job.
      // Recipients are chosen HERE, in the row-locked writing transaction, not when the data was first read: the PDF
      // carries the signed Shift QR, so only a recipient who is eligible right now (report-recipients.ts) gets it.
      const selection = await selectReportRecipients(manager, {
        organisationId: candidate.organisation_id,
        workspaceId: candidate.workspace_id,
        venueId: current.venueId,
      }, new PermissionsService(tenantContext));
      const rendered = renderRosterEmail(prepared.venueName);
      for (const recipient of selection.recipients) {
        await emailOutbox.enqueue(manager, {
          organisationId: candidate.organisation_id,
          jobType: EmailOutboxJobType.NOTIFICATION,
          recipientEmail: recipient.email,
          // Required: the send processor treats a missing target as "account deleted before delivery" and CANCELS the row.
          targetUserId: recipient.userId,
          workspaceId: candidate.workspace_id ?? null,
          rendered,
          attachment: { fileId: file.id, filename: 'shift-attendance-sheet.pdf' },
        });
      }
      if (selection.excluded > 0 || selection.organisationSuspended) {
        // Ids and counts only — never an address.
        logger.log(
          `pre-shift report ${report.id} (shift ${candidate.shift_id}): ${selection.recipients.length} recipient(s) queued, ` +
            `${selection.excluded} ineligible skipped${selection.organisationSuspended ? ', organisation suspended' : ''}`,
        );
      }
      if (selection.organisationSuspended && audit) {
        // S-6: the roster email is withheld while the organisation is suspended — audited (ids, job type, reason code
        // only). The PDF stays stored; nothing re-sends it on reactivation (only a later regeneration enqueues afresh).
        await audit.record(manager, { organisationId: candidate.organisation_id, userId: '', inspectedBy: undefined }, AuditAction.REPORT_EMAIL_CANCELLED, {
          entityType: 'shift_report',
          entityId: report.id,
          metadata: {
            reportId: report.id,
            shiftId: candidate.shift_id,
            fileId: file.id,
            jobType: EmailOutboxJobType.NOTIFICATION,
            reasonCode: REPORT_EMAIL_REASON_ORGANISATION_SUSPENDED,
          },
          actorUserId: null,
        });
      }
      report.preShiftPdfSentAt = selection.recipients.length > 0 ? new Date() : report.preShiftPdfSentAt;
      await manager.save(ShiftReport, report);
      return true;
    },
    );
  } catch (error) {
    // The transaction rolled back, so nothing references this object: drop it rather than leave an orphan.
    await files.discardUnregistered(uploaded);
    throw error;
  }
}

/**
 * Idle-quiet B2 — pre-shift report: report missing, pending or stale, shift not ended; due at start - window.
 * Read by core/scheduler/next-due-queries.ts after each run. READ ONLY, on the caller's RLS-bound workspace manager: the
 * time in ms until this scan's discovery above could next return a row, on the database clock (≤ 0: already overdue; NULL:
 * nothing due). It only chooses WHEN the unchanged cycle runs next; it never decides an outcome.
 */
export function nextShiftReportDueInWorkspace(manager: EntityManager, reportAvailableBeforeMinutes: number): Promise<Array<{ due_in_ms: string | number | null }>> {
  const t = businessTables(manager);
  return manager.query(
    `SELECT EXTRACT(EPOCH FROM (min(s.starts_at - make_interval(mins => $1::int)) - clock_timestamp())) * 1000 AS due_in_ms
         FROM ${t.shift} s
         LEFT JOIN ${t.shift_report} sr ON sr.shift_id = s.id
        WHERE s.status NOT IN ('cancelled', 'completed', 'draft')
          AND s.ends_at > now()
          AND (
            sr.id IS NULL
            OR sr.status = 'pending'
            OR sr.pre_shift_pdf_generated_at < s.updated_at
          )`,
    [reportAvailableBeforeMinutes],
  );
}
