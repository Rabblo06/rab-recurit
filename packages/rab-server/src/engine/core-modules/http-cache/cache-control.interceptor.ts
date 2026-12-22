import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Observable } from 'rxjs';

import { cacheControlFor } from './cache-control-policy';

/**
 * Owner WB3: writes the default `Cache-Control` of every API answer (cache-control-policy.ts). Global interceptors run
 * after the guards, so `authContext` is set exactly when the request was authenticated; a request a guard refuses gets
 * no header here and the edge Worker's `no-store` applies. The header is written before the handler runs, so a handler
 * (or an `@Header()`) that sets its own value replaces it.
 */
@Injectable()
export class CacheControlInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const http = context.switchToHttp();
    const request = http.getRequest<Request & { authContext?: unknown }>();
    const response = http.getResponse<Response>();
    const value = cacheControlFor(request.originalUrl ?? request.url, Boolean(request.authContext));
    if (value && !response.headersSent && !response.getHeader('Cache-Control')) response.setHeader('Cache-Control', value);
    return next.handle();
  }
}
