import { ForbiddenException, Injectable, Logger, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { EnvironmentService } from '../environment/environment.service';
import { applyEdgeProxy } from '../../utils/edge-proxy.util';

/**
 * BUG-001 option c — runs for every route, BEFORE WorkspaceHostMiddleware and every guard (the throttler's client IP,
 * the workspace host, login history all read its verdict): decides whether this request came through the edge Worker
 * (X-Crewflow-Proxy-Secret matching CREWFLOW_EDGE_PROXY_SECRET, constant time), records that on the request and removes
 * the secret header. A presented secret that does not match (or any secret when none is configured) is refused with 403
 * before anything else runs: it is never quietly treated as a direct request. See engine/utils/edge-proxy.util.ts.
 */
@Injectable()
export class EdgeProxyMiddleware implements NestMiddleware {
  private readonly logger = new Logger(EdgeProxyMiddleware.name);

  constructor(private readonly env: EnvironmentService) {}

  use(req: Request, _res: Response, next: NextFunction): void {
    const verdict = applyEdgeProxy(req as unknown as { headers: Record<string, string | string[] | undefined> }, this.env.edgeProxySecret);
    if (verdict.kind === 'refused') {
      // No value, no header contents: only that it happened.
      this.logger.warn('refused a request carrying an invalid edge proxy secret');
      throw new ForbiddenException({ code: 'UNTRUSTED_PROXY', message: 'Untrusted proxy.' });
    }
    next();
  }
}
