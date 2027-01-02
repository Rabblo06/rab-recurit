import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Owner I1 sweep: every place in rab-front that can send a request without the person asking for it. Each occurrence of
 * an automatic-trigger pattern must be listed below with how it is marked `X-Crewflow-Background: 1` (or why it sends
 * nothing automatically). A new poll, timer, page listener or raw transport fails this test until it is classified, and
 * a classification that no longer matches the code fails too. The behaviour behind each class is proved by
 * `automatic-requests.spec.tsx` and `features/settings/admin-panel/PlatformAdminIdle30Min.spec.tsx`.
 */
type How =
  /** A TanStack interval tick: marked by `automatic-queries.ts` (the timer provider runs every tick as automatic). */
  | 'query-interval'
  /** A TanStack tab-visible / back-online refetch: marked by `automatic-queries.ts` (its focus and online listeners). */
  | 'query-focus'
  /** The call site marks it itself: `runAutomatic(...)` or `backgroundHeaders(...)` (see the comment at the call site). */
  | 'marked-at-call-site'
  /** Implements the marking (`automatic-queries.ts`) or the shared polling policy (`polling.ts`). */
  | 'marking-machinery'
  /** Sends a request only as the direct result of the person's own input (typing debounce, a button, sign-in). */
  | 'person'
  /** Sends no request: a display clock, a focus/scroll helper, an animation, an object-URL cleanup, a toast pause. */
  | 'no-request';

type Pattern = 'refetchInterval' | 'pollingOptions' | 'focusRefetch' | 'setInterval' | 'pageListener' | 'rawTransport' | 'timer';

