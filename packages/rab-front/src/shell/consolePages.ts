import type { QueryClient } from '@tanstack/react-query';
import { lazyWithPreload, preloadQuietly } from '../shared/lib/lazyWithPreload';
import { jobRolesQuery } from '../shared/queries/navQueries';
import { venuesWithArchivedQuery } from '../features/scheduling/schedulingQueries';
import { preloadPhoneInput } from '../features/users/LazyPhoneInput';
import { loadAddressCountries } from '../shared/components/AddressInput';

/**
 * Every console page (the routes inside `Layout`), code-split as before, but PRELOADABLE (fast first navigation,
 * 2026-11-11). `App.tsx` routes to these components; the shell preloads them when the browser is idle after sign-in and
 * when a nav link is hovered or focused, so the first click no longer waits for the page's code. Each import also retries
 * once and recovers from a chunk a newer deploy removed (`lazyWithPreload`).
 *
 * Preloading only downloads JavaScript; prefetching only runs the same GET the page itself runs, with the same session.
 * Nothing here decides what a user may see: every route and every API call stays enforced server-side.
 */
// W2 (web speed): the Dashboard and Up next are lazy too, so the first download (the sign-in page) carries only Login and
// the shell. App.tsx preloads the Dashboard when the browser is idle, so signing in does not wait for it.
export const Dashboard = lazyWithPreload(() => import('../features/dashboard/Dashboard'));
export const UpNextRoute = lazyWithPreload(() => import('./UpNextRoute'));
export const AiChatPage = lazyWithPreload(() => import('../features/ai/AiChatPage'));
export const Users = lazyWithPreload(() => import('../features/users/Users'));
export const Shifts = lazyWithPreload(() => import('../features/scheduling/Shifts'));
export const Offers = lazyWithPreload(() => import('../features/offers/Offers'));
export const VenueOffers = lazyWithPreload(() => import('../features/scheduling/VenueOffers'));
export const VenueOfferPipeline = lazyWithPreload(() => import('../features/scheduling/VenueOfferPipeline'));
export const Calendar = lazyWithPreload(() => import('../features/scheduling/Calendar'));
export const Payroll = lazyWithPreload(() => import('../features/payroll/Payroll'));
export const Venues = lazyWithPreload(() => import('../features/venues/Venues'));
export const AuditLog = lazyWithPreload(() => import('../features/audit/AuditLog'));
export const Reports = lazyWithPreload(() => import('../features/reports/Reports'));
export const HelpCenter = lazyWithPreload(() => import('../features/help/HelpCenter'));
export const Support = lazyWithPreload(() => import('../features/help/Support'));
export const SettingsLayout = lazyWithPreload(() => import('../features/settings/layout/SettingsLayout'));
export const ProfilePage = lazyWithPreload(() => import('../features/settings/profile/ProfilePage'));
export const ExperiencePage = lazyWithPreload(() => import('../features/settings/experience/ExperiencePage'));
export const AccountPage = lazyWithPreload(() => import('../features/settings/account/AccountPage'));
export const SecurityPage = lazyWithPreload(() => import('../features/settings/security/SecurityPage'));
export const AiSettingsPage = lazyWithPreload(() => import('../features/settings/ai/AiSettingsPage'));
export const WorkspaceGeneralPage = lazyWithPreload(() => import('../features/settings/workspace/WorkspaceGeneralPage'));
export const SecurityAuthenticationPage = lazyWithPreload(() => import('../features/settings/workspace/SecurityAuthenticationPage'));
export const WorkspaceDomainsPage = lazyWithPreload(() => import('../features/settings/domains/WorkspaceDomainsPage'));
export const MyWorkspaceGeneralPage = lazyWithPreload(() => import('../features/settings/myworkspace/MyWorkspaceGeneralPage'));
export const MyWorkspaceDomainsPage = lazyWithPreload(() => import('../features/settings/myworkspace/MyWorkspaceDomainsPage'));
export const MembersPage = lazyWithPreload(() => import('../features/settings/members/MembersPage'));
export const WorkspaceRolesPage = lazyWithPreload(() => import('../features/settings/roles/WorkspaceRolesPage'));
export const RoleEditorLayout = lazyWithPreload(() => import('../features/settings/roles/RoleEditorLayout'));
export const RoleEditorMain = lazyWithPreload(() => import('../features/settings/roles/RoleEditorMain'));
export const SelectObjectStep = lazyWithPreload(() => import('../features/settings/roles/RoleObjectSteps').then((m) => ({ default: m.SelectObjectStep })));
export const ObjectPermissionsStep = lazyWithPreload(() => import('../features/settings/roles/RoleObjectSteps').then((m) => ({ default: m.ObjectPermissionsStep })));
export const InitialManagerPage = lazyWithPreload(() => import('../features/settings/workspace/InitialManagerPage'));
export const AdminPanelPage = lazyWithPreload(() => import('../features/settings/admin-panel/AdminPanelPage'));

