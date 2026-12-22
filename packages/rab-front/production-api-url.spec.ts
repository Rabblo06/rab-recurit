import { assertProductionApiUrl } from './production-api-url';

/** BUG-001: a production build may only call the API on the page's own address. */
describe('assertProductionApiUrl', () => {
  it('a production build with VITE_API_URL unset or /rest/v1 is allowed', () => {
    expect(assertProductionApiUrl('build', 'production', undefined)).toBeNull();
    expect(assertProductionApiUrl('build', 'production', '/rest/v1')).toBeNull();
  });

  it.each(['https://api.example.test/rest/v1', 'http://localhost:3000/rest/v1', '//api.example.test/rest/v1', '/rest/v2', ''])(
    'a production build with VITE_API_URL=%p is refused',
    (apiUrl) => {
      expect(() => assertProductionApiUrl('build', 'production', apiUrl)).toThrow(/VITE_API_URL must be \/rest\/v1/);
    },
  );

  it('rollback: an absolute https API URL builds only with a written override reason, and says so', () => {
    const reason = 'owner-approved rollback 2026-12-20, ticket BUG-001';
    expect(assertProductionApiUrl('build', 'production', 'https://api.example.test/rest/v1', reason)).toMatch(/CREWFLOW_CROSS_SITE_API_ROLLBACK_UNSAFE/);
    expect(assertProductionApiUrl('build', 'production', 'https://api.example.test/rest/v1/', reason)).toMatch(/WARNING/);
    // Too short a reason, or a non-https / non-/rest/v1 / credentialed URL, is still refused.
    expect(() => assertProductionApiUrl('build', 'production', 'https://api.example.test/rest/v1', 'yes')).toThrow(/VITE_API_URL must be/);
    for (const url of ['http://api.example.test/rest/v1', 'https://api.example.test/rest/v2', 'https://u:p@api.example.test/rest/v1', 'https://api.example.test/rest/v1?x=1', '//api.example.test/rest/v1']) {
      expect(() => assertProductionApiUrl('build', 'production', url, reason)).toThrow(/VITE_API_URL must be/);
    }
    expect(assertProductionApiUrl('build', 'production', '/rest/v1', reason)).toBeNull();
  });

  it('the dev server and non-production build modes keep any VITE_API_URL (local API on another port)', () => {
    expect(() => assertProductionApiUrl('serve', 'development', 'http://localhost:3000/rest/v1')).not.toThrow();
    expect(() => assertProductionApiUrl('serve', 'production', 'http://localhost:3000/rest/v1')).not.toThrow();
    expect(() => assertProductionApiUrl('build', 'development', 'http://localhost:3000/rest/v1')).not.toThrow();
  });
});
