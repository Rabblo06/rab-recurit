import { assertOneAddressProduction, oneAddressProductionProblems } from './one-address';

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
});
