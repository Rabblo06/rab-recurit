import { Global, Module } from '@nestjs/common';

import { OutboxDispatchWakeService } from './outbox-dispatch-wake.service';

/**
 * Idle-quiet B1: the outbox dispatcher wake, imported by the API (app.module) AND the Worker (worker.module), because both
 * write outbox rows (a Worker job's notification wakes the email dispatcher too). Global so the outbox services resolve the
 * one instance; every injection is optional, so a context without it simply waits for the safety sweep. With
 * WORKER_SCHEDULER=interval it opens no Redis connection.
 */
@Global()
@Module({
  providers: [OutboxDispatchWakeService],
  exports: [OutboxDispatchWakeService],
})
export class OutboxDispatchWakeModule {}
