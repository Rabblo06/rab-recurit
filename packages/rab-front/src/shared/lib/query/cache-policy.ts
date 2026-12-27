import type { Query, QueryKey } from '@tanstack/react-query';

/**
 * Owner prompt 2026-12-26 §4: cache-first reads, like Twenty's Apollo cache, on react-query (no Apollo, no GraphQL).
 *
 * Every query key belongs to one data class. The class decides how long a cached answer counts as fresh (cache-first:
 * a fresh answer is shown straight away and not asked for again), whether the server must be asked every time a screen
 * opens (never cache-first), and when returning to the tab refreshes it. The rules per class are written up in
 * docs/WEB-CACHE-RULES.md; this table is what enforces them. `create-app-query-client.ts` applies it to every query of
 * the app's client, so a call site cannot make a never-cache-first query cache-first by passing its own `staleTime`.
 *
 * The cache is never an access control. The server authorises every request and stays the source of truth; this only
 * decides when the browser asks again.
 */
export type CacheClass = 'session' | 'network-only' | 'money' | 'attendance' | 'reference' | 'list';

export interface ClassBehaviour {
  /** How long a cached answer is fresh (ms) when the call site sets nothing. Ignored for never-cache-first classes. */
  staleTime: number;
  /** Never cache-first: every screen that opens asks the server, whatever the call site says. */
  alwaysAskServer: boolean;
  /**
   * For a never-cache-first class: whether the last answer may stay on screen while the server answers again
   * (Apollo's `cache-and-network`). False means it is dropped as soon as no screen shows it, so a screen that opens
   * again starts from a loading state and only ever shows what the server has just said (Apollo's `network-only`).
   */
  showCachedWhileAsking: boolean;
  /** Back in the tab: refresh when the answer is older than FOCUS_REFETCH_AFTER_MS, or whenever it is stale. */
  focus: 'after-5-min' | 'whenever-stale';
}

/** Returning to the tab refreshes cache-first data only when it is older than this. */
export const FOCUS_REFETCH_AFTER_MS = 5 * 60_000;

export const CLASS_BEHAVIOUR: Readonly<Record<CacheClass, ClassBehaviour>> = {
  /** Sign-in and session checks, and the permission checks the screens use to allow an action. */
  session: { staleTime: 0, alwaysAskServer: true, showCachedWhileAsking: true, focus: 'after-5-min' },
  /**
   * Network only: never shown from the cache (Apollo's `network-only`). What an editor saves whole (a role, an AI agent's
   * flags), the roles one may assign, and every key no rule classifies (fail closed).
   */
  'network-only': { staleTime: 0, alwaysAskServer: true, showCachedWhileAsking: false, focus: 'whenever-stale' },
  /** Payroll (totals before approval included), pay rates, timesheets and exports. */
  money: { staleTime: 0, alwaysAskServer: true, showCachedWhileAsking: false, focus: 'whenever-stale' },
  /** Attendance and clock-in state. */
  attendance: { staleTime: 0, alwaysAskServer: true, showCachedWhileAsking: false, focus: 'whenever-stale' },
  /** Settings and reference data that rarely change: 10 minutes. */
  reference: { staleTime: 10 * 60_000, alwaysAskServer: false, showCachedWhileAsking: true, focus: 'after-5-min' },
  /** Lists and records: 60 seconds (realtime events and mutations refresh them sooner). */
  list: { staleTime: 60_000, alwaysAskServer: false, showCachedWhileAsking: true, focus: 'after-5-min' },
};

/** Matches any one key segment. */
export const ANY = '*';

export interface CacheRule {
  /** Key prefix; `ANY` matches one segment of any value. */
  pattern: readonly string[];
  cls: CacheClass;
  why: string;
}

/**
 * First match wins, so a more specific prefix comes before the broader one. Every literal key root used in rab-front
 * has a rule (the classification sweep in cache-policy.spec.ts fails on a new root until it is classified here).
 */
