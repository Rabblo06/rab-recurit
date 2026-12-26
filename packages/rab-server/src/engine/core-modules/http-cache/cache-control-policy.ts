import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';

/**
 * Owner decision H24 (corrected 23 Dec 2026 11:05): what a browser (or any cache) may keep of an API answer.
 *
 *  - `no-store` (never cached): sign-in, sign-out, refresh, MFA and password-reset endpoints; account, security and admin
 *    settings; payroll, timesheets, attendance and invoices; staff personal details (NO_STORE_ROUTES below); every
 *    response that sets a cookie; every error response (status 400 and above); anything outside the API root.
 *  - `private, no-cache` for every other API answer (shift lists, offers, notifications, dashboards and other polled
 *    data): only the browser or app may keep it, it must check with the API before every reuse, and an unchanged answer
 *    is a 304 (Express's ETag on every JSON body, the notification routes' own tag from PR #439).
 *
 * Enforced when the status line is written, not when a handler runs: `enforceCacheControl` wraps `res.writeHead` (which
 * Node also calls itself, through `_implicitHeader`, for `res.send` / `res.json` / `res.end`), so the final status and
 * `Set-Cookie` are known and nothing set earlier (a handler, an `@Header()`, a library, a header object handed to
 * `writeHead`) can leave with another value. A handler may make its answer stricter (`no-store`, or `private, no-cache`
 * plus `no-transform` / `must-revalidate` such as the event stream's), never looser: only those two classes leave.
 * There is no invoice endpoint yet; a new one must be added to NO_STORE_ROUTES.
 */
export const NO_STORE = 'no-store';
export const PRIVATE_NO_CACHE = 'private, no-cache';

/** The API's route root; anything outside it (health, readiness, probes, unknown paths) is `no-store`. */
const API_ROOT = '/rest/v1';

/**
 * Route prefixes (under /rest/v1) that are always `no-store`. Each covers the prefix itself and every path below it
 * (`/staff` covers `/staff/:id/role-rates`, never `/staffing`).
 */
export const NO_STORE_ROUTES: readonly { prefix: string; why: string }[] = [
  { prefix: '/auth', why: 'sign-in, sign-out, refresh, identity (/auth/me), MFA and step-up, set / forgot / reset password, OAuth, login handoff' },
  { prefix: '/invitations', why: 'invitation acceptance: the first password and sign-in of a new account' },
  { prefix: '/member-invitations', why: 'member invitations and their acceptance: the first password and sign-in of a new member' },
  { prefix: '/profile', why: "account settings: the signed-in person's own profile, sessions and devices" },
  { prefix: '/email-change', why: 'account settings: email change' },
  { prefix: '/push/devices', why: "account settings: the person's registered devices" },
  { prefix: '/workspace', why: 'admin settings: the workspace settings, including its sign-in and MFA policy (/workspace/security)' },
  { prefix: '/roles', why: 'admin settings: roles and their permissions' },
  { prefix: '/ai/settings', why: "admin settings: the organisation's AI model, instructions and assistant settings" },
  { prefix: '/audit-logs', why: 'admin: the audit log (who did what, from which address)' },
  { prefix: '/admin', why: 'admin settings: the platform admin panel, organisations, their settings and security, users, audit, queues' },
  { prefix: '/payroll', why: 'payroll: runs, records, the payroll month, exports, payslips and statements, adjustments, holiday pay' },
  { prefix: '/reports', why: 'timesheets: attendance, hours and payroll exports and their download links' },
  { prefix: '/attendance', why: 'attendance: clock-in/out, history, shift reports and attendance reviews' },
  { prefix: '/timeline/attendance', why: "attendance: one attendance record's history" },
  { prefix: '/timeline/payroll-records', why: "payroll: one payroll record's history" },
  { prefix: '/staff', why: 'staff personal details: profiles, contact details, reviews, pay rates, time off, password reset' },
  { prefix: '/timeline/staff', why: "staff personal details: one staff member's history" },
  { prefix: '/staff-documents', why: "staff personal details: a staff member's own documents and the document requirements" },
  { prefix: '/files', why: 'staff personal details: uploaded documents and pictures' },
  { prefix: '/time-off', why: 'staff personal details: time off and its approval' },
  { prefix: '/me/time-off', why: "staff personal details: a staff member's own time off" },
  { prefix: '/managers', why: "personal details of the organisation's managers (and their password reset)" },
  { prefix: '/venue-managers', why: 'personal details of venue managers (and their password reset)' },
  { prefix: '/org-admin/venue-managers', why: 'personal details of venue managers and their teams' },
  { prefix: '/members', why: 'personal details of workspace members' },
];

/**
 * Path segments that are no-store under ANY prefix: pay rates (`/venues/:id/role-rates`, `/staff/:id/role-rates`),
 * password reset of another account (`/managers/:id/reset-password`, ...) and MFA (`/admin/users/:id/mfa/reset`).
 */
export const NO_STORE_SEGMENTS: readonly string[] = ['role-rates', 'reset-password', 'mfa'];

