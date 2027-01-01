import { EmailOutboxJobType, EmailOutboxJobTypeType, EmailOutboxStatus } from '@rab/shared';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { EmailOutbox } from '../identity/entities';
import { AfterCommitPublisher } from '../after-commit/after-commit-publisher';
import { OutboxDispatchWakeService } from '../../worker-shared/dispatch-wake/outbox-dispatch-wake.service';

/** Bound on fast publishes held for ONE transaction (account emails write one row each; beyond it the dispatcher publishes). */
export const EMAIL_FAST_PUBLISH_MAX_PER_TRANSACTION = 200;
/** Process-wide bound on deferred fast publishes in flight (each is also bounded by the producer's `boundedPublish`, 3 s). */
export const EMAIL_FAST_PUBLISH_MAX_IN_FLIGHT = 500;

/**
 * The publish a caller hands in (`EmailQueueService.publish`): the row's own committed ids, never client input. Recruit §9:
 * the third argument is the row's own `jobType` (when the row object carries it), which `EmailQueueService` checks against
 * its fixed URGENT_EMAIL_KINDS allow-list.
 */
export type EmailFastPublish = (emailOutboxId: string, organisationId: string, jobType?: string) => Promise<void>;

/** The row fields a fast publish uses: ids, plus the job type when the caller's row object has it. */
type FastPublishRow = Pick<EmailOutbox, 'id' | 'organisationId'> & { jobType?: string };

/**
 * F1 (Wave 1 lane S, migration EmailOutboxSecretBodyScrub1786719710000): job types whose rendered body ALWAYS carries a
 * bearer link token (account activation/invitation, password reset — self-service and admin-triggered —, member invitation).
 */
export const SECRET_BEARING_EMAIL_JOB_TYPES: ReadonlySet<string> = new Set<string>([
  EmailOutboxJobType.ACCOUNT_INVITATION,
  EmailOutboxJobType.PASSWORD_RESET,
  EmailOutboxJobType.MEMBER_INVITATION,
  EmailOutboxJobType.ORGANISATION_INVITATION,
]);

/** Any `token=` query parameter (`?token=`, `&token=`, HTML-escaped `&amp;token=`). Every token link this codebase renders uses it. */
const TOKEN_QUERY_PARAMETER = /[?&;]token=/i;

/**
 * Whether an outbox row's rendered body carries a secret (a bearer link token) and must therefore not outlive delivery.
 * The ONE rule, mirrored exactly by the database trigger `core.email_outbox_scrub_secret_body()` (the backstop for every
 * other writer): a secret-bearing job type, or any other email — e.g. the email-change verification, a NOTIFICATION —
 * whose body contains a `token=` query parameter. The worker clears such a body in the same write that makes the row
 * terminal (SENT / FAILED / CANCELLED); unsent rows keep it so retries still work.
 */
export function emailBodyCarriesSecret(row: { jobType: string; renderedHtml?: string | null; renderedText?: string | null }): boolean {
  if (SECRET_BEARING_EMAIL_JOB_TYPES.has(row.jobType)) return true;
  return TOKEN_QUERY_PARAMETER.test(row.renderedHtml ?? '') || TOKEN_QUERY_PARAMETER.test(row.renderedText ?? '');
}

export interface EnqueueEmailParams {
  organisationId: string;
  jobType: EmailOutboxJobTypeType;
  recipientEmail: string;
  targetUserId?: string;
  /** Workspace scope of the attachment (report emails). Ordinary account emails omit it. */
  workspaceId?: string | null;
  accountInviteId?: string;
  passwordResetTokenId?: string;
  /** `MEMBER_INVITATION` only — the pending invitation this email delivers (there is no target user yet). */
  memberInvitationId?: string;
  /** `ORGANISATION_INVITATION` only — the pending CEO invitation this email delivers (no organisation or user yet). */
  organisationInvitationId?: string;
  rendered: { subject: string; html?: string; text?: string };
  createdBy?: string | null;
  /**
   * A file ALREADY durably stored (a `stored_file` row) by the caller. Only the file ID travels: the send processor
   * reloads the row under RLS, re-reads the bytes from object storage and verifies their SHA-256 before attaching.
   * Never a path, an object key or bytes.
   */
  attachment?: { fileId: string; filename: string };
}

/**
 * The durable-write side of the transactional outbox — every caller wraps
 * `enqueue()` inside their OWN already-open `runInTenantContext` transaction
 * (never opens one itself, matching `AuditService.record()`'s established
 * shape), so the outbox row commits atomically with whatever business state
 * it accompanies. If that transaction commits, this row exists durably —
 * see `email-outbox.entity.ts`'s own doc comment for why that's the whole
 * point.
 *
 * This service only ever writes PENDING rows and reads by id — it never
 * publishes to BullMQ itself (that's `EmailDispatcher`, running from the
 * worker process on its own schedule, deliberately decoupled so a Redis
 * hiccup at enqueue time can never lose a durably-committed row) and never
 * sends email itself (that's `EmailSendProcessor`).
 */
