/**
 * BUG-001 (fail closed): a production build must call the API on the page's own address (`/rest/v1`, forwarded by the edge
 * Worker on the app address, packages/rab-edge). An absolute API URL on another site is exactly the bug: browsers that
 * block third-party cookies (Safari, Firefox, Brave, Chrome with them off) sign the user straight back out. Unset is fine
 * (src/shared/api.ts then uses `/rest/v1`).
 *
 * Rollback (owner decision: "the commented VITE_API_URL line, plus AUTH_COOKIE_SAME_SITE=none"): a production build with
 * VITE_API_URL=https://<api-host>/rest/v1 is accepted ONLY together with CREWFLOW_CROSS_SITE_API_ROLLBACK_UNSAFE=<written
 * reason, 20+ characters> in the build environment (never a VITE_ variable, so it is not baked into the page). The build
 * then prints a warning. Even then the URL must be an absolute https URL ending in /rest/v1. The API side needs its own
 * override for `none` (AUTH_COOKIE_SAME_SITE_NONE_OVERRIDE_UNSAFE, rab-server one-address.ts).
 */
export const PRODUCTION_API_URL = '/rest/v1';
export const ROLLBACK_REASON_MIN_LENGTH = 20;

/** Returns a warning line when the rollback override was used, null otherwise; throws when the build must not proceed. */
export function assertProductionApiUrl(command: string, mode: string, apiUrl: string | undefined, rollbackReason?: string): string | null {
  if (command !== 'build' || mode !== 'production' || apiUrl === undefined || apiUrl.trim() === PRODUCTION_API_URL) return null;
  if ((rollbackReason ?? '').trim().length >= ROLLBACK_REASON_MIN_LENGTH && isAbsoluteHttpsApiUrl(apiUrl)) {
    return 'WARNING: CREWFLOW_CROSS_SITE_API_ROLLBACK_UNSAFE is set: this production build calls the API on another site (BUG-001 rollback). Browsers that block third-party cookies will sign users out.';
  }
  throw new Error('VITE_API_URL must be /rest/v1 (or unset) for a production build: the web app reaches the API on its own address.');
}

function isAbsoluteHttpsApiUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname.replace(/\/$/, '') === PRODUCTION_API_URL;
  } catch {
    return false;
  }
}
