import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';

import { EnvironmentService } from '../../environment/environment.service';
import { originMayActOnRequestHost } from '../../workspace-host/origin-host-policy';
import { assertCredentialIssuingRequestProvenance, assertRefreshRequestProvenance } from './cookie-csrf.util';

/**
 * CF-05: the login-CSRF provenance rule (`assertCredentialIssuingRequestProvenance`) as a guard, so it runs before body
 * validation and before any credential work: a forged cross-site request is refused for what it is (415 / 403), never
 * reaches authentication, and never receives a cookie.
 *
 * BUG-002 leaves this guard's Origin rule as it was: it also guards the login handoff (leased to BUG-002's own PR), and
 * a JSON login from a sibling workspace's page needs a CORS preflight, which `buildCorsOptionsDelegate` already refuses
 * on a workspace host (the same `originMayActOnRequestHost` rule).
 */
@Injectable()
export class CredentialRequestProvenanceGuard implements CanActivate {
  constructor(private readonly env: EnvironmentService) {}

  canActivate(context: ExecutionContext): boolean {
    assertCredentialIssuingRequestProvenance(context.switchToHttp().getRequest<Request>(), (origin) => this.env.isTrustedOrigin(origin));
    return true;
  }
}

/**
 * BUG-028: the refresh route's variant (`assertRefreshRequestProvenance`): JSON whenever there is a body, a present Origin
 * must be trusted; the web client's body-less cookie refresh still works. Runs before body parsing reaches the handler and
 * before any credential work, so a forged request never renews a token and never receives a cookie.
 */
@Injectable()
export class RefreshRequestProvenanceGuard implements CanActivate {
  constructor(private readonly env: EnvironmentService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    // BUG-002: a present, trusted Origin must also be allowed to act on this request's host (not a sibling workspace's).
    assertRefreshRequestProvenance(
      request,
      (origin) => this.env.isTrustedOrigin(origin) && origin !== undefined && originMayActOnRequestHost(origin, request, this.env),
    );
    return true;
  }
}
