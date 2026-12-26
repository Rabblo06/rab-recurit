import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { enforceCacheControl } from './cache-control-policy';

/**
 * Owner H24: the Cache-Control of every API response (cache-control-policy.ts): `no-store` for the listed routes, every
 * error and every response that sets a cookie; `private, no-cache` (with an ETag, so an unchanged answer is a 304) for
 * the rest. Installed twice, and idempotent: first in main.ts (`app.use`, ahead of Nest's body parsers, so a refused body
 * is covered too) and in AppModule.configure for every route (test bootstraps never run main.ts). Module middleware runs
 * for unmatched paths as well, so Nest's own 404 is covered.
 */
export function cacheControlMiddleware(req: Request, res: Response, next: NextFunction): void {
  enforceCacheControl(req, res);
  next();
}

@Injectable()
export class CacheControlMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    cacheControlMiddleware(req, res, next);
  }
}
