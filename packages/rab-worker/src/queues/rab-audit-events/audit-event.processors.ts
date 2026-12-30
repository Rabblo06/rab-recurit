import { Job } from 'bullmq';

import { createSecurityAuditSink, SecurityAuditSink, securityAuditSinkConfig } from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';
import { ackPending } from '../../core/audit-ship/audit-ship-outbox-calls';
import { runScopedForOrg } from '../../core/database/scoped-job';
import { Process, Processor } from '../../core/scheduler/decorators';
import { CONSUMER_QUEUES } from '../../core/scheduler/queue-registry';
import { WorkerDependencies } from '../../core/scheduler/worker-dependencies';
import { AUDIT_PREAUTH_JOB_NAME } from '@rab/server/engine/worker-shared/audit-event.contract';
import { AuditEventShipOutcome, readAuditRowForShipping, shipAuditEventJob, shipPreAuthEventJob } from './audit-event.handler';

/**
 * Phase X Part 2, X1.1: the `crewflow-audit-events` consumer (legacy `bull` prefix, concurrency 2). main.ts creates its
 * BullMQ Worker only when this process has a sink (CREWFLOW_AUDIT_SINK is not `none`); the handler is always registered
 * (handler-registry coverage). The sink is this process's configured one (`securityAuditSinkConfig`, validated at boot):
 * the boot-time sink main.ts provides (`WorkerJobDependencies.securityAuditSink`), never a second one.
 */
@Processor(CONSUMER_QUEUES.auditEvents.name)
export class AuditEventConsumer {
  private sink?: SecurityAuditSink;

  constructor(private readonly deps: WorkerDependencies) {}

  @Process(CONSUMER_QUEUES.auditEvents.jobName)
  async ship(job: Job<unknown>): Promise<{ outcome: AuditEventShipOutcome }> {
    const { tenantContext, logger, runtimeDataSource, securityAuditSink } = this.deps.get();
    // #502 review L2: main.ts hands over the process's boot-time sink (same validated configuration), so no second sink
    // repeats the A12 stdout-default warning. Without one (unit fixtures) the consumer builds its own, as before.
    this.sink ??= securityAuditSink ?? createSecurityAuditSink(securityAuditSinkConfig(process.env), { log: (line) => logger.warn(line) });
    // #432 O2 (a): after an ACCEPTED emit, delete the pending outbox row of the same id (one autocommit statement on the
    // runtime pool; the definer is reached through rab_secure_owner membership, no grant).
    const ack = (stream: 'audit_row' | 'login_failed', rowId: string) => ackPending(runtimeDataSource, stream, [rowId]);
    // X1.1 (b): the system-scoped pre-auth failed login (every accepted job name of this queue reaches this one method).
    if (job.name === AUDIT_PREAUTH_JOB_NAME) return shipPreAuthEventJob(job, { sink: this.sink, ack, logger });
    return shipAuditEventJob(job, {
      readRow: (organisationId, auditLogId) =>
        readAuditRowForShipping((org, fn) => runScopedForOrg(tenantContext, org, null, (manager) => fn(manager)), organisationId, auditLogId),
      sink: this.sink,
      processLabel: 'worker',
      ack,
      logger,
    });
  }
}