type Preloadable = { preload: () => Promise<unknown> };

/** What one nav destination needs: its code (both levels for nested routes) and the data it reads first. */
interface NavTarget {
  pages: Preloadable[];
  /** Only queries whose key does not depend on page state (the list pages' keys come from saved table state). */
  prefetch?: (qc: QueryClient) => void;
}

// qc.prefetchQuery never throws and does nothing while the cached data is still fresh (each query's staleTime).
// §4: only cache-first reads are prefetched. Session and permission checks, payroll and attendance always ask the server
// when the page opens (shared/lib/query/cache-policy.ts), so a hover prefetch of them would only be a second request;
// the app's client skips one anyway (CachePolicyQueryClient.prefetchQuery).
/** Keyed by the path the nav link points at. Settings needs BOTH levels: its layout and the profile page inside it. */
export const NAV_TARGETS: Record<string, NavTarget> = {
  '/': { pages: [Dashboard] },
  '/up-next': { pages: [UpNextRoute] },
  '/users': { pages: [Users], prefetch: (qc) => void qc.prefetchQuery(jobRolesQuery()) },
  '/shifts': {
    pages: [Shifts],
    prefetch: (qc) => { void qc.prefetchQuery(venuesWithArchivedQuery()); void qc.prefetchQuery(jobRolesQuery()); },
  },
  '/payroll': { pages: [Payroll] },
  '/offers': { pages: [Offers] },
  '/calendar': {
    pages: [Calendar],
    prefetch: (qc) => { void qc.prefetchQuery(venuesWithArchivedQuery()); void qc.prefetchQuery(jobRolesQuery()); },
  },
  '/venues': { pages: [Venues] },
  '/venue-offers': { pages: [VenueOffers] },
  '/audit': { pages: [AuditLog] },
  '/reports': { pages: [Reports] },
  '/help': { pages: [HelpCenter] },
  '/support': { pages: [Support] },
  // No data prefetch: the signed-in sessions are a session check, read fresh when the page opens (§4).
  '/settings/profile': { pages: [SettingsLayout, ProfilePage] },
  '/chat': { pages: [AiChatPage] },
};

/** The pages most people open first: preloaded (code only) when the browser is idle after sign-in. */
const IDLE_PRELOAD_PATHS = ['/', '/users', '/shifts', '/payroll', '/offers', '/calendar', '/venues', '/settings/profile'];

/**
 * Owner prompt 2026-12-26 §2: every other destination a sidebar, settings or command-palette link can open, code only
 * (like Twenty's hover preload, navigation/components/MainNavigationDrawerEditButton.tsx:43 → a lazy component's
 * `.preload()`). No data: these pages' first reads are settings, sessions or permission checks the page asks the server
 * for when it opens.
 */