const PATTERNS: Record<Pattern, RegExp> = {
  refetchInterval: /\brefetchInterval\b(?!InBackground)/g,
  pollingOptions: /\bpollingOptions\(/g,
  focusRefetch: /\brefetchOnWindowFocus:\s*true|\brefetchOnReconnect\b/g,
  setInterval: /\bsetInterval\(/g,
  pageListener: /addEventListener\(\s*['"](?:visibilitychange|focus|online|pageshow)['"]/g,
  rawTransport: /\baxios\.(?:get|post|put|patch|delete|request)\(|(?<![.\w])fetch\(|\bfetchImpl\(|new EventSource\(|\bsendBeacon\(/g,
  // A one-shot timer only matters in a file that can send a request.
  timer: /\bsetTimeout\(/g,
};
const SENDS_REQUESTS = /shared\/api'|from '\.{1,2}\/api'|from '\.\.\/\.\.\/api'|invalidateQueries|refetchQueries|\.refetch\(|(?<![.\w])fetch\(/;

const MANIFEST: Record<string, Partial<Record<Pattern, [count: number, how: How]>>> = {
  'features/ai/AiApprovalCard.tsx': { setInterval: [1, 'no-request'] }, // countdown clock; the expiry re-read is runAutomatic
  'features/ai/aiStream.ts': { rawTransport: [2, 'marked-at-call-site'], timer: [1, 'marked-at-call-site'] }, // reconnects marked
  'features/ai/useAiAvailability.ts': { focusRefetch: [1, 'query-focus'] },
  'features/ai/useAiConversation.ts': { setInterval: [1, 'no-request'] }, // usage-limit countdown
  'features/auth/Login.tsx': { setInterval: [1, 'no-request'] }, // lockout countdown
  'features/auth/OAuthCallbackComplete.tsx': { rawTransport: [1, 'person'] }, // the Cancel button
  'features/auth/stepup/StepUpHost.tsx': { timer: [2, 'no-request'] }, // focus, retried until the field is enabled
  'features/dashboard/Dashboard.tsx': { timer: [2, 'no-request'] }, // entry animation phases
  'features/notifications/NotificationBell.tsx': { pollingOptions: [1, 'query-interval'] },
  'features/offers/Offers.tsx': { pollingOptions: [1, 'query-interval'] },
  'features/onboarding/CreateWorkspaceScreen.tsx': { timer: [1, 'person'] }, // address check while typing
  'features/onboarding/WorkspacePreparationScreen.tsx': { timer: [2, 'no-request'] }, // animation floor / ready beat
  'features/payroll/Payroll.tsx': { timer: [1, 'no-request'] }, // object-URL cleanup
  'features/payroll/PayrollRunsView.tsx': { timer: [1, 'no-request'] },
  'features/payroll/usePayroll.ts': { pollingOptions: [1, 'query-interval'], timer: [1, 'no-request'] },
  'features/reports/Reports.tsx': { refetchInterval: [1, 'query-interval'] },
  'features/reports/reportsApi.ts': { timer: [1, 'no-request'] },
  'features/scheduling/StaffSelectionPage.tsx': { timer: [1, 'person'] }, // search debounce
  'features/scheduling/VenueOfferPipeline.tsx': { pollingOptions: [1, 'query-interval'], timer: [2, 'no-request'] },
  'features/scheduling/VenueOffers.tsx': { pollingOptions: [1, 'query-interval'] },
  'features/settings/admin-panel/AdminPanelPage.tsx': { pollingOptions: [1, 'query-interval'] },
  'features/settings/admin-panel/AiAdminSections.tsx': { pollingOptions: [2, 'query-interval'] },
  'features/settings/admin-panel/HealthTab.tsx': { pollingOptions: [5, 'query-interval'], setInterval: [1, 'no-request'] }, // "checked N s ago"
  'features/settings/domains/WorkspaceDomainsPage.tsx': { timer: [1, 'no-request'] }, // "Copied"
  'features/settings/members/InviteMembersPanel.tsx': { pollingOptions: [1, 'query-interval'] },
  'features/settings/members/TeamMembersPanel.tsx': { timer: [1, 'person'] }, // search debounce
  'features/settings/profile/EmailChangeSection.tsx': { setInterval: [1, 'no-request'] }, // resend countdown
  'features/settings/myworkspace/MyWorkspaceDomainsPage.tsx': { timer: [2, 'person'] }, // address check while typing; "Copied"
  'features/up-next/UpNext.tsx': { refetchInterval: [3, 'query-interval'], setInterval: [1, 'marked-at-call-site'] }, // clock: runAutomatic
  'features/users/CreateUserModal.tsx': { timer: [3, 'no-request'] },
  'features/users/documents/StaffDocumentsSection.tsx': { timer: [1, 'no-request'] },
  'features/users/UserDetailPanel.tsx': { pollingOptions: [1, 'query-interval'] },
  'features/users/Users.tsx': { pollingOptions: [3, 'query-interval'] },
  'features/users/VenueManagerStaffPicker.tsx': { timer: [1, 'person'] }, // search debounce
  'shared/api.ts': { rawTransport: [2, 'marked-at-call-site'] }, // /auth/me and /auth/refresh: backgroundHeaders(...)
  'shared/components/arc/hold-to-confirm/hold-to-confirm.tsx': { pageListener: [1, 'no-request'] },
  'shared/components/arc/lib/use-today.ts': { pageListener: [2, 'no-request'] },
  'shared/components/kokonut/BackgroundPaths.tsx': { setInterval: [1, 'no-request'], pageListener: [1, 'no-request'] },
  'shared/hooks/useMyWorkspace.ts': { pollingOptions: [1, 'query-interval'] },
  'shared/lib/automatic-queries.ts': { setInterval: [1, 'marking-machinery'], pageListener: [2, 'marking-machinery'] },
  'shared/lib/polling.ts': { refetchInterval: [1, 'marking-machinery'], focusRefetch: [1, 'query-focus'], timer: [1, 'person'] }, // refreshQuery after an action; the back-online refresh, gated by Retry-After
  'shared/lib/query/persist/persisted-query-cache.ts': { timer: [2, 'no-request'] }, // IndexedDB write throttle and restore timeout; neither sends a request
  'shared/lib/realtime-client.ts': { pageListener: [1, 'marked-at-call-site'], rawTransport: [1, 'marked-at-call-site'], timer: [4, 'marked-at-call-site'] }, // every connect marked
  'shared/lib/RealtimeProvider.tsx': { timer: [2, 'marked-at-call-site'] }, // event and reconcile refreshes: runAutomatic
  'shared/lib/SessionProvider.tsx': { pageListener: [1, 'marked-at-call-site'], timer: [2, 'marked-at-call-site'] }, // visibility re-check, boot retry
  'shared/lib/theme.ts': { timer: [1, 'person'] }, // saves the theme the person picked
  'shell/GlobalSearch.tsx': { timer: [1, 'person'] },
  'shell/NavShortcuts.tsx': { timer: [2, 'person'] },
  'shell/ToastHost.tsx': { pageListener: [1, 'no-request'] },
};

const SRC = join(__dirname, '..', '..');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.spec\.|TestKit|testKit|setup-tests|jest-jsdom/.test(entry.name) ? [path] : [];
  });
}

function scan(): Record<string, Partial<Record<Pattern, number>>> {
  const found: Record<string, Partial<Record<Pattern, number>>> = {};
  for (const file of sourceFiles(SRC)) {
    const src = strip(readFileSync(file, 'utf8'));
    const rel = relative(SRC, file).replace(/\\/g, '/');
    for (const [name, re] of Object.entries(PATTERNS) as [Pattern, RegExp][]) {
      if (name === 'timer' && !SENDS_REQUESTS.test(src)) continue;
      const count = (src.match(re) ?? []).length;
      if (count) (found[rel] ??= {})[name] = count;
    }
  }
  return found;
}

it('every automatic-trigger call site in rab-front is classified (owner I1: automatic requests are marked background)', () => {
  const found = scan();
  const problems: string[] = [];
  for (const [file, patterns] of Object.entries(found)) {
    for (const [name, count] of Object.entries(patterns) as [Pattern, number][]) {
      const listed = MANIFEST[file]?.[name];
      if (!listed) problems.push(`${file}: ${count} × ${name} is not classified — mark it (runAutomatic / backgroundHeaders) and list it here`);
      else if (listed[0] !== count) problems.push(`${file}: ${name} found ${count}, listed ${listed[0]} — classify the new or removed call site`);
    }
  }
  for (const [file, patterns] of Object.entries(MANIFEST)) {
    for (const name of Object.keys(patterns) as Pattern[]) if (!found[file]?.[name]) problems.push(`${file}: ${name} is listed but no longer found — remove it from the manifest`);
  }
  expect(problems).toEqual([]);
});

it('the call sites classified as marked at the call site really mark (runAutomatic / backgroundHeaders / bootstrapSession({ background }))', () => {
  for (const [file, patterns] of Object.entries(MANIFEST)) {
    if (!Object.values(patterns).some((entry) => entry?.[1] === 'marked-at-call-site')) continue;
    const src = readFileSync(join(SRC, file), 'utf8');
    expect({ file, marks: /runAutomatic\(|backgroundHeaders\(|BACKGROUND_REQUEST_HEADER|background: (?:true|retry > 0)/.test(src) }).toEqual({ file, marks: true });
  }
});
