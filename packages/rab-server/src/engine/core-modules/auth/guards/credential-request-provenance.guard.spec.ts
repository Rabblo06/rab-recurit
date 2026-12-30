import { ExecutionContext, ForbiddenException } from '@nestjs/common';

import { RefreshRequestProvenanceGuard } from './credential-request-provenance.guard';

/** BUG-002: the refresh provenance guard binds a present, trusted Origin to the request's workspace address. */
describe('RefreshRequestProvenanceGuard (BUG-002 origin binding)', () => {
  const values: Record<string, unknown> = { WORKSPACE_HOST_ROUTING_ENABLED: true, WORKSPACE_BASE_DOMAIN: 'rab.test', APP_URL: 'http://app.rab.test' };
  // Every workspace origin is "trusted" here, as with WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED=true.
  const env = {
    get: (key: string) => values[key],
    corsOrigins: ['http://localhost:5173'],
    trustedProxyCidrs: [],
    edgeProxyConfigured: false,
    isTrustedOrigin: (origin: string | undefined) => origin === 'http://localhost:5173' || /^http:\/\/[a-z0-9-]+\.rab\.test$/.test(origin ?? ''),
  };
  const ctx = (host: string, origin?: string): ExecutionContext => {
    const headers: Record<string, string> = { host };
    if (origin !== undefined) headers.origin = origin;
    const req = { headers, socket: { remoteAddress: '127.0.0.1' }, is: () => false, method: 'POST' };
    return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  };

  it('ABUSE: a sibling workspace origin refreshing on another workspace address is 403', () => {
    expect(() => new RefreshRequestProvenanceGuard(env as never).canActivate(ctx('acme.rab.test', 'http://other.rab.test'))).toThrow(ForbiddenException);
  });

  it('its own origin, a configured platform origin, and no Origin at all still pass', () => {
    const guard = new RefreshRequestProvenanceGuard(env as never);
    expect(guard.canActivate(ctx('acme.rab.test', 'http://acme.rab.test'))).toBe(true);
    expect(guard.canActivate(ctx('acme.rab.test', 'http://localhost:5173'))).toBe(true);
    expect(guard.canActivate(ctx('acme.rab.test'))).toBe(true); // native app / CLI: not a browser page
  });

  it('the default host is unchanged: a trusted workspace origin may refresh there', () => {
    expect(new RefreshRequestProvenanceGuard(env as never).canActivate(ctx('app.rab.test', 'http://acme.rab.test'))).toBe(true);
  });
});
