import { lastValueFrom, Observable, of, throwError } from 'rxjs';

import { runWithRequestContext, type RequestContextValue } from '../../observability/request-context';
import { AwaitCacheDeletesInterceptor } from './await-cache-deletes.interceptor';
import { resetCacheDeleteBreakerForTests } from './cache-delete-breaker';
import { awaitAllPendingCacheDeletes, trackPendingCacheDelete } from './pending-cache-deletes';

function context(): RequestContextValue {
  return { requestId: 'r', method: 'POST', routeTemplate: '/t', startedAt: 0, metrics: { sqlCount: 0, transactionCount: 0, stages: {} } };
}
const http = { getType: () => 'http' } as never;
const env = (on: boolean) => ({ get: (key: string) => (key === 'USER_SESSION_SNAPSHOT_CACHE_ENABLED' ? on : undefined) }) as never;

function slowDelete(ms: number, log: string[]): Promise<void> {
  return new Promise((resolve) =>
    setTimeout(() => {
      log.push('delete landed');
      resolve();
    }, ms),
  );
}

describe('AwaitCacheDeletesInterceptor (§7, H47 Y3)', () => {
  afterEach(async () => {
    await awaitAllPendingCacheDeletes(200);
    resetCacheDeleteBreakerForTests();
  });

  it('flag on: the response value is released only after the delete the handler caused has landed', async () => {
    const log: string[] = [];
    const interceptor = new AwaitCacheDeletesInterceptor(env(true));
    await runWithRequestContext(context(), async () => {
      const handler = { handle: () => new Observable((sub) => (void trackPendingCacheDelete(slowDelete(20, log)), sub.next('ok'), sub.complete())) };
      const value = await lastValueFrom(interceptor.intercept(http, handler));
      log.push(`response ${String(value)}`);
    });
    expect(log).toEqual(['delete landed', 'response ok']);
  });

  it('flag on: an error response waits too, and the error is passed on unchanged', async () => {
    const log: string[] = [];
    const interceptor = new AwaitCacheDeletesInterceptor(env(true));
    const failure = new Error('handler failed');
    await runWithRequestContext(context(), async () => {
      void trackPendingCacheDelete(slowDelete(20, log));
      await expect(lastValueFrom(interceptor.intercept(http, { handle: () => throwError(() => failure) }))).rejects.toBe(failure);
      log.push('error response');
    });
    expect(log).toEqual(['delete landed', 'error response']);
  });

  it('flag off: passes straight through (the off path is today\'s)', async () => {
    const log: string[] = [];
    const interceptor = new AwaitCacheDeletesInterceptor(env(false));
    await runWithRequestContext(context(), async () => {
      void trackPendingCacheDelete(slowDelete(30, log));
      const value = await lastValueFrom(interceptor.intercept(http, { handle: () => of('ok') }));
      log.push(`response ${String(value)}`);
    });
    expect(log).toEqual(['response ok']);
  });

  it('L2: AUTH_CONTEXT_CACHE_ENABLED alone also makes the response wait for the delete it caused', async () => {
    const log: string[] = [];
    const authContextOnly = { get: (key: string) => (key === 'AUTH_CONTEXT_CACHE_ENABLED' ? true : key === 'USER_SESSION_SNAPSHOT_CACHE_ENABLED' ? false : undefined) } as never;
    const interceptor = new AwaitCacheDeletesInterceptor(authContextOnly);
    await runWithRequestContext(context(), async () => {
      const handler = { handle: () => new Observable((sub) => (void trackPendingCacheDelete(slowDelete(20, log)), sub.next('ok'), sub.complete())) };
      const value = await lastValueFrom(interceptor.intercept(http, handler));
      log.push(`response ${String(value)}`);
    });
    expect(log).toEqual(['delete landed', 'response ok']);
  });

  it('non-HTTP contexts pass straight through', async () => {
    const interceptor = new AwaitCacheDeletesInterceptor(env(true));
    await expect(lastValueFrom(interceptor.intercept({ getType: () => 'rpc' } as never, { handle: () => of(1) }))).resolves.toBe(1);
  });
});
