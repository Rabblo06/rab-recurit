import { Job } from 'bullmq';

import * as auditSink from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';
import type { SecurityAuditSink } from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';
import { AUDIT_PREAUTH_JOB_NAME } from '@rab/server/engine/worker-shared/audit-event.contract';
import { WorkerDependencies, WorkerJobDependencies } from '../../core/scheduler/worker-dependencies';
import * as handler from './audit-event.handler';
import { AuditEventConsumer } from './audit-event.processors';

/**
 * #502 review L2 (no database, no Redis): the audit-event consumer ships through the process's boot-time sink that
 * main.ts provides, so no second sink is built and the A12 "CREWFLOW_AUDIT_SINK is unset in production" warning is not
 * logged a second time. Without a provided sink (unit fixtures) it still builds its own from the validated configuration.
 */
describe('AuditEventConsumer: one security audit sink per Worker process (#502 L2)', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  function consumer(securityAuditSink?: SecurityAuditSink) {
    const warn = jest.fn();
    const deps = new WorkerDependencies();
    deps.provide({ logger: { warn }, tenantContext: {}, runtimeDataSource: {}, securityAuditSink } as unknown as WorkerJobDependencies);
    return { consumer: new AuditEventConsumer(deps), warn };
  }

  const job = { name: AUDIT_PREAUTH_JOB_NAME, data: {} } as unknown as Job<unknown>;

  it('uses the provided boot-time sink: no second sink, no second A12 warning', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.CREWFLOW_AUDIT_SINK; // the A12 default case, the one that warns
    const bootSink: SecurityAuditSink = { mode: 'stdout', emit: jest.fn(async () => true) };
    const create = jest.spyOn(auditSink, 'createSecurityAuditSink');
    const ship = jest.spyOn(handler, 'shipPreAuthEventJob').mockResolvedValue({ outcome: 'shipped' } as never);
    jest.spyOn(handler, 'shipAuditEventJob').mockResolvedValue({ outcome: 'shipped' } as never);
    const { consumer: c, warn } = consumer(bootSink);
    await c.ship(job);
    await c.ship(job);
    expect(create).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(ship).toHaveBeenCalledTimes(2);
    for (const call of ship.mock.calls) expect(call[1].sink).toBe(bootSink);
  });

  it('without a provided sink (unit fixtures) builds one from the validated configuration, once, as before', async () => {
    process.env.NODE_ENV = 'test';
    process.env.CREWFLOW_AUDIT_SINK = 'none';
    const create = jest.spyOn(auditSink, 'createSecurityAuditSink');
    const ship = jest.spyOn(handler, 'shipPreAuthEventJob').mockResolvedValue({ outcome: 'shipped' } as never);
    jest.spyOn(handler, 'shipAuditEventJob').mockResolvedValue({ outcome: 'shipped' } as never);
    const { consumer: c } = consumer();
    await c.ship(job);
    await c.ship(job);
    expect(create).toHaveBeenCalledTimes(1);
    expect(ship.mock.calls[0][1].sink).toBe(ship.mock.calls[1][1].sink);
    expect(ship.mock.calls[0][1].sink.mode).toBe('none');
  });
});
