import type { EnvironmentService } from '../environment/environment.service';
import { classifyRequestHost, classifyRequestOrigin, MinimalHostRequest, platformAuthoritiesFrom, requestHostHeader } from './request-host.util';

/** The parts of the environment the policy reads. Structural, so unit tests can pass a plain object. */
export type OriginHostPolicyEnv = Pick<EnvironmentService, 'corsOrigins' | 'trustedProxyCidrs' | 'edgeProxyConfigured'> & {
  get(key: 'WORKSPACE_HOST_ROUTING_ENABLED' | 'WORKSPACE_BASE_DOMAIN' | 'APP_URL' | 'ACCOUNTS_URL'): unknown;
};

/**
 * W6-E2E-03 / BUG-002: may an already-trusted `origin` act on THIS request's host with the browser's ambient credential?
 *
 * - On a workspace host (`<label>.<base domain>`), only that host's own origin and the configured platform origins
 *   (CORS_ORIGINS) may. Another workspace's origin, trusted for its OWN host, may not.
 * - Requests to the default, app or API host keep the existing behaviour (the fixed-API-host topology, where every
 *   workspace front calls the API cross-origin).
 * - Host routing off: unchanged (true).
 *
 * The same rule decides who may READ credentialed responses (CORS, `buildCorsOptionsDelegate`) and who may send a
 * cookie-authenticated MUTATION (`JwtAuthGuard`, `/auth/refresh`). It is pure: no lookup. Comparing labels is enough
 * because the caller has already proven the origin canonical and routable with `isTrustedOrigin`.
 */
export function originMayActOnRequestHost(origin: string, req: MinimalHostRequest, env: OriginHostPolicyEnv): boolean {
  const baseDomain = env.get('WORKSPACE_BASE_DOMAIN');
  if (env.get('WORKSPACE_HOST_ROUTING_ENABLED') !== true || typeof baseDomain !== 'string' || baseDomain.length === 0) return true;
  const config = {
    baseDomain,
    platformAuthorities: platformAuthoritiesFrom([env.get('APP_URL') as string | undefined, env.get('ACCOUNTS_URL') as string | undefined, ...env.corsOrigins]),
  };
  const fromHost = classifyRequestHost(requestHostHeader(req, env.trustedProxyCidrs, env.edgeProxyConfigured), config);
  if (fromHost.kind === 'none') return true;
  if (env.corsOrigins.includes(origin)) return true;
  if (fromHost.kind !== 'label') return false;
  const fromOrigin = classifyRequestOrigin(origin, config);
  return fromOrigin.kind === 'label' && fromOrigin.label.toLowerCase() === fromHost.label.toLowerCase();
}
