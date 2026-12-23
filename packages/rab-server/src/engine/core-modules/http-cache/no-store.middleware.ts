import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { enforceNoStore } from './cache-control-policy';

/**
 * Owner H24: every response the API writes is `Cache-Control: no-store` (cache-control-policy.ts). Installed twice, and
 * idempotent: first in main.ts (`app.use`, ahead of Nest's body parsers, so a refused body is covered too) and in
 * AppModule.configure for every route (test bootstraps never run main.ts). Module middleware runs for unmatched paths as
 * well, so Nest's own 404 is covered.
 */
export function noStoreMiddleware(_req: Request, res: Response, next: NextFunction): void {
  enforceNoStore(res);
  next();
}

@Injectable()
export class NoStoreMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    noStoreMiddleware(req, res, next);
  }
}
