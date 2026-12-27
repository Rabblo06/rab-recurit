import { originMayActOnRequestHost, OriginHostPolicyEnv } from './origin-host-policy';

/** BUG-002: the one rule for which trusted Origin may act on (or read from) which request host. */
describe('originMayActOnRequestHost', () => {
  const values: Record<string, unknown> = {
    WORKSPACE_HOST_ROUTING_ENABLED: true,
    WORKSPACE_BASE_DOMAIN: 'rab.test',
    APP_URL: 'http://app.rab.test',
    ACCOUNTS_URL: undefined,
  };
  const env = (overrides: Record<string, unknown> = {}, corsOrigins: string[] = ['http://localhost:5173']): OriginHostPolicyEnv => ({
    get: ((key: string) => (key in overrides ? overrides[key] : values[key])) as OriginHostPolicyEnv['get'],
    corsOrigins,
    trustedProxyCidrs: [],
    edgeProxyConfigured: false,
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
});