export const CACHE_RULES: readonly CacheRule[] = [
  // ---- never cache-first: sign-in and session checks, permission checks that allow an action ----
  { pattern: ['me'], cls: 'session', why: 'GET /auth/me: who is signed in and their roles (route gates, OnboardingGate)' },
  { pattern: ['auth-me'], cls: 'session', why: 'GET /auth/me (scheduling copy of the same check)' },
  { pattern: ['auth-config'], cls: 'session', why: 'the sign-in page configuration (which sign-in methods are offered)' },
  { pattern: ['auth'], cls: 'session', why: 'GET /auth/capabilities (the permission map that enables actions) and /auth/mfa' },
  { pattern: ['profile', 'sessions'], cls: 'session', why: "the person's signed-in sessions" },
  { pattern: ['workspace-security'], cls: 'session', why: "the workspace's sign-in and two-factor policy" },
  { pattern: ['leadership', 'capabilities'], cls: 'session', why: 'permission check: what leadership actions are allowed' },
  { pattern: ['up-next', ANY, 'capabilities'], cls: 'session', why: 'permission check behind the Up next actions' },
  { pattern: ['ai', ANY, 'capabilities'], cls: 'session', why: 'permission check: which AI actions are allowed' },
  { pattern: ['ai', ANY, 'availability'], cls: 'session', why: "the organisation's AI switches (which AI actions are offered at all)" },
  { pattern: ['ai', ANY, 'chat-features'], cls: 'session', why: 'which AI chat features are switched on for this person' },
  { pattern: ['member-invitations', 'assignable-roles'], cls: 'network-only', why: 'permission check: which roles this person may assign' },
  // Editors that save the whole thing (PUT) must start from the server's current answer, never a cached one: a cached
  // copy would re-grant what another admin has since removed (review F1, F3).
  { pattern: ['roles', 'definition'], cls: 'network-only', why: "a role's permissions, as edited and saved whole by the role editor" },
  { pattern: ['ai', ANY, 'settings', 'agents', ANY, 'role'], cls: 'network-only', why: "an AI agent's permission flags, saved whole by its editor" },
  { pattern: ['member-role-summary'], cls: 'session', why: "a member's role definitions (their permissions), read for display" },
  // ---- never cache-first: money ----
  { pattern: ['payroll'], cls: 'money', why: 'payroll periods, records, runs and totals (before and after approval)' },
  { pattern: ['up-next', ANY, 'payroll'], cls: 'money', why: "Up next's payroll review totals" },
  { pattern: ['reports'], cls: 'money', why: 'timesheet and payroll exports' },
  { pattern: ['venue-role-rates'], cls: 'money', why: 'pay rates' },
  // ---- never cache-first: attendance and clock-in state ----
  { pattern: ['attendance'], cls: 'attendance', why: 'attendance records' },
  { pattern: ['dashboard', 'hours'], cls: 'attendance', why: 'hours worked, read from attendance' },
  { pattern: ['venue-pipeline'], cls: 'attendance', why: "a shift's pipeline, including who has clocked in or out" },
  { pattern: ['dashboard', 'pipeline'], cls: 'attendance', why: "the next shift's pipeline, including clock-in state" },
  { pattern: ['timeline', 'shift'], cls: 'attendance', why: "a shift's history, including clock-in and clock-out events" },
  { pattern: ['staff', ANY, 'timeline'], cls: 'attendance', why: "a staff member's history, including attendance and payroll events" },
  // ---- cache-first, 10 minutes: settings and reference data ----
  { pattern: ['roles'], cls: 'reference', why: 'workspace roles and the role editor metadata' },
  { pattern: ['job-roles'], cls: 'reference', why: 'job roles' },
  { pattern: ['workspace'], cls: 'reference', why: 'workspace general settings' },
  { pattern: ['workspace-host'], cls: 'reference', why: 'the workspace behind this host name' },
  { pattern: ['profile'], cls: 'reference', why: "the person's own profile and display preferences" },
  // ---- cache-first, 60 seconds: lists and records ----
  ...[
    'admin', 'admin-member-summary', 'ai', 'audit-logs', 'dashboard', 'dashboard-summary', 'invitation-status',
    'leadership', 'manager-workspace', 'managers', 'member-invitations', 'members',
    'multi-shift-offer-staff', 'nav-shortcut-search', 'notifications', 'offer-batch', 'offers', 'organisation-invitations',
    'pipeline-avatars', 'replacement-context', 'request-staff-picker', 'search', 'shift', 'shift-requested-staff', 'shifts',
    'staff', 'staff-pool', 'time-off', 'timeline', 'up-next', 'venue', 'venue-managers', 'venue-offers', 'venues',
  ].map((root): CacheRule => ({ pattern: [root], cls: 'list', why: 'list or record' })),
];