export const CODE_ONLY_TARGETS: Record<string, NavTarget> = {
  '/shifts/open': { pages: [Shifts] },
  '/shifts/draft': { pages: [Shifts] },
  '/shifts/completed': { pages: [Shifts] },
  '/offers/pending': { pages: [Offers] },
  '/offers/awaiting-confirmation': { pages: [Offers] },
  '/offers/confirmed': { pages: [Offers] },
  '/venues/archived': { pages: [Venues] },
  '/settings': { pages: [SettingsLayout, ProfilePage] }, // its index redirects to the profile page
  '/settings/experience': { pages: [SettingsLayout, ExperiencePage] },
  '/settings/account': { pages: [SettingsLayout, AccountPage] },
  '/settings/account/emails': { pages: [SettingsLayout, AccountPage] },
  '/settings/account/calendar': { pages: [SettingsLayout, AccountPage] },
  '/settings/security': { pages: [SettingsLayout, ProfilePage] },
  '/settings/my-workspace': { pages: [SettingsLayout, MyWorkspaceGeneralPage] },
  '/settings/my-workspace/domains': { pages: [SettingsLayout, MyWorkspaceDomainsPage] },
  '/settings/workspace': { pages: [SettingsLayout, WorkspaceGeneralPage] },
  '/settings/workspace/security': { pages: [SettingsLayout, SecurityAuthenticationPage] },
  '/settings/workspace/domains': { pages: [SettingsLayout, WorkspaceDomainsPage] },
  '/settings/workspace/members': { pages: [SettingsLayout, MembersPage] },
  '/settings/workspace/roles': { pages: [SettingsLayout, WorkspaceRolesPage] },
  '/settings/workspace/team': { pages: [SettingsLayout, InitialManagerPage] },
  '/settings/ai': { pages: [SettingsLayout, AiSettingsPage] },
  '/settings/admin': { pages: [SettingsLayout, AdminPanelPage] },
};

/** The target for a link's path; a query string or fragment (`?tab=roles`) and a trailing slash are ignored. */
export function navTargetFor(path: string): NavTarget | undefined {
  const bare = path.split(/[?#]/, 1)[0].replace(/(.)\/+$/, '$1');
  return Object.hasOwn(NAV_TARGETS, bare) ? NAV_TARGETS[bare] : Object.hasOwn(CODE_ONLY_TARGETS, bare) ? CODE_ONLY_TARGETS[bare] : undefined;
}

/**
 * Hover/focus on a nav link: the page's code plus its fixed-key data. The code downloads once per page load however often
 * the link is hovered (`lazyWithPreload` keeps the first import; a failed one is forgotten and tried again next time), and
 * react-query sends nothing while the data is still fresh. Unknown paths do nothing.
 */
export function preloadNavTarget(path: string, qc?: QueryClient): void {
  const target = navTargetFor(path);
  if (!target) return;
  target.pages.forEach(preloadQuietly);
  if (qc) target.prefetch?.(qc);
}

/** What the shell hands to links through `PreloadIntentProvider`: `codeOnly` downloads the page and prefetches nothing. */
export function preloadIntentFor(qc: QueryClient): (path: string, options?: { codeOnly?: boolean }) => void {
  return (path, options) => preloadNavTarget(path, options?.codeOnly ? undefined : qc);
}

/** Idle preload after sign-in: code only (no API calls), one page after another so it never competes with real work. */
export async function preloadMainPages(): Promise<void> {
  for (const path of IDLE_PRELOAD_PATHS) {
    for (const page of NAV_TARGETS[path].pages) {
      try {
        await page.preload();
      } catch {
        // A failed background preload is ignored; the route retries when it is actually opened.
      }
    }
  }
  // The phone field used by the shell's user drawers (Create staff, user detail), split out of the first-load bundle.
  await preloadPhoneInput();
  // AddressInput's country list (flags and names), split out the same way (W2, web speed).
  await loadAddressCountries().catch(() => {});
}

/**
 * Runs `task` once the browser is idle (`requestIdleCallback`, or a short timeout where it does not exist). Skipped when
 * the user asked to save data. Returns a cancel function.
 */
export function whenIdle(task: () => void, timeoutMs = 2_000): () => void {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return () => {};
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof w.requestIdleCallback === 'function') {
    const id = w.requestIdleCallback(task, { timeout: timeoutMs });
    return () => w.cancelIdleCallback?.(id);
  }
  const id = window.setTimeout(task, 1_500);
  return () => window.clearTimeout(id);
}
