import { assertOneAddressProduction, oneAddressProductionProblems, sameSiteNoneOverrideActive } from './one-address';

/** BUG-001: production rab-api refuses to start unless the web app reaches it on one address through the edge Worker. */
describe('one-address production startup check', () => {
  const SECRET = 'e'.repeat(64);

  it('production with the secret and VITE_API_URL unset or /rest/v1 starts', () => {
    expect(oneAddressProductionProblems({ isProduction: true, edgeProxySecret: SECRET, viteApiUrl: undefined })).toEqual([]);
    expect(oneAddressProductionProblems({ isProduction: true, edgeProxySecret: SECRET, viteApiUrl: '/rest/v1' })).toEqual([]);
    expect(oneAddressProductionProblems({ isProduction: true, edgeProxySecret: SECRET, viteApiUrl: '  ' })).toEqual([]);
  });

  it('refuses production without the edge proxy secret', () => {
    expect(() => assertOneAddressProduction({ isProduction: true, edgeProxySecret: undefined, viteApiUrl: undefined })).toThrow(/CREWFLOW_EDGE_PROXY_SECRET is not set/);
    expect(() => assertOneAddressProduction({ isProduction: true, edgeProxySecret: '', viteApiUrl: undefined })).toThrow(/CREWFLOW_EDGE_PROXY_SECRET/);
  });

  it.each(['https://api.example.test/rest/v1', 'http://localhost:3000/rest/v1', '/rest/v2', 'rest/v1', '//api.example.test/rest/v1'])(
    'refuses production with VITE_API_URL=%s (not the relative /rest/v1)',
    (viteApiUrl) => {
      expect(() => assertOneAddressProduction({ isProduction: true, edgeProxySecret: SECRET, viteApiUrl })).toThrow(/VITE_API_URL must be the relative \/rest\/v1/);
    },
  );

  it('reports both problems together, and never prints a value', () => {
    let message = '';
    try {
      assertOneAddressProduction({ isProduction: true, edgeProxySecret: undefined, viteApiUrl: 'https://secret-host.example.test/rest/v1' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^Invalid environment configuration for production:\n/);
    expect(message).toMatch(/CREWFLOW_EDGE_PROXY_SECRET/);
    expect(message).toMatch(/VITE_API_URL/);
    expect(message).not.toContain('secret-host');
  });

  it('is a no-op outside production', () => {
    expect(oneAddressProductionProblems({ isProduction: false, edgeProxySecret: undefined, viteApiUrl: 'http://localhost:3000/rest/v1' })).toEqual([]);
  });

  describe('AUTH_COOKIE_SAME_SITE=none (owner, L1): refused in production without a written override', () => {
    const prod = { isProduction: true, edgeProxySecret: SECRET, viteApiUrl: undefined };
    const REASON = 'owner-approved rollback 2026-12-20 (BUG-001)';

    it('lax and strict start; none without an override is refused', () => {
      expect(oneAddressProductionProblems({ ...prod, sameSite: 'lax' })).toEqual([]);
      expect(oneAddressProductionProblems({ ...prod, sameSite: 'strict' })).toEqual([]);
      expect(() => assertOneAddressProduction({ ...prod, sameSite: 'none' })).toThrow(/AUTH_COOKIE_SAME_SITE=none is refused in production/);
    });

    it.each(['', '   ', 'yes', 'rollback', 'x'.repeat(19)])('an override shorter than 20 characters (%p) is not an override', (override) => {
      expect(() => assertOneAddressProduction({ ...prod, sameSite: 'none', sameSiteNoneOverride: override })).toThrow(/AUTH_COOKIE_SAME_SITE_NONE_OVERRIDE_UNSAFE/);
      expect(sameSiteNoneOverrideActive({ ...prod, sameSite: 'none', sameSiteNoneOverride: override })).toBe(false);
    });

    it('none with a written reason starts, and is reported as an active override (main.ts warns every start)', () => {
      expect(oneAddressProductionProblems({ ...prod, sameSite: 'none', sameSiteNoneOverride: REASON })).toEqual([]);
      expect(sameSiteNoneOverrideActive({ ...prod, sameSite: 'none', sameSiteNoneOverride: REASON })).toBe(true);
      // The override changes nothing when the mode is not none, and the refusal never echoes the reason.
      expect(sameSiteNoneOverrideActive({ ...prod, sameSite: 'lax', sameSiteNoneOverride: REASON })).toBe(false);
    });

    it('outside production none needs no override', () => {
      expect(oneAddressProductionProblems({ isProduction: false, edgeProxySecret: undefined, viteApiUrl: undefined, sameSite: 'none' })).toEqual([]);
      expect(sameSiteNoneOverrideActive({ isProduction: false, edgeProxySecret: undefined, viteApiUrl: undefined, sameSite: 'none', sameSiteNoneOverride: REASON })).toBe(false);
    });
  });
});
