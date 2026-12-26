// BUG-001: one address for the web app and the API, like Twenty's `window.location.origin`. A production build calls
// `/rest/v1` on the page's own host (the edge Worker on that address forwards it to the API; vite.config.ts refuses any
// other production VITE_API_URL). Development keeps the local API default unless VITE_API_URL says otherwise.
// Its own module because `import.meta` cannot be compiled by the CommonJS spec build: a spec that loads the real
// `shared/api.ts` mocks this file instead.
export const API_BASE_URL = import.meta.env.VITE_API_URL ?? (import.meta.env.PROD ? '/rest/v1' : 'http://localhost:3000/rest/v1');
