import { EmailOutboxJobType } from '@rab/shared';
import { EntityManager } from 'typeorm';

import { EmailOutboxService } from '../../core-modules/email/email-outbox.service';
import { PushDeliveryService } from '../../core-modules/push/push-delivery.service';
import { RealtimeEventService, RealtimeEventType } from '../../core-modules/realtime/realtime-event.service';
import { bindBusinessSchema } from '../../core-modules/tenant/business-tables';
import { ReportExportService } from '../../../modules/reports/services/report-export.service';
import { OutboxDispatchWakeJob } from './outbox-dispatch-wake';
import { OutboxDispatchWakeService } from './outbox-dispatch-wake.service';

/**
 * Idle-quiet B1: every producer of an outbox row wakes that outbox's dispatcher from the SAME transaction that wrote the
 * row, after its commit (email_outbox, push_delivery, realtime_event, report_export; payroll statements: the existing
 * ShiftStatementWakeService). Real OutboxDispatchWakeService in bullmq mode, its Redis publish replaced by a recorder;
 * fake EntityManagers (no database). Each producer: a commit enqueues, a rollback does not, a write that wrote nothing
 * wakes nothing, and the wake never carries the row.
 */
type Sub = { afterTransactionCommit: (e: { queryRunner: unknown }) => unknown; afterTransactionRollback: (e: { queryRunner: unknown }) => unknown };
const flush = () => new Promise((r) => setImmediate(r));
const ORG = '00000000-0000-4000-8000-0000000000aa';

function wakeHarness() {
  const wake = new OutboxDispatchWakeService({ get: (k: string) => ({ WORKER_SCHEDULER: 'bullmq', NODE_ENV: 'production', REDIS_URL: 'redis://127.0.0.1:1' })[k] } as never);
  const published: OutboxDispatchWakeJob[] = [];
  jest.spyOn(wake as unknown as { publish: (job: OutboxDispatchWakeJob) => Promise<void> }, 'publish').mockImplementation(async (job) => {
    published.push(job);
  });
  return { wake, published };
}

/** A transaction-scoped fake manager: `query` / `save` / `find` / `create` are jest mocks the caller programs. */
function txManager() {
  const subscribers: Sub[] = [];
  const runner = { isReleased: false, isTransactionActive: true };
  const manager = {
    queryRunner: runner,
    connection: { subscribers },
    create: jest.fn((_entity: unknown, values: Record<string, unknown>) => ({ ...values })),
    save: jest.fn(async (row: unknown) => row),
    find: jest.fn(async () => [] as unknown[]),
    query: jest.fn(async () => [] as unknown[]),
  };
  const commit = () => {
    runner.isTransactionActive = false;
    subscribers.forEach((s) => s.afterTransactionCommit({ queryRunner: runner }));
  };
  const rollback = () => {
    runner.isTransactionActive = false;
    subscribers.forEach((s) => s.afterTransactionRollback({ queryRunner: runner }));
  };
  return { manager, em: manager as unknown as EntityManager, commit, rollback };
}

const expectOnlyMetadata = (published: OutboxDispatchWakeJob[]) => {
  for (const job of published) expect(job.data).toEqual({ v: 1 });
};

describe('idle-quiet B1 producers: email_outbox (EmailOutboxService.enqueue)', () => {
  const params = { organisationId: ORG, recipientEmail: 'person@example.test', rendered: { subject: 'secret subject', html: '<p>secret</p>' }, jobType: EmailOutboxJobType.NOTIFICATION } as never;

  it('a commit enqueues ONE email-dispatch wake (however many rows); a rollback enqueues none', async () => {
    const h = wakeHarness();
    const service = new EmailOutboxService(h.wake);
    const tx = txManager();
    await service.enqueue(tx.em, params);
    await service.enqueue(tx.em, params);
    await flush();
    expect(h.published).toEqual([]);
    tx.commit();
    await flush();
    expect(h.published.map((j) => j.name)).toEqual(['email-dispatch']);
    expectOnlyMetadata(h.published);

    const rolled = txManager();
    await service.enqueue(rolled.em, params);
    rolled.rollback();
    await flush();
    expect(h.published).toHaveLength(1);
  });

  it('without the wake service (a context that does not provide it) enqueue is unchanged', async () => {
    const tx = txManager();
    await expect(new EmailOutboxService().enqueue(tx.em, params)).resolves.toMatchObject({ organisationId: ORG });
  });
});

describe('idle-quiet B1 producers: push_delivery (PushDeliveryService.createForNotification)', () => {
  const env = (enabled: boolean) => ({ get: (k: string) => (k === 'PUSH_ENABLED' ? enabled : k === 'PUSH_DELIVERY_MAX_ATTEMPTS' ? 5 : undefined) }) as never;
  const params = { organisationId: ORG, notificationId: 'n1', userId: 'u1' };

  it('rows written → one push-dispatch wake after commit; none on rollback; none when no row was written', async () => {
    const h = wakeHarness();
    const service = new PushDeliveryService(env(true), h.wake);
    const tx = txManager();
    tx.manager.find.mockResolvedValue([{ id: 'd1' }, { id: 'd2' }]);
    await expect(service.createForNotification(tx.em, params)).resolves.toBe(2);
    tx.commit();
    await flush();
    expect(h.published.map((j) => j.name)).toEqual(['push-dispatch']);
    expectOnlyMetadata(h.published);

    const rolled = txManager();
    rolled.manager.find.mockResolvedValue([{ id: 'd1' }]);
    await service.createForNotification(rolled.em, params);
    rolled.rollback();
    const noDevice = txManager();
    await expect(service.createForNotification(noDevice.em, params)).resolves.toBe(0);
    noDevice.commit();
    const disabled = txManager();
    await expect(new PushDeliveryService(env(false), h.wake).createForNotification(disabled.em, params)).resolves.toBe(0);
    disabled.commit();
    await flush();
    expect(h.published).toHaveLength(1);
  });
});

