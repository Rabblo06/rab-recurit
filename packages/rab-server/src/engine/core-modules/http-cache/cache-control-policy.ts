/**
 * Owner WB3 (OWNER-ANSWERS-AUDIT-2026-12-19): what a browser (or any cache) may keep of an API answer.
 *
 *  - `no-store` for payroll and personal data: nothing may keep a copy, not even the browser's own cache.
 *  - `private, no-cache` for every other authenticated answer: only the browser may keep it, and it must revalidate it
 *    with the API before every use (so an ETag route answers 304, PR #439), never a shared cache.
 *  - nothing for an unauthenticated answer outside the `no-store` list: the edge Worker then adds `no-store` (owner L4:
 *    "the Worker adds no-store only when the API sent no Cache-Control", packages/rab-edge/src/worker.mjs).
 *
 * A handler that sets its own `Cache-Control` (notifications' ETag replies, files, the payroll and report downloads)
 * keeps it: the default is written before the handler runs. Sign-out also sends `Clear-Site-Data: "cache"` (auth
 * controller), so what `private, no-cache` let the browser keep is dropped when the person signs out.
 */
export const NO_STORE = 'no-store';
export const PRIVATE_NO_CACHE = 'private, no-cache';

/** The API's route root; anything outside it (health, readiness) is not an API answer this policy covers. */
const API_ROOT = '/rest/v1';

/**
 * Route prefixes (under /rest/v1) whose answers are payroll or personal data. Each covers the prefix itself and every
 * path below it (`/staff` covers `/staff/:id/role-rates`, not `/staff-documents`, which is listed on its own).
 */
export const NO_STORE_ROUTE_PREFIXES: readonly { prefix: string; why: string }[] = [
  { prefix: '/payroll', why: 'payroll: runs, records, the payroll month, CSV exports, payslips and statements (/payroll/me), adjustments, holiday pay' },
  { prefix: '/reports', why: 'attendance and timesheet exports, their download links' },
  { prefix: '/attendance', why: 'attendance records: clock-in/out times, check-in, history, shift reports and attendance reviews' },
  { prefix: '/staff', why: 'staff personal details: profiles, contact details, documents, reviews, pay rates, time off' },
  { prefix: '/staff-documents', why: "a staff member's own documents and the document requirements" },
  { prefix: '/me/time-off', why: "a staff member's own time off" },
  { prefix: '/profile', why: "the signed-in person's own profile, sessions and devices" },
  { prefix: '/auth', why: 'identity (/auth/me), tokens on sign-in and refresh, second-factor setup and recovery codes' },
];

function apiPath(path: string): string | null {
  const clean = path.split('?')[0]!.replace(/\/+$/, '');
  if (clean === API_ROOT) return '/';
  return clean.startsWith(`${API_ROOT}/`) ? clean.slice(API_ROOT.length) : null;
}

/** The default `Cache-Control` for an API answer, or `null` to send none (the Worker then adds `no-store`). */
export function cacheControlFor(path: string, authenticated: boolean): string | null {
  const route = apiPath(path);
  if (route === null) return null;
  if (NO_STORE_ROUTE_PREFIXES.some(({ prefix }) => route === prefix || route.startsWith(`${prefix}/`))) return NO_STORE;
  return authenticated ? PRIVATE_NO_CACHE : null;
}
