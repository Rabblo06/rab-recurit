import { closeStreamsInStaggeredBatches, STREAM_CLOSE_BATCHES, STREAM_CLOSE_INTERVAL_MS, StreamCloser } from './staggered-stream-close';
import { HTTP_SHUTDOWN_DRAIN_MS, STREAM_CLOSE_DEADLINE_MARGIN_MS } from './http-first-shutdown';

/**
 * R3: the shutdown drain ends streams in staggered batches (⌈N/10⌉ every 500 ms) instead of all at once. Real timers are
 * replaced by Jest's fake clock, so every assertion is about WHEN each stream was closed, to the millisecond.
 */
interface FakeStream {
  close: StreamCloser;
  closedAt?: number;
}

function streams(count: number, onClose?: (index: number) => void): { list: FakeStream[]; open: () => StreamCloser[] } {
  const list: FakeStream[] = [];
  for (let i = 0; i < count; i++) {
    const stream: FakeStream = {
      close: () => {
        onClose?.(i);
        stream.closedAt = Date.now();
      },
    };
    list.push(stream);
  }
  // Like the registry: a closed stream unregisters itself, so it is no longer "open".
  return { list, open: () => list.filter((s) => s.closedAt === undefined).map((s) => s.close) };
}

describe('closeStreamsInStaggeredBatches (R3)', () => {
  beforeEach(() => jest.useFakeTimers({ now: 0 }));
  afterEach(() => jest.useRealTimers());

  it('the defaults are ten batches, 500 ms apart: 4.5 s in all, well inside the 15 s drain minus its margin', () => {
    expect(STREAM_CLOSE_BATCHES).toBe(10);
    expect(STREAM_CLOSE_INTERVAL_MS).toBe(500);
    expect((STREAM_CLOSE_BATCHES - 1) * STREAM_CLOSE_INTERVAL_MS).toBeLessThan(HTTP_SHUTDOWN_DRAIN_MS - STREAM_CLOSE_DEADLINE_MARGIN_MS);
  });

  it('closes ⌈N/10⌉ streams every 500 ms, the first batch at once, oldest first', async () => {
    const { list, open } = streams(95); // ⌈95/10⌉ = 10 per batch; the last batch has 5
    const done = closeStreamsInStaggeredBatches(open, { budgetMs: 14_000 });

    // The first batch is closed synchronously, before the first await.
    expect(list.filter((s) => s.closedAt === 0)).toHaveLength(10);
    expect(list.slice(0, 10).every((s) => s.closedAt === 0)).toBe(true);
    await jest.advanceTimersByTimeAsync(4_500);
    await expect(done).resolves.toEqual({ open: 95, closed: 95, batches: 10 });

    const byTime = new Map<number, number>();
    for (const s of list) byTime.set(s.closedAt!, (byTime.get(s.closedAt!) ?? 0) + 1);
    expect([...byTime.entries()]).toEqual([
      [0, 10], [500, 10], [1000, 10], [1500, 10], [2000, 10], [2500, 10], [3000, 10], [3500, 10], [4000, 10], [4500, 5],
    ]);
    // Oldest first: the order closed is the order opened.
    const order = [...list].sort((a, b) => a.closedAt! - b.closedAt!);
    expect(order.map((s) => list.indexOf(s))).toEqual(list.map((_s, i) => i));
  });

  it('fewer streams than batches: one stream per batch, and it stops as soon as none is left', async () => {
    const { list, open } = streams(3);
    const done = closeStreamsInStaggeredBatches(open, { budgetMs: 14_000 });
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(done).resolves.toEqual({ open: 3, closed: 3, batches: 3 });
    expect(list.map((s) => s.closedAt)).toEqual([0, 500, 1000]);
    expect(jest.getTimerCount()).toBe(0); // resolved at t = 1 s: no idle wait through the remaining seven ticks
  });

  it('no open stream: resolves at once without a timer', async () => {
    const { open } = streams(0);
    await expect(closeStreamsInStaggeredBatches(open, { budgetMs: 14_000 })).resolves.toEqual({ open: 0, closed: 0, batches: 0 });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a stream that ends on its own between batches is skipped, never closed twice', async () => {
    const { list, open } = streams(20); // 2 per batch
    const done = closeStreamsInStaggeredBatches(open, { budgetMs: 14_000 });
    list[2]!.closedAt = -1; // the client went away (or the heartbeat closed it) before its batch
    const spy = jest.spyOn(list[2]!, 'close');
    await jest.advanceTimersByTimeAsync(5_000);
    const result = await done;
    expect(spy).not.toHaveBeenCalled();
    expect(result.closed).toBe(19);
    expect(list.filter((s) => s.closedAt === undefined)).toHaveLength(0);
  });

  it('a shorter budget shrinks the interval so the last batch still starts within it', async () => {
    const { list, open } = streams(10);
    const done = closeStreamsInStaggeredBatches(open, { budgetMs: 900 }); // 900 / 9 = 100 ms
    await jest.advanceTimersByTimeAsync(900);
    await done;
    expect(list.map((s) => s.closedAt)).toEqual([0, 100, 200, 300, 400, 500, 600, 700, 800, 900]);
  });

  it('no budget at all closes every stream at once, synchronously, with no timer', async () => {
    const { list, open } = streams(10);
    const done = closeStreamsInStaggeredBatches(open, { budgetMs: 0 });
    expect(list.every((s) => s.closedAt === 0)).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    await expect(done).resolves.toEqual({ open: 10, closed: 10, batches: 10 });
  });

  it('fail closed: a closer that throws closes every remaining stream at once, then the error is re-thrown', async () => {
    const { list, open } = streams(30, (i) => {
      if (i === 7) throw new Error('closer 7 failed');
    }); // 3 per batch: stream 7 is in the third batch (t = 1000)
    const done = closeStreamsInStaggeredBatches(open, { budgetMs: 14_000 });
    const failed = expect(done).rejects.toThrow('closer 7 failed');
    await jest.advanceTimersByTimeAsync(1_000);
    await failed;
    // Everything else, including the rest of that batch and every later batch, was closed at t = 1000, not later.
    expect(list.filter((s, i) => i !== 7 && s.closedAt === undefined)).toHaveLength(0);
    expect(Math.max(...list.filter((_s, i) => i !== 7).map((s) => s.closedAt!))).toBe(1_000);
  });

  it('fail closed: one broken closer in the fallback does not keep the others open', async () => {
    const broken = new Set([0, 5]);
    const { list, open } = streams(10, (i) => {
      if (broken.has(i)) throw new Error(`closer ${i} failed`);
    });
    await expect(closeStreamsInStaggeredBatches(open, { budgetMs: 14_000 })).rejects.toThrow('closer 0 failed');
    expect(list.filter((s, i) => !broken.has(i) && s.closedAt === undefined)).toHaveLength(0);
  });

  it('fail closed: a failing clock closes every remaining stream at once', async () => {
    const { list, open } = streams(10);
    const sleep = jest.fn(async () => {
      throw new Error('timer failed');
    });
    await expect(closeStreamsInStaggeredBatches(open, { budgetMs: 14_000, sleep })).rejects.toThrow('timer failed');
    expect(list.every((s) => s.closedAt === 0)).toBe(true);
  });
});