describe('idle-quiet B1 producers: realtime_event (RealtimeEventService)', () => {
  const env = { get: (k: string) => (k === 'REALTIME_ENABLED' ? true : undefined) } as never;
  const params = { organisationId: ORG, workspaceId: 'ws-1', targetUserId: 'user-1', eventKey: 'offer.sent:o1', eventType: RealtimeEventType.OFFER_SENT, entityType: 'offer', entityId: 'o1' };

  it('record(): a new row → one realtime-outbox-publish wake after commit; a dedup conflict (no row) → none; rollback → none', async () => {
    const h = wakeHarness();
    const service = new RealtimeEventService(env, h.wake);
    const tx = txManager();
    tx.manager.query.mockResolvedValueOnce([{ id: 'evt-1' }]);
    await expect(service.record(tx.em, params)).resolves.toBe('evt-1');
    tx.commit();
    const conflict = txManager();
    await expect(service.record(conflict.em, params)).resolves.toBeNull();
    conflict.commit();
    const rolled = txManager();
    rolled.manager.query.mockResolvedValueOnce([{ id: 'evt-2' }]);
    await service.record(rolled.em, params);
    rolled.rollback();
    await flush();
    expect(h.published.map((j) => j.name)).toEqual(['realtime-outbox-publish']);
    expectOnlyMetadata(h.published);
  });

  it('recordForRecipients(): rows written → one wake for the whole fan-out', async () => {
    const h = wakeHarness();
    const service = new RealtimeEventService(env, h.wake);
    const tx = txManager();
    tx.manager.query.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    const base = { organisationId: ORG, eventKey: 'offer.declined:o1', eventType: RealtimeEventType.OFFER_DECLINED, entityType: 'offer', entityId: 'o1' };
    const resolve = async () => [{ userId: 'u1', workspaceId: 'ws-1' }, { userId: 'u2', workspaceId: 'ws-1' }, { userId: 'u3', workspaceId: 'ws-1' }];
    await expect(service.recordForRecipients(tx.em, base, resolve)).resolves.toBe(3);
    tx.commit();
    await flush();
    expect(h.published.map((j) => j.name)).toEqual(['realtime-outbox-publish']);
  });
});

describe('idle-quiet B1 producers: report_export (ReportExportService.request)', () => {
  function reportService(h: ReturnType<typeof wakeHarness>, tx: ReturnType<typeof txManager>, audit: jest.Mock) {
    const tenantContext = {
      runInWorkspaceContext: async (_ctx: unknown, fn: (m: EntityManager) => Promise<unknown>) => {
        bindBusinessSchema(tx.em, 'core', null); // what the real binder does with HWS off
        return fn(tx.em);
      },
    };
    const permissions = { assertPermissionTx: async () => undefined };
    const resourceScope = { assertHasWorkspace: () => undefined, resolveTx: async () => ({ kind: 'owner', ownerUserId: 'u1' }) };
    const service = new ReportExportService(tenantContext as never, permissions as never, resourceScope as never, {} as never, { record: audit } as never, h.wake);
    const internals = service as unknown as Record<string, unknown>;
    internals.validate = () => ({ reportKey: 'weekly-hours-per-staff', periodFrom: '2026-11-01', periodTo: '2026-11-07', venueId: null, payrollRunId: null });
    internals.assertObjectFlags = async () => undefined;
    internals.columnsFor = async () => ({ includePay: false, includeHours: true });
    tx.manager.query.mockImplementation((async (sql: string) => {
      if (/count\(\*\)/.test(sql)) return [{ n: 0 }];
      if (/INSERT INTO core\.report_export/.test(sql)) return [{ id: 'exp-1', report_key: 'weekly-hours-per-staff', status: 'queued', created_at: new Date(0) }];
      return [];
    }) as never);
    return service;
  }
  const ctx = { organisationId: ORG, workspaceId: 'ws-1', userId: 'u1' } as never;

  it('a committed request → one report-export wake; a request whose audit fails (rollback) → none', async () => {
    const h = wakeHarness();
    const tx = txManager();
    await expect(reportService(h, tx, jest.fn(async () => undefined)).request(ctx, {} as never)).resolves.toMatchObject({ id: 'exp-1' });
    await flush();
    expect(h.published).toEqual([]);
    tx.commit();
    await flush();
    expect(h.published.map((j) => j.name)).toEqual(['report-export']);
    expectOnlyMetadata(h.published);

    const failing = txManager();
    await expect(reportService(h, failing, jest.fn(async () => { throw new Error('audit refused'); })).request(ctx, {} as never)).rejects.toThrow('audit refused');
    failing.rollback();
    await flush();
    expect(h.published).toHaveLength(1);
  });
});