function apiPath(url: string): string | null {
  // Express routes match case-insensitively (no `case sensitive routing`), so `/rest/v1/Payroll` reaches the payroll
  // handler: the class is decided on the lower-cased path.
  const clean = url.split('?')[0]!.replace(/\/+$/, '').toLowerCase();
  if (clean === API_ROOT) return '/';
  return clean.startsWith(`${API_ROOT}/`) ? clean.slice(API_ROOT.length) : null;
}

/** The class of a path before status and cookies are known: `no-store` for the list above, else `private, no-cache`. */
export function routeCacheControl(url: string): typeof NO_STORE | typeof PRIVATE_NO_CACHE {
  const route = apiPath(url);
  if (route === null) return NO_STORE;
  if (NO_STORE_ROUTES.some(({ prefix }) => route === prefix || route.startsWith(`${prefix}/`))) return NO_STORE;
  return route.split('/').some((segment) => NO_STORE_SEGMENTS.includes(segment)) ? NO_STORE : PRIVATE_NO_CACHE;
}

const directivesOf = (value: string) =>
  value
    .toLowerCase()
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean);

/** A handler's own value is kept only when it is at least as strict as `private, no-cache` (the event stream's). */
function strictEnough(value: string): boolean {
  const directives = directivesOf(value);
  return directives.includes('private') && directives.includes('no-cache') && directives.every((d) => ['private', 'no-cache', 'no-transform', 'must-revalidate'].includes(d));
}

/**
 * The value that leaves: `no-store` for a no-store route, an error, a cookie, or a handler that asked for it; otherwise
 * `private, no-cache` (or the handler's stricter variant of it).
 */
export function finalCacheControl(input: { url: string; status: number; setsCookie: boolean; handlerValue: string | null }): string {
  const handler = input.handlerValue?.trim() ?? '';
  if (routeCacheControl(input.url) === NO_STORE || input.status >= 400 || input.setsCookie || directivesOf(handler).includes('no-store')) return NO_STORE;
  return handler && strictEnough(handler) ? handler : PRIVATE_NO_CACHE;
}

const ENFORCED = Symbol.for('crewflow.http-cache.policy');

type Patched = ServerResponse & { [ENFORCED]?: true };

function headerText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return Array.isArray(value) ? value.join(', ') : String(value);
}

type HeaderEntry = { name: string; value: unknown; write: (v: string) => void };

/** The entries of a header argument of `writeHead` (object, Node's flat array or nested array), each writable. */
function headerEntries(headers: unknown): HeaderEntry[] {
  if (!headers || typeof headers !== 'object') return [];
  const entries: HeaderEntry[] = [];
  if (Array.isArray(headers)) {
    if (headers.length > 0 && Array.isArray(headers[0])) {
      for (const pair of headers as unknown[][]) if (typeof pair[0] === 'string') entries.push({ name: pair[0], value: pair[1], write: (v) => (pair[1] = v) });
    } else {
      for (let i = 0; i + 1 < headers.length; i += 2) {
        const name = headers[i];
        if (typeof name === 'string') entries.push({ name, value: headers[i + 1], write: (v) => (headers[i + 1] = v) });
      }
    }
    return entries;
  }
  const record = headers as OutgoingHttpHeaders;
  for (const name of Object.keys(record)) entries.push({ name, value: record[name], write: (v) => (record[name] = v) });
  return entries;
}

/** Makes every response written on `res` carry the H24 `Cache-Control` for its path, status and cookies. Idempotent. */
export function enforceCacheControl(req: Pick<IncomingMessage, 'url'> & { originalUrl?: string }, res: ServerResponse): void {
  const response = res as Patched;
  if (response[ENFORCED]) return;
  response[ENFORCED] = true;
  const url = req.originalUrl ?? req.url ?? '/';
  if (!response.headersSent) response.setHeader('Cache-Control', routeCacheControl(url));
  const writeHead = response.writeHead;
  response.writeHead = function writeHeadWithPolicy(this: ServerResponse, ...args: unknown[]) {
    if (!this.headersSent) {
      const entries = headerEntries(args[args.length - 1]);
      const passedCacheControl = entries.filter((e) => e.name.toLowerCase() === 'cache-control');
      const passedCookie = entries.some((e) => e.name.toLowerCase() === 'set-cookie' && e.value !== undefined && e.value !== null);
      const value = finalCacheControl({
        url,
        status: Number(args[0]),
        setsCookie: passedCookie || this.hasHeader('set-cookie'),
        handlerValue: passedCacheControl.length > 0 ? headerText(passedCacheControl[passedCacheControl.length - 1]!.value) : headerText(this.getHeader('cache-control')),
      });
      this.setHeader('Cache-Control', value);
      for (const entry of passedCacheControl) entry.write(value);
    }
    return (writeHead as unknown as (...a: unknown[]) => ServerResponse).apply(this, args);
  } as unknown as ServerResponse['writeHead'];
}
