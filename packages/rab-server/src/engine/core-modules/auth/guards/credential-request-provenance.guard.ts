import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';

import { EnvironmentService } from '../../environment/environment.service';
import { assertCredentialIssuingRequestProvenance, assertRefreshRequestProvenance } from './cookie-csrf.util';

/**
 * CF-05: the login-CSRF provenance rule (`assertCredentialIssuingRequestProvenance`) as a guard, so it runs before body
 * validation and before any credential work: a forged cross-site request is refused for what it is (415 / 403), never
 * reaches authentication, and never receives a cookie.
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
    assertRefreshRequestProvenance(context.switchToHttp().getRequest<Request>(), (origin) => this.env.isTrustedOrigin(origin));
    return true;
  }
}
