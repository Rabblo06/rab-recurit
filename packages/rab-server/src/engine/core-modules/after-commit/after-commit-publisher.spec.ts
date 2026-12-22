import { AfterCommitPublisher } from './after-commit-publisher';

/** C1: the two optional reporting callbacks, so a producer whose skipped task must never be silent can log it. */
type Sub = { afterTransactionCommit: (e: { queryRunner: unknown }) => unknown; afterTransactionRollback: (e: { queryRunner: unknown }) => unknown };

function tx() {
  const subscribers: Sub[] = [];
  const runner = { isReleased: false, isTransactionActive: true };
  return {
    runner,
    manager: { queryRunner: runner, connection: { subscribers } } as never,
    commit: () => {
      runner.isTransactionActive = false;
      subscribers.forEach((s) => s.afterTransactionCommit({ queryRunner: runner }));
    },
    rollback: (savepoint: boolean) => {
      runner.isTransactionActive = savepoint;
      subscribers.forEach((s) => s.afterTransactionRollback({ queryRunner: runner }));
    },
  };
}
const settle = () => new Promise((r) => setImmediate(r));

describe('AfterCommitPublisher reporting callbacks (C1)', () => {
  it('onSkipped is told about a task not run because maxInFlight tasks were in flight', async () => {
    const onSkipped = jest.fn();
    const publisher = new AfterCommitPublisher({ failureMessage: (n) => n, maxPerTransaction: 5, maxInFlight: 1, logger: { warn: jest.fn() }, onSkipped });
    let release: () => void = () => undefined;
    const t = tx();
    publisher.defer(t.manager, () => new Promise<void>((r) => (release = r)));
    publisher.defer(t.manager, async () => undefined);
    t.commit();
    await settle();
    expect(onSkipped).toHaveBeenCalledWith(1);
    release();
  });

  it('onDiscardedBySavepointRollback is told about tasks a savepoint rollback discarded; a whole-transaction rollback is not reported', async () => {
    const onDiscardedBySavepointRollback = jest.fn();
    const make = () => new AfterCommitPublisher({ failureMessage: (n) => n, maxPerTransaction: 5, maxInFlight: 5, logger: { warn: jest.fn() }, onDiscardedBySavepointRollback });
    const a = tx();
    const p1 = make();
    p1.defer(a.manager, async () => undefined);
    p1.defer(a.manager, async () => undefined);
    a.rollback(true);
    expect(onDiscardedBySavepointRollback).toHaveBeenCalledWith(2);
    onDiscardedBySavepointRollback.mockClear();
    const b = tx();
    const p2 = make();
    p2.defer(b.manager, async () => undefined);
    b.rollback(false);
    expect(onDiscardedBySavepointRollback).not.toHaveBeenCalled();
  });

  it('a throwing callback never breaks the broadcast, and without callbacks behaviour is unchanged', async () => {
    const publisher = new AfterCommitPublisher({
      failureMessage: (n) => n,
      maxPerTransaction: 5,
      maxInFlight: 5,
      logger: { warn: jest.fn() },
      onDiscardedBySavepointRollback: () => {
        throw new Error('boom');
      },
    });
    const t = tx();
    publisher.defer(t.manager, async () => undefined);
    expect(() => t.rollback(true)).not.toThrow();
    const ran = jest.fn(async () => undefined);
    const plain = new AfterCommitPublisher({ failureMessage: (n) => n, maxPerTransaction: 5, maxInFlight: 5, logger: { warn: jest.fn() } });
    const u = tx();
    plain.defer(u.manager, ran);
    u.commit();
    await settle();
    expect(ran).toHaveBeenCalledTimes(1);
  });
});
