import { DataSource, EntityManager, QueryRunner } from 'typeorm';

import { executingDataSourceOf } from '../tenant/schema-bound-entity-manager';

export type AfterCommitTask = () => Promise<void>;

export interface AfterCommitPublisherOptions {
  /** The warning line for a failed task, from the error's NAME only (never its message, ids or values). */
  readonly failureMessage: (errorName: string) => string;
  /** Bound on tasks held for ONE transaction; beyond it a task is simply not registered (the backstop handles the row). */
  readonly maxPerTransaction: number;
  /**
   * Process-wide bound on tasks in flight at once. Beyond it a task is not attempted (the backstop handles the row), so a
   * Redis outage or a slow producer never piles up pending publishes in memory.
   */
  readonly maxInFlight: number;
  readonly logger: { warn(message: string): void };
  /**
   * Optional, for a producer whose skipped task must never be silent (the C1 user-session cache delete): called with the
   * number of tasks NOT run because `maxInFlight` tasks were already in flight. Never allowed to throw into the publisher.
   */
  readonly onSkipped?: (tasks: number) => void;
  /**
   * Optional, same purpose: called with the number of tasks discarded by a rollback of a SAVEPOINT (the outer transaction
   * is still open and may yet commit). A rollback of the whole transaction is not reported: nothing it held committed.
   */
  readonly onDiscardedBySavepointRollback?: (tasks: number) => void;
}

/**
 * Phase D-Q4b: the AFTER-COMMIT publish mechanism #35 introduced for `NotifyFastPublishService`, generalised to an engine
 * helper so other producers (the D-Q4b timer triggers) reuse the exact same rules instead of a second implementation:
 *
 *  - NEVER before commit. A task is registered against the transaction's own QueryRunner and fired only from TypeORM's
 *    `AfterTransactionCommit` broadcast for the OUTERMOST commit (`isTransactionActive === false`; a savepoint release is
 *    ignored). ANY rollback on that QueryRunner — of the whole transaction or of a savepoint inside it — discards every task
 *    registered on it (conservative: whatever did commit is handled by the backstop instead). Outside an open transaction
 *    nothing is registered.
 *  - Detached: the commit broadcast (and so the caller's `transaction()` promise) never waits for a task. A failing task is
 *    logged and swallowed; the caller's result never depends on it.
 *  - Bounded: `maxPerTransaction` tasks per transaction, `maxInFlight` tasks in flight per process (each task is expected to
 *    bound itself too — the queue producers use `boundedPublish`, 3 s).
 *
 * Plain class (no Nest): each producer owns one instance with its own bounds and warning line. Behaviour for the notify fast path
 * is byte-identical to the code it was extracted from (notify-fast-publish.service.spec.ts runs unchanged).
 */
export class AfterCommitPublisher {
  private readonly pending = new WeakMap<QueryRunner, AfterCommitTask[]>();
  private inFlight = 0;
  private readonly subscriber = {
    afterTransactionCommit: (event: { queryRunner: QueryRunner }): void => this.onCommit(event.queryRunner),
    afterTransactionRollback: (event: { queryRunner: QueryRunner }): void => this.onRollback(event.queryRunner),
  };

  constructor(private readonly options: AfterCommitPublisherOptions) {}

  /** Registers `task` to run after `manager`'s outermost commit. True when registered (an open transaction, under the bound). */
  defer(manager: EntityManager, task: AfterCommitTask): boolean {
    const runner = manager.queryRunner;
    // Only inside an open transaction: there must be a commit to wait for.
    if (!runner || runner.isReleased || !runner.isTransactionActive) return false;
    // The DataSource the transaction runs on broadcasts the commit (TypeORM Broadcaster reads queryRunner.connection.subscribers);
    // a schema-bound manager's `connection` is a metadata-only source that emits nothing (C2-1).
    this.subscribe(executingDataSourceOf(manager));
    const tasks = this.pending.get(runner) ?? [];
    if (tasks.length >= this.options.maxPerTransaction) return false;
    tasks.push(task);
    this.pending.set(runner, tasks);
    return true;
  }

  /** Tasks still held for this QueryRunner (tests / diagnostics). */
  heldFor(runner: QueryRunner | undefined): number {
    return runner ? (this.pending.get(runner)?.length ?? 0) : 0;
  }

  /** Tasks currently in flight (tests / diagnostics). */
  get inFlightCount(): number {
    return this.inFlight;
  }

  /** Registers the commit/rollback listener on the transaction's own DataSource, once. */
  private subscribe(connection: DataSource): void {
    if (!connection.subscribers.includes(this.subscriber as never)) connection.subscribers.push(this.subscriber as never);
  }

  private onCommit(runner: QueryRunner): void {
    // A savepoint release (nested transaction) is not a commit: the outer transaction may still roll back.
    if (runner.isTransactionActive) return;
    const tasks = this.pending.get(runner);
    if (!tasks) return;
    this.pending.delete(runner);
    // Detached on purpose: the broadcast (and so the caller's transaction() promise) never waits for Redis.
    void this.flush(tasks);
  }

  private onRollback(runner: QueryRunner): void {
    const discarded = this.pending.get(runner)?.length ?? 0;
    this.pending.delete(runner);
    // Still active after a rollback = a savepoint rolled back inside a transaction that may still commit.
    if (discarded > 0 && runner.isTransactionActive) this.report(this.options.onDiscardedBySavepointRollback, discarded);
  }

  private report(callback: ((tasks: number) => void) | undefined, tasks: number): void {
    try {
      callback?.(tasks);
    } catch {
      // A reporting callback never breaks the commit/rollback broadcast.
    }
  }

  /** Concurrently: one slow or hanging task never holds back the others. A task beyond the in-flight bound is skipped. */
  private async flush(tasks: readonly AfterCommitTask[]): Promise<void> {
    await Promise.all(
      tasks.map(async (task) => {
        if (this.inFlight >= this.options.maxInFlight) {
          this.report(this.options.onSkipped, 1);
          return;
        }
        this.inFlight++;
        try {
          await task();
        } catch (error) {
          this.options.logger.warn(this.options.failureMessage((error as Error)?.name ?? 'Error'));
        } finally {
          this.inFlight--;
        }
      }),
    );
  }
}
