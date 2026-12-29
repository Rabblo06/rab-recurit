import { applyEdgeProxy, EDGE_PROXY_SECRET_HEADER, edgeProxyVerdictOf, secretsMatch, verifyEdgeProxy } from './edge-proxy.util';

/**
 * BUG-001 (owner decision, option c): the API believes the edge Worker's X-Forwarded-Host / X-Forwarded-For only when
 * X-Crewflow-Proxy-Secret matches CREWFLOW_EDGE_PROXY_SECRET, compared in constant time. Abuse cases: a forged
 * X-Forwarded-Host without the secret is ignored, a wrong secret is refused (never downgraded to "direct").
 */
const SECRET = 'e'.repeat(64);
const headers = (h: Record<string, string | string[]>) => ({ headers: { ...h } as Record<string, string | string[] | undefined> });

describe('verifyEdgeProxy', () => {
  it('no secret header: direct, and a forged X-Forwarded-Host / X-Forwarded-For is not read', () => {
    expect(verifyEdgeProxy(headers({ 'x-forwarded-host': 'victim.example.test', 'x-forwarded-for': '203.0.113.9' }), SECRET)).toEqual({ kind: 'direct' });
    expect(verifyEdgeProxy(headers({ 'x-forwarded-host': 'victim.example.test' }), undefined)).toEqual({ kind: 'direct' });
  });

  it('the right secret: proxied, with the single X-Forwarded-Host and the first X-Forwarded-For entry', () => {
    expect(
      verifyEdgeProxy(headers({ [EDGE_PROXY_SECRET_HEADER]: SECRET, 'x-forwarded-host': 'issac.example.test', 'x-forwarded-for': '198.51.100.7, 172.16.0.1' }), SECRET),
    ).toEqual({ kind: 'proxied', host: 'issac.example.test', clientIp: '198.51.100.7' });
  });

  it('the right secret but an ambiguous host: proxied with host null (resolves to no workspace), never "first wins"', () => {
    expect(verifyEdgeProxy(headers({ [EDGE_PROXY_SECRET_HEADER]: SECRET, 'x-forwarded-host': 'a.example.test, b.example.test' }), SECRET)).toMatchObject({
      kind: 'proxied',
      host: null,
    });
    expect(verifyEdgeProxy(headers({ [EDGE_PROXY_SECRET_HEADER]: SECRET, 'x-forwarded-host': ['a.example.test', 'b.example.test'] }), SECRET)).toMatchObject({
      kind: 'proxied',
      host: null,
    });
    expect(verifyEdgeProxy(headers({ [EDGE_PROXY_SECRET_HEADER]: SECRET }), SECRET)).toMatchObject({ kind: 'proxied', host: undefined });
  });

  it('a non-IP first X-Forwarded-For entry is not used as the client address', () => {
    expect(verifyEdgeProxy(headers({ [EDGE_PROXY_SECRET_HEADER]: SECRET, 'x-forwarded-for': 'unknown, 198.51.100.7' }), SECRET)).toMatchObject({ clientIp: undefined });
  });

  it.each([
    ['a wrong secret', { [EDGE_PROXY_SECRET_HEADER]: 'f'.repeat(64) }],
    ['a prefix of the secret', { [EDGE_PROXY_SECRET_HEADER]: SECRET.slice(0, 63) }],
    ['the secret plus a suffix', { [EDGE_PROXY_SECRET_HEADER]: `${SECRET}x` }],
    ['an empty secret', { [EDGE_PROXY_SECRET_HEADER]: '' }],
    ['a repeated secret header', { [EDGE_PROXY_SECRET_HEADER]: [SECRET, SECRET] }],
  ])('%s: refused (403 upstream), not treated as a direct request', (_label, h) => {
    expect(verifyEdgeProxy(headers({ ...h, 'x-forwarded-host': 'victim.example.test' }), SECRET)).toEqual({ kind: 'refused' });
  });

  it('a secret header while this API has none configured: refused (a misrouted or probing request)', () => {
    expect(verifyEdgeProxy(headers({ [EDGE_PROXY_SECRET_HEADER]: SECRET }), undefined)).toEqual({ kind: 'refused' });
    expect(verifyEdgeProxy(headers({ [EDGE_PROXY_SECRET_HEADER]: SECRET }), '')).toEqual({ kind: 'refused' });
  });
});

describe('secretsMatch', () => {
  it('equal strings match; any difference (length included) does not', () => {
    expect(secretsMatch(SECRET, SECRET)).toBe(true);
    expect(secretsMatch(SECRET, `${SECRET}0`)).toBe(false);
    expect(secretsMatch('', SECRET)).toBe(false);
  });
});

describe('applyEdgeProxy', () => {
  it('records the verdict once and removes the secret header from the request', () => {
    const req = headers({ [EDGE_PROXY_SECRET_HEADER]: SECRET, 'x-forwarded-host': 'issac.example.test' });
    const verdict = applyEdgeProxy(req, SECRET);
    expect(verdict.kind).toBe('proxied');
    expect(req.headers[EDGE_PROXY_SECRET_HEADER]).toBeUndefined();
    expect(edgeProxyVerdictOf(req)).toBe(verdict);
    // A second call (the header is gone now) returns the recorded verdict, not a fresh "direct".
    expect(applyEdgeProxy(req, SECRET)).toBe(verdict);
  });

  it('a request that never passed the middleware has no verdict', () => {
    expect(edgeProxyVerdictOf({ headers: {} })).toBeUndefined();
  });
});
