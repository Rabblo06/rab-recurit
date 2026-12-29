import { runWithRequestContext, type RequestContextValue } from '../../observability/request-context';
import { cacheDeleteBreakerOpen, resetCacheDeleteBreakerForTests } from './cache-delete-breaker';
import {
  awaitAllPendingCacheDeletes,
  awaitRequestCacheDeletes,
  markRequestCacheDeleteFailed,
  pendingCacheDeleteCount,
  requestCacheDeletesOutcome,
  trackPendingCacheDelete,
} from './pending-cache-deletes';

function context(): RequestContextValue {
  return { requestId: 'r', method: 'POST', routeTemplate: '/t', startedAt: 0, metrics: { sqlCount: 0, transactionCount: 0, stages: {} } };
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('pending session-cache deletes (§7, H47 Y3: the revoking request waits for its delete)', () => {
  afterEach(() => resetCacheDeleteBreakerForTests());

  it('a request waits for a delete started inside it, and only for its own', async () => {
    const own = deferred();
    const other = deferred();
    runWithRequestContext(context(), () => void trackPendingCacheDelete(other.promise));
    let waited = false;
    const done = runWithRequestContext(context(), async () => {
      void trackPendingCacheDelete(own.promise);
      const result = await awaitRequestCacheDeletes(1_000);
      waited = true;
      return result;
    });
    await new Promise((r) => setImmediate(r));
    expect(waited).toBe(false);
    own.resolve();
    await expect(done).resolves.toBe(true);
    expect(cacheDeleteBreakerOpen()).toBe(false);
    other.resolve();
    await awaitAllPendingCacheDeletes(100);
  });

  it('a rejected delete never throws into the request (the cache service logs its own failures)', async () => {
    const d = deferred();
    const done = runWithRequestContext(context(), async () => {
      void trackPendingCacheDelete(d.promise).catch(() => undefined);
      return awaitRequestCacheDeletes(1_000);
    });
    d.reject(new Error('redis down'));
    await expect(done).resolves.toBe(true);
  });

  it('past its budget the request goes on, and the breaker opens (no cache hits from this process)', async () => {
    const d = deferred();
    const result = await runWithRequestContext(context(), async () => {
      void trackPendingCacheDelete(d.promise);
      return awaitRequestCacheDeletes(20);
    });
    expect(result).toBe(false);
    expect(cacheDeleteBreakerOpen()).toBe(true);
    d.resolve();
    await awaitAllPendingCacheDeletes(100);
  });

  it('a request that started no delete returns at once; outside a request nothing is awaited', async () => {
    await expect(runWithRequestContext(context(), () => awaitRequestCacheDeletes(1))).resolves.toBe(true);
    await expect(awaitRequestCacheDeletes(1)).resolves.toBe(true);
  });

  it('process-wide: a CLI command / shutdown waits for every delete in flight, bounded', async () => {
    const d = deferred();
    void trackPendingCacheDelete(d.promise);
    expect(pendingCacheDeleteCount()).toBe(1);
    const all = awaitAllPendingCacheDeletes(1_000);
    d.resolve();
    await expect(all).resolves.toBe(true);
    expect(pendingCacheDeleteCount()).toBe(0);

    const stuck = deferred();
    void trackPendingCacheDelete(stuck.promise);
    await expect(awaitAllPendingCacheDeletes(20)).resolves.toBe(false);
    expect(cacheDeleteBreakerOpen()).toBe(true);
    stuck.resolve();
    await awaitAllPendingCacheDeletes(100);
  });

  describe('owner H153: how this request\'s deletes ended (sign-out shows a failure)', () => {
    it("'ok' when every delete of this request completed; another request's failure is not this one's", async () => {
      const other = runWithRequestContext(context(), async () => {
        void trackPendingCacheDelete(Promise.reject(new Error('down'))).catch(() => undefined);
        return requestCacheDeletesOutcome(1_000);
      });
      const own = runWithRequestContext(context(), async () => {
        void trackPendingCacheDelete(Promise.resolve({ ok: true }), (r) => !r.ok);
        return requestCacheDeletesOutcome(1_000);
      });
      await expect(other).resolves.toBe('failed');
      await expect(own).resolves.toBe('ok');
    });

    it("'failed' for a rejected delete, a delete that answered ok: false, or one that could not be scheduled", async () => {
      const rejected = runWithRequestContext(context(), async () => {
        void trackPendingCacheDelete(Promise.reject(new Error('down'))).catch(() => undefined);
        return requestCacheDeletesOutcome(1_000);
      });
      const notOk = runWithRequestContext(context(), async () => {
        void trackPendingCacheDelete(Promise.resolve({ ok: false }), (r) => !r.ok);
        return requestCacheDeletesOutcome(1_000);
      });
      const unscheduled = runWithRequestContext(context(), async () => {
        markRequestCacheDeleteFailed();
        return requestCacheDeletesOutcome(1_000);
      });
      await expect(rejected).resolves.toBe('failed');
      await expect(notOk).resolves.toBe('failed');
      await expect(unscheduled).resolves.toBe('failed');
    });

    it("'timeout' when a delete is still pending at the end of the budget (and the breaker opens)", async () => {
      const d = deferred();
      const result = await runWithRequestContext(context(), async () => {
        void trackPendingCacheDelete(d.promise);
        return requestCacheDeletesOutcome(20);
      });
      expect(result).toBe('timeout');
      expect(cacheDeleteBreakerOpen()).toBe(true);
      d.resolve();
      await awaitAllPendingCacheDeletes(100);
    });

    it("review L-2: expectAtLeast — fewer deletes started than expected is 'failed'; a marked failure counts as started", async () => {
      await expect(runWithRequestContext(context(), () => requestCacheDeletesOutcome(1_000, { expectAtLeast: 1 }))).resolves.toBe('failed');
      await expect(
        runWithRequestContext(context(), async () => {
          void trackPendingCacheDelete(Promise.resolve({ ok: true }), (r) => !r.ok);
          return requestCacheDeletesOutcome(1_000, { expectAtLeast: 1 });
        }),
      ).resolves.toBe('ok');
      await expect(
        runWithRequestContext(context(), async () => {
          markRequestCacheDeleteFailed();
          return requestCacheDeletesOutcome(1_000, { expectAtLeast: 1 });
        }),
      ).resolves.toBe('failed');
      await expect(requestCacheDeletesOutcome(1, { expectAtLeast: 1 })).resolves.toBe('failed'); // no request context
    });

    it("outside a request (a CLI command) nothing is marked and the answer is 'ok'", async () => {
      markRequestCacheDeleteFailed();
      void trackPendingCacheDelete(Promise.reject(new Error('down'))).catch(() => undefined);
      await awaitAllPendingCacheDeletes(100);
      await expect(requestCacheDeletesOutcome(1)).resolves.toBe('ok');
    });
  });
});
