import { applyEdgeProxy } from '../../utils/edge-proxy.util';
import { originMayActOnRequestHost, OriginHostPolicyEnv } from './origin-host-policy';

/** BUG-002: the one rule for which trusted Origin may act on (or read from) which request host. */
describe('originMayActOnRequestHost', () => {
  const values: Record<string, unknown> = {
    WORKSPACE_HOST_ROUTING_ENABLED: true,
    WORKSPACE_BASE_DOMAIN: 'rab.test',
    APP_URL: 'http://app.rab.test',
    ACCOUNTS_URL: undefined,
  };
  const env = (
    overrides: Record<string, unknown> = {},
    corsOrigins: string[] = ['http://localhost:5173'],
    proxy: { trustedProxyCidrs?: string[]; edgeProxyConfigured?: boolean } = {},
  ): OriginHostPolicyEnv => ({
    get: ((key: string) => (key in overrides ? overrides[key] : values[key])) as OriginHostPolicyEnv['get'],
    corsOrigins,
    trustedProxyCidrs: proxy.trustedProxyCidrs ?? [],
    edgeProxyConfigured: proxy.edgeProxyConfigured ?? false,
  });
  const onHost = (host: string) => ({ headers: { host }, socket: { remoteAddress: '127.0.0.1' } });

  it('a workspace address accepts its own origin (browsers serialise an Origin in lower case)', () => {
    expect(originMayActOnRequestHost('http://acme.rab.test', onHost('acme.rab.test'), env())).toBe(true);
    expect(originMayActOnRequestHost('http://acme.rab.test', onHost('ACME.rab.test'), env())).toBe(true);
  });

  it('ABUSE: a sibling workspace origin is refused on another workspace address', () => {
    expect(originMayActOnRequestHost('http://other.rab.test', onHost('acme.rab.test'), env())).toBe(false);
  });

  it('ABUSE: a look-alike origin that is not a workspace label is refused on a workspace address', () => {
    expect(originMayActOnRequestHost('http://acme.rab.test.evil.example', onHost('acme.rab.test'), env())).toBe(false);
    expect(originMayActOnRequestHost('null', onHost('acme.rab.test'), env())).toBe(false);
  });

  it('a configured platform origin (CORS_ORIGINS) may act on any workspace address', () => {
    expect(originMayActOnRequestHost('http://localhost:5173', onHost('acme.rab.test'), env())).toBe(true);
  });

  it('the default / app / API host is unchanged: any trusted origin may act there', () => {
    expect(originMayActOnRequestHost('http://acme.rab.test', onHost('app.rab.test'), env())).toBe(true);
    expect(originMayActOnRequestHost('http://acme.rab.test', onHost('localhost:3000'), env())).toBe(true);
  });

  it('host routing off (or no base domain): unchanged, always true', () => {
    expect(originMayActOnRequestHost('http://other.rab.test', onHost('acme.rab.test'), env({ WORKSPACE_HOST_ROUTING_ENABLED: false }))).toBe(true);
    expect(originMayActOnRequestHost('http://other.rab.test', onHost('acme.rab.test'), env({ WORKSPACE_BASE_DOMAIN: '' }))).toBe(true);
  });

  // #584 review I-2: the host inputs (edge Worker, trusted proxy, malformed values).
  describe('host inputs', () => {
    const SECRET = 'edge-secret-for-unit-tests-only';
    const edgeEnv = () => env({}, undefined, { edgeProxyConfigured: true });
    const edgeRequest = (headers: Record<string, string | string[]>) => {
      const req = { headers: { host: 'api.rab.test', 'x-crewflow-proxy-secret': SECRET, ...headers }, socket: { remoteAddress: '203.0.113.9' } };
      applyEdgeProxy(req, SECRET);
      return req;
    };

    it('edge-proxied: the forwarded host decides; own origin passes, a sibling is refused', () => {
      expect(originMayActOnRequestHost('http://acme.rab.test', edgeRequest({ 'x-forwarded-host': 'acme.rab.test' }), edgeEnv())).toBe(true);
      expect(originMayActOnRequestHost('http://other.rab.test', edgeRequest({ 'x-forwarded-host': 'acme.rab.test' }), edgeEnv())).toBe(false);
    });

    it('ABUSE (I-1): edge-proxied with no forwarded host is refused, not read as the default host', () => {
      expect(originMayActOnRequestHost('http://other.rab.test', edgeRequest({}), edgeEnv())).toBe(false);
      expect(originMayActOnRequestHost('http://localhost:5173', edgeRequest({}), edgeEnv())).toBe(false);
    });

    it('ABUSE: edge-proxied with an ambiguous forwarded host (repeated or comma-joined) is refused', () => {
      expect(originMayActOnRequestHost('http://acme.rab.test', edgeRequest({ 'x-forwarded-host': 'acme.rab.test, other.rab.test' }), edgeEnv())).toBe(false);
      expect(originMayActOnRequestHost('http://acme.rab.test', edgeRequest({ 'x-forwarded-host': ['acme.rab.test', 'other.rab.test'] }), edgeEnv())).toBe(false);
    });

    it('edge configured but the request came direct: no host can be named (default branch); its Host header is ignored', () => {
      const direct = { headers: { host: 'acme.rab.test', 'x-forwarded-host': 'acme.rab.test' }, socket: { remoteAddress: '203.0.113.9' } };
      applyEdgeProxy(direct, SECRET); // no secret header: 'direct'
      expect(originMayActOnRequestHost('http://other.rab.test', direct, edgeEnv())).toBe(true);
    });

    it('ABUSE: a malformed Host is refused', () => {
      expect(originMayActOnRequestHost('http://acme.rab.test', onHost('acme..rab.test'), env())).toBe(false);
      expect(originMayActOnRequestHost('http://acme.rab.test', { headers: { host: ['acme.rab.test', 'other.rab.test'] }, socket: { remoteAddress: '127.0.0.1' } }, env())).toBe(false);
    });

    it('X-Forwarded-Host from a peer that is NOT a trusted proxy is ignored (the Host header decides)', () => {
      const req = { headers: { host: 'acme.rab.test', 'x-forwarded-host': 'other.rab.test' }, socket: { remoteAddress: '198.51.100.20' } };
      const untrusted = env({}, undefined, { trustedProxyCidrs: ['10.0.0.0/8'] });
      expect(originMayActOnRequestHost('http://acme.rab.test', req, untrusted)).toBe(true);
      expect(originMayActOnRequestHost('http://other.rab.test', req, untrusted)).toBe(false);
    });

    it('X-Forwarded-Host from a trusted proxy peer decides', () => {
      const req = { headers: { host: 'internal:3000', 'x-forwarded-host': 'acme.rab.test' }, socket: { remoteAddress: '10.1.2.3' } };
      const trusted = env({}, undefined, { trustedProxyCidrs: ['10.0.0.0/8'] });
      expect(originMayActOnRequestHost('http://acme.rab.test', req, trusted)).toBe(true);
      expect(originMayActOnRequestHost('http://other.rab.test', req, trusted)).toBe(false);
    });
  });
});
