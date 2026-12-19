import { assertProductionApiUrl } from './production-api-url';

/** BUG-001: a production build may only call the API on the page's own address. */
describe('assertProductionApiUrl', () => {
  it('a production build with VITE_API_URL unset or /rest/v1 is allowed', () => {
    expect(() => assertProductionApiUrl('build', 'production', undefined)).not.toThrow();
    expect(() => assertProductionApiUrl('build', 'production', '/rest/v1')).not.toThrow();
  });

  it.each(['https://api.example.test/rest/v1', 'http://localhost:3000/rest/v1', '//api.example.test/rest/v1', '/rest/v2', ''])(
    'a production build with VITE_API_URL=%p is refused',
    (apiUrl) => {
      expect(() => assertProductionApiUrl('build', 'production', apiUrl)).toThrow(/VITE_API_URL must be \/rest\/v1/);
    },
  );

  it('the dev server and non-production build modes keep any VITE_API_URL (local API on another port)', () => {
    expect(() => assertProductionApiUrl('serve', 'development', 'http://localhost:3000/rest/v1')).not.toThrow();
    expect(() => assertProductionApiUrl('serve', 'production', 'http://localhost:3000/rest/v1')).not.toThrow();
    expect(() => assertProductionApiUrl('build', 'development', 'http://localhost:3000/rest/v1')).not.toThrow();
  });
});