function matches(pattern: readonly string[], key: QueryKey): boolean {
  if (key.length < pattern.length) return false;
  return pattern.every((segment, i) => segment === ANY || key[i] === segment);
}

/** The rule for a key, or undefined for an unclassified key (treated as `network-only`: fail closed). */
export function ruleFor(key: QueryKey): CacheRule | undefined {
  return CACHE_RULES.find((rule) => matches(rule.pattern, key));
}

/** An unclassified key is never cache-first (review F4): a new key is cached only once a rule says it may be. */
export const UNCLASSIFIED_CLASS: CacheClass = 'network-only';

export function classifyQueryKey(key: QueryKey): CacheClass {
  return ruleFor(key)?.cls ?? UNCLASSIFIED_CLASS;
}

/** Under Jest an unclassified key throws, so a new key cannot land without choosing its class in CACHE_RULES. */
const STRICT = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV === 'test';

export class UnclassifiedQueryKeyError extends Error {
  constructor(key: QueryKey) {
    super(`Query key ${JSON.stringify(key)} has no cache rule: add it to CACHE_RULES in shared/lib/query/cache-policy.ts`);
    this.name = 'UnclassifiedQueryKeyError';
  }
}

/** True for the classes that always ask the server (session checks, permission checks, money, attendance). */
export function isNeverCacheFirst(key: QueryKey): boolean {
  return CLASS_BEHAVIOUR[classifyQueryKey(key)].alwaysAskServer;
}

/** The key prefixes of the never-cache-first list (for the rules doc and the enforcing test). */
export const NEVER_CACHE_FIRST: readonly CacheRule[] = CACHE_RULES.filter((rule) => CLASS_BEHAVIOUR[rule.cls].alwaysAskServer);

const answerAge = (query: Query<any, any, any, any>, now: number) => now - Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt);

/** The focus rule of a class: `true` asks TanStack to refetch the query if it is stale, `false` leaves it. */
export function focusRefetch(cls: CacheClass) {
  const { focus } = CLASS_BEHAVIOUR[cls];
  return (query: Query<any, any, any, any>): boolean => focus === 'whenever-stale' || answerAge(query, Date.now()) > FOCUS_REFETCH_AFTER_MS;
}

/** The options a query of the app's client is given (the shape TanStack's defaulted observer options have). */
export interface PolicyOptions {
  queryKey?: QueryKey;
  staleTime?: unknown;
  gcTime?: number;
  refetchOnMount?: unknown;
  refetchOnWindowFocus?: unknown;
}

/**
 * Applies the class of `options.queryKey` to already-defaulted query options, in place.
 *  - Never-cache-first classes: `staleTime: 0` and `refetchOnMount: 'always'` whatever the call site set; money and
 *    attendance also `gcTime: 0` (never shown from the cache once no screen shows them).
 *  - Cache-first classes: the class `staleTime` when the call site set none.
 *  - Every class: the class focus rule when the call site set none (a poll's own focus catch-up is kept).
 */
export function applyCachePolicy<T extends PolicyOptions>(options: T): T {
  if (!options.queryKey) return options;
  if (STRICT && !ruleFor(options.queryKey)) throw new UnclassifiedQueryKeyError(options.queryKey);
  const cls = classifyQueryKey(options.queryKey);
  const behaviour = CLASS_BEHAVIOUR[cls];
  if (behaviour.alwaysAskServer) {
    options.staleTime = 0;
    options.refetchOnMount = 'always';
    if (!behaviour.showCachedWhileAsking) options.gcTime = 0;
  } else if (options.staleTime === undefined) {
    options.staleTime = behaviour.staleTime;
  }
  if (options.refetchOnWindowFocus === undefined) options.refetchOnWindowFocus = focusRefetch(cls);
  return options;
}
