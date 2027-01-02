import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { catchError, from, mergeMap, Observable, throwError } from 'rxjs';

import { EnvironmentService } from '../environment/environment.service';
import { awaitRequestCacheDeletes } from './pending-cache-deletes';

/**
 * Recruit prompt §7 / SESSIONS-LIKE-TWENTY Y3 (owner H47): a request that revoked a session, changed a role, suspended a
 * member (anything that deletes session-cache entries after its commit) answers only once those deletes have landed, so the
 * browser's NEXT request can never be served the entry the change was meant to remove. Bounded by REQUEST_DELETE_BUDGET_MS
 * (500 ms); past that the response goes out and the breaker stops this process serving cache hits (cache-delete-breaker.ts).
 *
 * Runs for the handler's value AND its error (an exception filter writes the error response after this). Requests that
 * registered no delete pay nothing (one WeakMap lookup).
 *
 * Only with USER_SESSION_SNAPSHOT_CACHE_ENABLED or (L2) AUTH_CONTEXT_CACHE_ENABLED: with both off this interceptor passes every
 * request straight through, so the off path is byte-for-byte today's (the C1 v1 cache never serves liveness, so it has
 * nothing to wait for). The AUTH_CONTEXT cache serves status, roles and permissions, so a request that suspended, removed
 * or re-roled someone answers only once those entries are gone (the deletes are tracked by auth-context-cache-invalidation.ts).
 */
@Injectable()
export class AwaitCacheDeletesInterceptor implements NestInterceptor {
  constructor(private readonly env: EnvironmentService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    if (this.env.get('USER_SESSION_SNAPSHOT_CACHE_ENABLED') !== true && this.env.get('AUTH_CONTEXT_CACHE_ENABLED') !== true) return next.handle();
    return next.handle().pipe(
      mergeMap((value) => from(awaitRequestCacheDeletes().then(() => value))),
      catchError((error: unknown) => from(awaitRequestCacheDeletes()).pipe(mergeMap(() => throwError(() => error)))),
    );
  }
}
