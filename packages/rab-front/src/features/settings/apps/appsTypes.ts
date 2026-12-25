/**
 * Settings → Apps: the client view of the server contract.
 *
 * Mirrors `packages/rab-server/src/modules/logic-function/contract/logic-function.contract.ts` (be-core) and
 * `runner/runner.contract.ts` (be-runner). These are types and display limits only. Every rule is enforced again on the
 * server, which is the authority. A contract change on the server is announced to this lane and copied here in the
 * same pull request.
 */

export const LOGIC_FUNCTION_LIMITS = Object.freeze({
  nameMaxChars: 48,
  descriptionMaxChars: 300,
  sourceMaxBytes: 16_384,
  timeoutMinSeconds: 1,
  timeoutMaxSeconds: 900,
  timeoutDefaultSeconds: 300,
  httpPathMaxChars: 180,
  cronExpressionMaxChars: 100,
  guidedNameFilterMaxChars: 80,
  guidedResultLimitMax: 25,
  maxPerOwner: 50,
  searchMaxChars: 80,
  /** The Test input limit (be-exec LOGIC_FUNCTION_MAX_INPUT_BYTES, UTF-8 bytes). */
  inputMaxBytes: 8_192,
});

export const LOGIC_FUNCTION_NAME_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
export const LOGIC_FUNCTION_HTTP_PATH_PATTERN = /^\/[\w-]+(?:\/[\w-]+)*$/;
export const LOGIC_FUNCTION_CRON_PATTERN = /^[\d*,/-]+(?:\s+[\d*,/-]+){4}$/;

export type LogicFunctionMode = 'code' | 'guided';
export type LogicFunctionHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type LogicFunctionDatabaseEvent = 'created' | 'updated' | 'deleted';
export type LogicFunctionAiParameterType = 'string' | 'number' | 'integer' | 'boolean' | 'date';
export type LogicFunctionGuidedDateFilter = 'today' | 'tomorrow';
export type LogicFunctionTriggerKey = 'http' | 'cron' | 'database' | 'ai' | 'workflow';

export const HTTP_METHODS: readonly LogicFunctionHttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
export const DATABASE_EVENTS: readonly LogicFunctionDatabaseEvent[] = ['created', 'updated', 'deleted'];

export interface LogicFunctionGuidedSpec {
  lookup: string;
  dateFilter: LogicFunctionGuidedDateFilter | null;
  nameFilter: string | null;
  limit: number;
}

export interface LogicFunctionTriggers {
  http: { enabled: boolean; method: LogicFunctionHttpMethod; path: string; requireAuth: boolean };
  cron: { enabled: boolean; expression: string };
  database: { enabled: boolean; object: string; event: LogicFunctionDatabaseEvent };
  workflow: { enabled: boolean };
}

export interface LogicFunctionAiParameter {
  name: string;
  type: LogicFunctionAiParameterType;
  required: boolean;
  description: string;
}

export interface LogicFunctionAiTool {
  enabled: boolean;
  parameters: LogicFunctionAiParameter[];
}

export interface LogicFunctionView {
  id: string;
  version: number;
  name: string;
  description: string;
  timeoutSeconds: number;
  mode: LogicFunctionMode;
  source: string;
  guided: LogicFunctionGuidedSpec | null;
  triggers: LogicFunctionTriggers;
  aiTool: LogicFunctionAiTool;
  createdAt: string;
  updatedAt: string;
}

export interface LogicFunctionSummaryView {
  id: string;
  name: string;
  description: string;
  timeoutSeconds: number;
  version: number;
  triggers: LogicFunctionTriggerKey[];
  updatedAt: string;
}

export interface LogicFunctionListView {
  total: number;
  items: LogicFunctionSummaryView[];
}

export interface LogicFunctionDraft {
  name: string;
  description: string;
  timeoutSeconds: number;
  mode: LogicFunctionMode;
  source: string;
  guided: LogicFunctionGuidedSpec | null;
  triggers: LogicFunctionTriggers;
  aiTool: LogicFunctionAiTool;
}

export interface LogicFunctionProblem {
  field: string;
  code: string;
  message: string;
}

export type AppsStandardResourceKey =
  | 'views'
  | 'viewFields'
  | 'pageLayouts'
  | 'pageLayoutTabs'
  | 'navigationItems'
  | 'aiSkills'
  | 'aiTools'
  | 'permissionFlags';

export interface AppsInventoryItem {
  key: string;
  label: string;
  description: string | null;
  href: string | null;
}

export interface AppsStandardResource {
  key: AppsStandardResourceKey;
  section: 'interface' | 'automationAndAi' | 'access';
  available: boolean;
  count: number;
  items: AppsInventoryItem[];
  unavailableReason?: 'not_in_crewflow' | 'not_permitted';
}

export interface AppsStandardView {
  resources: AppsStandardResource[];
}

export interface AppsCustomRoleItem extends AppsInventoryItem {
  assignedUserCount: number;
}

export interface AppsCustomView {
  logicFunctions: { available: boolean; count: number; items: LogicFunctionSummaryView[] };
  roles: { available: boolean; count: number; items: AppsCustomRoleItem[] };
  defaultRoles: { available: boolean; count: number };
}

export interface AppsOverviewView {
  standard: { count: number };
  custom: { count: number };
}

/** be-runner `RunnerFailure`: safe to show the function's owner as escaped text. */
export interface RunnerFailure {
  code: string;
  message: string;
  line?: number;
  column?: number;
}

/** The answer of a Test run (be-exec). A runner failure is a 200 with `ok: false`; the draft is never changed. */
export type LogicFunctionTestResult =
  | { ok: true; value: unknown; text: string; outputBytes: number; durationMs: number; provider?: unknown }
  | { ok: false; error: RunnerFailure; durationMs: number; provider?: unknown };

/** A read lookup the caller may use right now (the server's permitted read-tool catalogue). */
export interface PermittedLookup {
  name: string;
  label: string;
  summary: string;
}

/**
 * The lookups a logic function may read (be-exec `LOGIC_FUNCTION_LOOKUPS`): a UI mirror only, used to offer the right
 * Guided choices. The server decides every run (the lookup's flag, its arguments, its declared fields).
 */
export const GUIDED_LOOKUPS: Readonly<Record<string, { label: string; nameFilter: boolean; limit: boolean }>> = {
  find_shifts: { label: 'List shifts', nameFilter: true, limit: true },
  list_unfilled_shifts: { label: 'Unfilled shifts', nameFilter: true, limit: true },
  get_fill_rate: { label: 'Fill rate', nameFilter: false, limit: false },
  get_rota_coverage_gaps: { label: 'Coverage gaps', nameFilter: true, limit: true },
  get_venue_summary: { label: 'Venue summary', nameFilter: true, limit: false },
  get_staff_availability: { label: 'Staff availability (counts)', nameFilter: false, limit: false },
};

/** The AI tool name the registry gives a saved function (contract `logicFunctionToolName`). */
export function logicFunctionToolName(name: string): string {
  return `fn_${name.replace(/-/g, '_')}`;
}