@Injectable()
export class EmailOutboxService {
  private readonly logger = new Logger(EmailOutboxService.name);
  /**
   * The engine after-commit mechanism (#35, D-Q4b) for `publishAfterCommit`: a fast publish registered inside a
   * transaction fires only after its OUTERMOST commit and is discarded by any rollback on it.
   */
  private readonly afterCommit = new AfterCommitPublisher({
    maxPerTransaction: EMAIL_FAST_PUBLISH_MAX_PER_TRANSACTION,
    maxInFlight: EMAIL_FAST_PUBLISH_MAX_IN_FLIGHT,
    // Unreachable in practice (the task is tryFastPublish, which never rejects); kept so a future change cannot throw silently.
    failureMessage: (name) => `fast publish failed (${name}); the dispatcher will publish the row`,
    logger: this.logger,
  });

  /**
   * Idle-quiet B1: every PENDING row written here wakes the email dispatcher after the caller's transaction commits (never
   * inside it; a rollback wakes nothing). Optional: without it (a context that does not import OutboxDispatchWakeModule)
   * the row waits for the dispatcher's safety sweep.
   */
  constructor(@Optional() @Inject(OutboxDispatchWakeService) private readonly dispatchWake?: OutboxDispatchWakeService) {}

  async enqueue(manager: EntityManager, params: EnqueueEmailParams): Promise<EmailOutbox> {
    const row = manager.create(EmailOutbox, {
      organisationId: params.organisationId,
      jobType: params.jobType,
      status: EmailOutboxStatus.PENDING,
      recipientEmail: params.recipientEmail,
      targetUserId: params.targetUserId,
      accountInviteId: params.accountInviteId,
      passwordResetTokenId: params.passwordResetTokenId,
      memberInvitationId: params.memberInvitationId ?? null,
      organisationInvitationId: params.organisationInvitationId ?? null,
      renderedSubject: params.rendered.subject,
      renderedHtml: params.rendered.html,
      renderedText: params.rendered.text,
      createdBy: params.createdBy ?? undefined,
      attachmentFileId: params.attachment?.fileId,
      workspaceId: params.workspaceId ?? undefined,
      attachmentFilename: params.attachment?.filename,
    });
    const saved = await manager.save(row);
    this.dispatchWake?.afterCommit(manager, 'email');
    return saved;
  }

  /**
   * Best-effort, low-latency fast path — called right after the enclosing
   * transaction commits (never from inside it: publishing to Redis is a
   * network call, and doing it inside the DB transaction would just
   * reintroduce the exact "external call blocks the request" problem this
   * whole design exists to remove). A failure here is NEVER surfaced to the
   * HTTP caller and never retried inline — the row is already durably
   * PENDING regardless, and the dispatcher's own poll loop is the real
   * backstop that makes this optional rather than load-bearing. See
   * `email-dispatch.job.ts`'s own doc comment for the other half of this.
   *
   * A caller still INSIDE the transaction that wrote the row uses `publishAfterCommit` instead.
   */
  async tryFastPublish(publish: EmailFastPublish, row: FastPublishRow): Promise<void> {
    try {
      // The job type only when the row carries one (callers that hand in bare ids are called exactly as before).
      await (row.jobType === undefined ? publish(row.id, row.organisationId) : publish(row.id, row.organisationId, row.jobType));
    } catch (error) {
      this.logger.warn(`Fast-path publish failed for outbox row ${row.id} — the dispatcher's poll loop will pick it up.`, error as Error);
    }
  }

  /**
   * The fast path for a row written in `manager`'s STILL-OPEN transaction (the caller wrote it with `enqueue(manager, …)`
   * and has not committed yet). Publishing right away would let the Worker run the job before COMMIT, find no row, and
   * spend a BullMQ retry on "not visible yet" (seen in the 2026-11-04 staging soak). So:
   *
   *  - Inside an open transaction: registered through `AfterCommitPublisher` and run only after the OUTERMOST commit
   *    (a savepoint release is not a commit); ANY rollback on that transaction discards it, so nothing is ever published
   *    for a row that does not exist. Beyond the per-transaction bound it is not registered and the dispatcher publishes
   *    the row on its next pass, exactly as when a fast publish fails.
   *  - No open transaction (no QueryRunner, released, or not in a transaction): the row is already committed, so it is
   *    published now — today's behaviour.
   *
   * Never throws, never awaits Redis, never touches the database: the caller's transaction, its result and its timing do
   * not depend on it (the commit broadcast does not wait for the publish either). The job is the same
   * `email-outbox.<id>.attempt.0` the dispatcher adds, and the processor's "not visible yet" retry stays as the safety net.
   */
  publishAfterCommit(manager: EntityManager, publish: EmailFastPublish, row: FastPublishRow): void {
    // Copied now: the task must publish the ids of the row this transaction wrote, whatever later happens to `row`.
    const target: FastPublishRow = { id: row.id, organisationId: row.organisationId, ...(row.jobType ? { jobType: row.jobType } : {}) };
    const runner = manager.queryRunner;
    if (!runner || runner.isReleased || !runner.isTransactionActive) {
      void this.tryFastPublish(publish, target);
      return;
    }
    this.afterCommit.defer(manager, () => this.tryFastPublish(publish, target));
  }
}
