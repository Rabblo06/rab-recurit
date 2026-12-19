/**
 * BUG-001 (fail closed): a production build must call the API on the page's own address (`/rest/v1`, forwarded by each
 * workspace host's edge Worker, packages/rab-edge). An absolute API URL on another site is exactly the bug: browsers that
 * block third-party cookies (Safari, Firefox, Brave, Chrome with them off) sign the user straight back out. Unset is fine
 * (src/shared/api.ts then uses `/rest/v1`).
 * Rollback (owner-approved only): VITE_API_URL=https://<api-host>/rest/v1 also needs this check and the API's
 * one-address boot check (rab-server one-address.ts) reverted, and AUTH_COOKIE_SAME_SITE=none.
 */
export function assertProductionApiUrl(command: string, mode: string, apiUrl: string | undefined): void {
  if (command !== 'build' || mode !== 'production' || apiUrl === undefined || apiUrl.trim() === '/rest/v1') return;
  throw new Error('VITE_API_URL must be /rest/v1 (or unset) for a production build: the web app reaches the API on its own address.');
}
